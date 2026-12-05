import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock

from executors.contract import RunState
from executors.exec_runner import ExecutorError, MAX_REPORT
from executors.planning import checked_handoff_cwd, planner_run_directory
from executors.transports import ExecutorRouter
from helpers import completed, planner_task
from test_transport import FakeClock, HcTransportFixture, OPENCODE_IDLE


class PlannerTransportTests(HcTransportFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.root = self.root.resolve()
        self.allowed = self.root / 'handoff'; self.allowed.mkdir()
        self.project = self.allowed / 'project'; self.project.mkdir()
        self.settings = {**self.settings, 'allowed_handoff_roots': [str(self.allowed)]}

    def prepare(self, *, harness='claude', target='local', cwd=None, roots=None):
        settings = self.settings if roots is None else {**self.settings, 'allowed_handoff_roots': roots}
        transport, fake = self.transport(target, settings=settings)
        fake.disk_root = self.root; fake.files = {}
        clock = FakeClock(); transport.monotonic = clock; transport.wall_clock = clock; transport.sleep = clock.sleep
        transport.auto_prime = False
        fake.screen = OPENCODE_IDLE if harness == 'opencode' else b'Ready\n'
        options = {'harness': harness, 'model': {'claude': 'claude-sonnet-5-5', 'codex': 'gpt-5.4', 'opencode': 'provider/model-1'}[harness]}
        if harness == 'opencode': options['agent'] = 'managed'
        return transport, fake, planner_task(str(cwd or self.project), **options)

    def error(self, code, operation, *args, **kwargs):
        with self.assertRaises(ExecutorError) as failure:
            operation(*args, **kwargs)
        self.assertEqual(failure.exception.code, code)

    def complete(self, transport, fake, spec, handle):
        state = transport.store.read(handle.run_id)
        (Path(state['out']) / 'report.md').write_text('fixture plan complete\n')
        if spec.harness == 'opencode': transport.mark_reported(handle)
        else: self.terminal(transport, fake, spec, status='done')
        self.assertEqual(transport.status(handle), RunState.SUCCEEDED)

    def test_each_harness_launches_and_collects_without_any_git_or_repository_labels(self):
        for target in ('local', 'workstation'):
            for harness in ('claude', 'codex', 'opencode'):
                with self.subTest(target=target, harness=harness):
                    transport, fake, spec = self.prepare(harness=harness, target=target)
                    handle = transport.start(spec, auto_prime=True)
                    state = transport.store.read(handle.run_id)
                    self.assertIsNone(handle.worktree); self.assertFalse(state['worktree_created'])
                    self.assertEqual(state['cwd'], str(self.project))
                    self.assertEqual(state['out'], str(self.project / '.exec' / spec.run_id))
                    self.assertEqual(Path(state['out']).stat().st_mode & 0o777, 0o700)
                    self.assertEqual((Path(state['out']) / 'brief.md').stat().st_mode & 0o777, 0o600)
                    run = next(argv for argv, _ in fake.calls if argv[1] == 'run')
                    self.assertEqual(run[run.index('--cwd') + 1], str(self.project))
                    labels = dict(run[i + 1].split('=', 1) for i, arg in enumerate(run) if arg == '--label')
                    self.assertEqual(labels['cwd'], str(self.project)); self.assertEqual(labels['role'], 'planning')
                    for field in ('repo', 'branch', 'worktree'): self.assertNotIn(field, labels)
                    prompt = next(argv[-1] for argv, _ in fake.calls if argv[1] == 'send')
                    self.assertIn(state['out'] + '/brief.md', prompt)
                    self.assertNotIn('Commit', prompt); self.assertNotIn('Changes panel', prompt)
                    self.complete(transport, fake, spec, handle)
                    result = transport.collect(handle)
                    self.assertIsNone(result.base_sha); self.assertIsNone(result.head_sha); self.assertIsNone(result.patch_sha256)
                    self.assertEqual((transport.handoff / spec.run_id / 'report.md').read_text(), 'fixture plan complete\n')
                    self.assertEqual(json.loads((transport.handoff / spec.run_id / 'result.json').read_text())['base_sha'], None)
                    transport.cleanup(handle)
                    self.assertFalse(Path(state['out']).exists())
                    self.assertFalse(fake.git.calls); self.assertFalse(any('git' in argv for argv, _ in fake.calls))
                    self.assertFalse(any(argv[1] == 'keys' or '--force' in argv for argv, _ in fake.calls))

    def test_multiple_planners_share_a_cwd_but_cleanup_preserves_siblings_and_deliverables(self):
        transport, fake, one = self.prepare(); first = transport.start(one, auto_prime=True)
        first_state = transport.store.read(one.run_id)
        two = planner_task(str(self.project))
        def second_launch(argv):
            labels = dict(argv[i + 1].split('=', 1) for i, arg in enumerate(argv) if arg == '--label')
            row = {'address': 't43', 'state': 'live', 'status': {'state': 'idle'}, 'labels': labels, 'turn': 0}
            fake.rows.append(row); fake.terminal_info['t43'] = dict(row)
            return completed(argv, stdout=b'{"address":"t43"}')
        fake.run_handler = second_launch
        second = transport.start(two, auto_prime=False)
        second_state = transport.store.read(two.run_id)
        (self.project / 'deliverable.md').write_text('keep project artifact\n')
        (Path(first_state['out']) / 'nested').mkdir(); (Path(first_state['out']) / 'nested/value').write_text('scratch')
        outside = self.root / 'outside'; outside.mkdir(); (outside / 'keep').write_text('outside')
        (Path(first_state['out']) / 'outside-link').symlink_to(outside, target_is_directory=True)
        transport.store.update(one.run_id, 'succeeded', collected=True)
        transport.cleanup(first)
        self.assertFalse(Path(first_state['out']).exists()); self.assertTrue(Path(second_state['out']).is_dir())
        self.assertEqual((self.project / 'deliverable.md').read_text(), 'keep project artifact\n')
        self.assertEqual((outside / 'keep').read_text(), 'outside')
        self.assertEqual(fake.terminal_info['t43']['state'], 'live')
        self.assertFalse(fake.git.calls)

    def test_bare_root_outside_missing_and_symlink_escape_cwds_are_refused(self):
        outside = self.root / 'outside'; outside.mkdir()
        linked = self.allowed / 'escape'; linked.symlink_to(outside, target_is_directory=True)
        for cwd in (self.allowed, outside, self.allowed / 'missing', linked):
            transport, fake, spec = self.prepare(cwd=cwd)
            self.error('CWD_NOT_ALLOWED', transport.start, spec)
            self.assertEqual(transport.store.read(spec.run_id)['state'], 'failed')
            self.assertEqual(transport.store.read(spec.run_id)['error_code'], 'CWD_NOT_ALLOWED')
            self.error('REPORT_MISSING', transport.collect, transport.store.handle(spec.run_id))
            self.assertFalse(any(argv[1] == 'run' for argv, _ in fake.calls)); self.assertFalse(fake.git.calls)
        transport, fake, spec = self.prepare(roots=[])
        self.error('CWD_NOT_ALLOWED', transport.start, spec)
        self.assertEqual(transport.store.read(spec.run_id)['state'], 'failed')
        self.assertEqual(fake.calls, []); self.assertFalse(fake.git.calls)

    def test_preparation_refuses_namespace_links_and_existing_run_directories(self):
        for which in ('parent', 'run', 'existing'):
            project = self.allowed / which; project.mkdir()
            transport, fake, spec = self.prepare(cwd=project)
            outside = self.root / ('outside-' + which); outside.mkdir(); (outside / 'keep').write_text('keep')
            if which == 'parent':
                (project / '.exec').symlink_to(outside, target_is_directory=True)
            else:
                (project / '.exec').mkdir()
                path = project / '.exec' / spec.run_id
                if which == 'run': path.symlink_to(outside, target_is_directory=True)
                else: path.mkdir(); (path / 'unowned').write_text('keep')
            self.error('UNSAFE_PLANNER_PATH', transport.start, spec)
            self.assertFalse(any(argv[1] == 'run' for argv, _ in fake.calls))
            self.assertEqual((outside / 'keep').read_text(), 'keep')

    def test_cleanup_checks_parent_and_run_links_before_terminal_operations(self):
        for which in ('parent', 'run'):
            project = self.allowed / ('cleanup-' + which); project.mkdir()
            transport, fake, spec = self.prepare(cwd=project); handle = transport.start(spec, auto_prime=True)
            transport.store.update(spec.run_id, 'succeeded', collected=True)
            outside = self.root / ('cleanup-outside-' + which); outside.mkdir(); (outside / 'keep').write_text('outside')
            path = project / '.exec' if which == 'parent' else project / '.exec' / spec.run_id
            path.rename(path.with_name(path.name + '-saved')); path.symlink_to(outside, target_is_directory=True)
            before = len(fake.calls)
            self.error('UNSAFE_CLEANUP_PATH', transport.cleanup, handle)
            self.assertFalse(any(argv[1] in ('get', 'kill', 'rm') for argv, _ in fake.calls[before:]))
            self.assertEqual((outside / 'keep').read_text(), 'outside')
            self.assertFalse(transport.store.read(handle.run_id).get('cleaned', False))

    def test_collection_refuses_linked_missing_or_oversized_reports(self):
        transport, fake, spec = self.prepare(); handle = transport.start(spec, auto_prime=True)
        state = transport.store.read(handle.run_id); out = Path(state['out'])
        transport.store.update(spec.run_id, 'succeeded')
        self.error('REPORT_MISSING', transport.collect, handle)
        outside = self.root / 'private-report'; outside.write_text('outside content')
        (out / 'report.md').symlink_to(outside)
        self.error('UNSAFE_REPORT_PATH', transport.collect, handle)
        (out / 'report.md').unlink(); (out / 'report.md').write_bytes(b'x' * (MAX_REPORT + 1))
        self.error('ARTIFACT_TOO_LARGE', transport.collect, handle)
        self.assertFalse(transport.store.read(handle.run_id)['collected']); self.assertFalse(fake.git.calls)

    def test_cleanup_keeps_collection_and_failure_retention_rules_and_no_git_calls(self):
        transport, fake, spec = self.prepare(); handle = transport.start(spec, auto_prime=True)
        transport.store.update(spec.run_id, 'succeeded')
        self.error('COLLECT_FIRST', transport.cleanup, handle)
        transport.store.update(spec.run_id, collected=True)
        transport.settings['allowed_handoff_roots'] = []
        transport.cleanup(handle)
        self.assertTrue(transport.store.read(spec.run_id)['cleaned'])
        transport, fake, spec = self.prepare(); handle = transport.start(spec, auto_prime=False)
        transport.store.update(spec.run_id, 'failed')
        self.error('KEEP_FAILED_WORKTREE', transport.cleanup, handle)
        transport.cleanup(handle, dismiss_failed=True)
        self.assertFalse(fake.git.calls)

    def test_trust_prompts_for_repository_free_sessions_never_receive_input(self):
        for harness in ('claude', 'codex', 'opencode'):
            transport, fake, spec = self.prepare(harness=harness)
            fake.screen = b'Is this a directory you trust?\n'
            handle = transport.start(spec, auto_prime=True)
            self.assertEqual(transport.store.read(spec.run_id)['state'], 'blocked')
            self.assertFalse(transport.store.read(spec.run_id)['primed'])
            self.assertFalse(any(argv[1] in ('send', 'keys') for argv, _ in fake.calls)); self.assertFalse(fake.git.calls)
            transport.cancel(handle)
            self.assertTrue(transport.store.read(spec.run_id)['cancel_requested'])

    def test_router_uses_handoff_scope_and_refuses_cloud_without_trying_git(self):
        backend = Mock(); factory = Mock(return_value=backend); cloud = Mock(); command = Mock()
        router = ExecutorRouter({}, cloud=cloud, command=command, settings=self.settings, environ={}, hc_factory=factory)
        spec = planner_task(str(self.project))
        router.start(spec); factory.assert_called_once_with('local'); backend.start.assert_called_once_with(spec)
        command.assert_not_called(); cloud.start.assert_not_called()
        for explicit in (True, False):
            settings = {**self.settings, 'default_target': 'cloud'} if not explicit else self.settings
            router = ExecutorRouter({}, cloud=cloud, command=command, settings=settings, environ={}, hc_factory=factory)
            value = planner_task(str(self.project), target='cloud') if explicit else planner_task(str(self.project))
            self.error('CLOUD_WORKTREE_REQUIRED', router.start, value)
        command.assert_not_called(); cloud.start.assert_not_called()

    def test_saved_out_path_mismatch_and_ambiguous_terminals_never_delete_scratch(self):
        transport, fake, spec = self.prepare(); handle = transport.start(spec, auto_prime=True)
        state = transport.store.read(spec.run_id)
        transport.store.update(spec.run_id, 'succeeded', collected=True, out=str(self.project / '.exec/other'))
        self.error('UNSAFE_CLEANUP_PATH', transport.cleanup, handle)
        self.assertTrue(Path(state['out']).exists())
        transport, fake, spec = self.prepare(); handle = transport.start(spec, auto_prime=False)
        state = transport.store.read(spec.run_id)
        transport.store.update(spec.run_id, 'outcome_unknown', terminal=None)
        fake.label_rows = {'exec.run_id=' + spec.run_id: [{'address': 't42'}, {'address': 't43'}]}
        self.error('AMBIGUOUS_TERMINAL', transport.cleanup, handle, dismiss_failed=True)
        self.assertTrue(Path(state['out']).exists())


class PlannerDirectoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.allowed = self.root / 'handoff'; self.allowed.mkdir()
        self.project = self.allowed / 'project'; self.project.mkdir()
        self.spec = planner_task(str(self.project))

    def operation(self, name, expected=None):
        return planner_run_directory(str(self.project), self.spec.run_id, name, str(self.allowed), expected, MAX_REPORT)

    def test_strict_root_preparation_idempotent_remove_and_sibling_preservation(self):
        result = checked_handoff_cwd(str(self.project), [str(self.allowed)])
        self.assertEqual(result, {'cwd': str(self.project), 'root': str(self.allowed)})
        with self.assertRaises(ValueError): checked_handoff_cwd(str(self.allowed), [str(self.allowed)])
        value = self.operation('prepare'); path = Path(value['out'])
        self.assertEqual(path.stat().st_mode & 0o777, 0o700)
        sibling = self.project / '.exec/sibling'; sibling.mkdir(); (sibling / 'keep').write_text('keep')
        (path / 'nested').mkdir(); (path / 'nested/file').write_text('scratch')
        self.operation('remove', str(path)); self.assertFalse(path.exists())
        self.assertEqual((sibling / 'keep').read_text(), 'keep')
        self.assertFalse(self.operation('remove', str(path))['exists'])

    def test_report_directory_or_fifo_is_rejected_without_blocking(self):
        out = Path(self.operation('prepare')['out'])
        report = out / 'report.md'; report.mkdir()
        with self.assertRaises(ValueError): self.operation('report', str(out))
        report.rmdir(); os.mkfifo(report)
        with self.assertRaises(ValueError): self.operation('report', str(out))

    def test_helper_rejects_bad_ids_out_paths_and_noncanonical_project_links(self):
        with self.assertRaises(ValueError): planner_run_directory(str(self.project), '../other', 'remove', str(self.allowed), None, MAX_REPORT)
        self.operation('prepare')
        with self.assertRaises(ValueError): self.operation('check', str(self.project))
        alias = self.allowed / 'alias'; alias.symlink_to(self.project, target_is_directory=True)
        with self.assertRaises(ValueError): planner_run_directory(str(alias), self.spec.run_id, 'remove', str(self.allowed), None, MAX_REPORT)
        with self.assertRaises(ValueError): checked_handoff_cwd('relative', [str(self.allowed)])
        with self.assertRaises(ValueError): checked_handoff_cwd(str(self.project), [])

    def test_report_helper_honors_the_controller_supplied_shared_limit(self):
        from executors.planning import PlanningManager
        from test_transport import completed
        import base64
        value = self.operation('prepare'); out = Path(value['out'])
        (out / 'report.md').write_bytes(b'123456789')
        result = planner_run_directory(str(self.project), self.spec.run_id, 'report', str(self.allowed), str(out), 8)
        self.assertTrue(result['too_large'])
        (out / 'report.md').write_bytes(b'12345678')
        result = planner_run_directory(str(self.project), self.spec.run_id, 'report', str(self.allowed), str(out), 8)
        self.assertEqual(base64.b64decode(result['report_b64']), b'12345678')
        transport = Mock(); transport.exec.return_value = completed([], stdout=json.dumps({'out': str(out)}).encode())
        manager = PlanningManager(transport)
        manager.directory({'cwd': str(self.project), 'handoff_root': str(self.allowed), 'out': str(out)}, self.spec.run_id, 'check')
        self.assertEqual(json.loads(transport.exec.call_args.args[-1])[-1], MAX_REPORT)
