import dataclasses
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock

from executors.contract import CloudTransport, RunHandle, RunState
from executors.exec_runner import ExecutorError
from executors.transports import ExecutorRouter, LaptopTransport, Repository, absolute_remote
from helpers import BASE, HEAD, FakeGit, SETTINGS, completed, result, task


class FakeHC:
    def __init__(self):
        self.git = FakeGit(); self.calls = []; self.online = True; self.remote_python = 'Python 3.12.15\n'
        self.files = {}; self.rows = []; self.drop_run = False; self.before_run = None; self.remote_dirty = False
        self.remote_ancestor = True; self.remote_origin = None; self.on_task_write = None

    def __call__(self, argv, **kwargs):
        if argv[0] == 'git': return self.git(argv, **kwargs)
        self.calls.append((argv, kwargs)); args = argv[1:]
        if args[:3] == ['machine', 'ls', '--json']:
            return completed(argv, stdout=json.dumps({'machines': [{'name': 'laptop-fixture', 'state': 'connected' if self.online else 'unreachable'}]}).encode())
        if args[0] == 'exec':
            assert '--timeout' in args
            command = args[args.index('--') + 1:]
            if command == ['printenv', 'HOME']: return completed(argv, stdout=b'/Users/laptop-owner\n')
            if command[-1] == '--version': return completed(argv, stdout=self.remote_python.encode())
            if command[0] == '/bin/bash':
                value = self.files.get(command[-2]); cap = int(command[-1])
                return completed(argv, 1 if value is None else 0, (value or b'')[:cap])
            if command[0] == 'git':
                if 'merge-base' in command: return completed(argv, 0 if self.remote_ancestor else 1)
                if 'status' in command: return completed(argv, stdout=b' M x\n' if self.remote_dirty else b'')
                if command[-3:] == ['remote', 'get-url', 'origin']:
                    return completed(argv, stdout=self.remote_origin or self.git.origin)
                return completed(argv)
            return completed(argv)
        if args[:2] == ['file', 'read']:
            value = self.files.get(args[-1])
            return completed(argv, 3 if value is None else 0, value or b'')
        if args[:2] == ['file', 'write']:
            self.files[args[-1]] = kwargs['input']
            if args[-1].endswith('/task.json') and self.on_task_write: self.on_task_write()
            return completed(argv)
        if args[0] == 'run':
            if self.before_run: self.before_run()
            if self.drop_run: raise subprocess.TimeoutExpired('hc', 10)
            return completed(argv, stdout=b'{"address":"t42"}')
        if args[0] == 'ls': return completed(argv, stdout=json.dumps({'terminals': self.rows}).encode())
        if args[0] == 'read': return completed(argv, stdout=b'progress\n')
        return completed(argv, stdout=b'{}')


class TransportTests(unittest.TestCase):
    def test_router_derives_both_ids_from_bash_parent_for_laptop_and_cloud(self):
        parent = '00-' + 'a' * 32 + '-' + 'b' * 16 + '-01'
        caller_parent = '00-' + 'c' * 32 + '-' + 'd' * 16 + '-01'
        laptop = Mock(); cloud = Mock()
        spec = task(traceparent=caller_parent, correlation_id='v-stale-1')
        router = ExecutorRouter({'console': Repository(Path('/fake/console'), 'fake/console')},
                                laptop, cloud, command=FakeGit(), settings=SETTINGS, environ={'TRACEPARENT': parent})
        router.start(spec)
        sent = laptop.start.call_args.args[0]
        self.assertEqual(sent.traceparent, parent); self.assertEqual(sent.correlation_id, 'a' * 32)
        cloud_spec = task(repo='foreign/fork', traceparent=caller_parent, correlation_id='v-stale-2')
        router.start(cloud_spec)
        sent = cloud.start.call_args.args[0]
        self.assertEqual(sent.traceparent, parent); self.assertEqual(sent.correlation_id, 'a' * 32)
        for env in ({}, {'TRACEPARENT': ''}, {'TRACEPARENT': 'invalid'}, {'TRACEPARENT': parent + '\n'},
                    {'TRACEPARENT': parent.replace('a' * 32, '0' * 32)}):
            router.environ = env; router.start(spec)
            self.assertEqual(laptop.start.call_args.args[0], spec)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name); self.fake = FakeHC()
        self.repos = {'console': Repository(Path('/fake/mini/console'), 'personal/console/main')}
        self.transport = LaptopTransport(self.repos, python_path='.local/bin/python3.12', settings=SETTINGS, command=self.fake,
                                         state_root=self.root / 'runs', handoff_root=self.root / 'handoff')

    def row(self, spec, state='live', exit_code=None):
        stored = self.transport.store.read(spec.run_id)
        return {'address': 'laptop-fixture/t42', 'state': state, 'exit_code': exit_code,
                'status': {'state': 'done'},
                'labels': {'task': spec.run_id, 'role': 'executor', 'repo': spec.repo, 'branch': spec.branch, 'worktree': stored['worktree']}}

    def test_start_resolves_home_once_updates_main_and_uses_only_absolute_remote_paths(self):
        seen = []
        for _ in range(2):
            spec = task()
            self.fake.before_run = lambda: seen.append(self.transport.store.read(spec.run_id)['state'])
            handle = self.transport.start(spec)
            self.assertEqual(handle.terminal, 'laptop-fixture/t42'); self.assertEqual(self.transport.store.read(spec.run_id)['state'], 'running')
        self.assertEqual(seen, ['starting', 'starting'])
        calls = [argv for argv, _ in self.fake.calls]
        self.assertEqual(sum(argv[-2:] == ['printenv', 'HOME'] for argv in calls), 1)
        fetches = [argv for argv in calls if '+refs/heads/main:refs/remotes/origin/main' in argv]
        self.assertEqual(len(fetches), 2); self.assertTrue(all(BASE in argv and '--timeout' in argv for argv in fetches))
        for argv in calls:
            self.assertFalse(any('~' in part for part in argv))
            for flag in ('--cwd', '--task', '--out'):
                if flag in argv:
                    value = argv[argv.index(flag) + 1]
                    self.assertTrue(value == '/Users/laptop-owner' or value.startswith('/Users/laptop-owner/'))
        launch = next(argv for argv in calls if argv[1] == 'run')
        self.assertIn('/Users/laptop-owner/.local/bin/python3.12', launch)
        self.assertTrue(any(part.startswith('worktree=/Users/laptop-owner/') for part in launch))
        writes = [argv[-1] for argv in calls if argv[1:3] == ['file', 'write']]
        self.assertEqual(sum(value.endswith('/exec-runner') for value in writes), 1)
        self.assertEqual(sum(value.endswith('/task.json') for value in writes), 2)

    def test_python_requires_311_and_does_not_cache_a_failed_version(self):
        self.fake.remote_python = 'Python 3.9.6\n'
        for _ in range(2):
            with self.assertRaisesRegex(ExecutorError, '3.11'):
                self.transport.resolve_home()
        self.assertIsNone(self.transport.home)
        self.assertFalse(any(argv[1] == 'run' for argv, _ in self.fake.calls))
        with self.assertRaises(ExecutorError): absolute_remote('/Users/x', '~/.worktrees')

    def test_offline_queued_and_cancel_does_not_launch_or_contact_remote_exec(self):
        self.fake.online = False; spec = task(); handle = self.transport.start(spec)
        self.assertEqual(self.transport.status(handle), RunState.QUEUED)
        self.transport.cancel(handle); self.assertEqual(self.transport.status(handle), RunState.CANCELLED)
        self.assertFalse(any(argv[1] in ('exec', 'run', 'kill') for argv, _ in self.fake.calls))

    def test_drop_during_starting_is_unknown_and_reconcile_never_relaunches(self):
        self.fake.drop_run = True; spec = task(); handle = self.transport.start(spec)
        self.assertEqual(self.transport.store.read(spec.run_id)['state'], 'outcome_unknown')
        before = sum(argv[1] == 'run' for argv, _ in self.fake.calls)
        self.transport.start(spec)
        self.assertEqual(sum(argv[1] == 'run' for argv, _ in self.fake.calls), before)
        self.fake.rows = [self.row(spec)]
        self.assertEqual(self.transport.status(handle), RunState.RUNNING)
        self.fake.online = False
        self.assertEqual(self.transport.status(handle), RunState.OUTCOME_UNKNOWN)
        self.fake.online = True; self.fake.rows = []
        self.assertEqual(self.transport.status(handle), RunState.OUTCOME_UNKNOWN)

    def test_terminal_process_exit_not_agent_done_controls_completion(self):
        spec = task(); handle = self.transport.start(spec)
        self.fake.rows = [self.row(spec, 'live')]
        self.assertEqual(self.transport.status(handle), RunState.RUNNING)
        stored = self.transport.store.read(spec.run_id); value = result(spec)
        self.fake.files[stored['out'] + '/result.json'] = json.dumps(value.to_dict()).encode()
        self.fake.rows = [self.row(spec, 'finished', 0)]
        self.assertEqual(self.transport.status(handle), RunState.SUCCEEDED)
        self.fake.online = False
        self.assertEqual(self.transport.status(handle), RunState.SUCCEEDED)

    def test_collect_verifies_hash_bounds_and_mirrors_private_artifacts_before_cleanup(self):
        spec = task(); handle = self.transport.start(spec); state = self.transport.store.read(spec.run_id)
        patch = b'GIT binary patch\nliteral 3\nfake\n'; value = result(spec, patch)
        self.fake.files.update({state['out'] + '/result.json': json.dumps(value.to_dict()).encode(),
                                state['out'] + '/changes.patch': patch, state['out'] + '/report.md': b'report\x1b[31m clean'})
        self.fake.rows = [self.row(spec, 'finished', 0)]
        self.assertEqual(self.transport.collect(handle), value)
        self.assertEqual((self.root / 'handoff' / spec.run_id / 'changes.patch').read_bytes(), patch)
        self.assertEqual((self.root / 'handoff' / spec.run_id / 'report.md').read_text(), 'report clean')
        self.transport.cleanup(handle)
        self.assertTrue(self.transport.store.read(spec.run_id)['cleaned'])
        self.assertTrue(any(argv[1] == 'rm' for argv, _ in self.fake.calls))
        self.assertTrue(any('remove' in argv and 'core.hooksPath=/dev/null' in argv for argv, _ in self.fake.calls))

    def test_corrupt_patch_is_rejected_and_failed_worktree_kept(self):
        spec = task(); handle = self.transport.start(spec); state = self.transport.store.read(spec.run_id)
        value = result(spec)
        self.fake.files.update({state['out'] + '/result.json': json.dumps(value.to_dict()).encode(),
                                state['out'] + '/changes.patch': b'bad bytes!', state['out'] + '/report.md': b'report'})
        self.fake.rows = [self.row(spec, 'finished', 0)]
        with self.assertRaises(ExecutorError): self.transport.collect(handle)
        self.assertFalse(self.transport.store.read(spec.run_id)['collected'])
        other = task(); h2 = self.transport.start(other)
        self.transport.store.update(other.run_id, 'failed')
        with self.assertRaisesRegex(ExecutorError, 'KEEP_FAILED_WORKTREE'):
            self.transport.cleanup(h2)

    def test_cancel_uses_hc_kill_and_missing_terminal_result_is_not_success(self):
        spec = task(); handle = self.transport.start(spec); self.fake.rows = [self.row(spec)]
        self.transport.cancel(handle)
        self.assertTrue(any(argv[1:] == ['kill', 'laptop-fixture/t42'] for argv, _ in self.fake.calls))
        self.fake.rows = [self.row(spec, 'finished', 1)]
        self.assertEqual(self.transport.status(handle), RunState.CANCELLED)
        with self.assertRaises(ExecutorError): self.transport.collect(handle)

    def test_laptop_double_checks_remote_trust_and_never_launches_bad_checkout(self):
        for attribute, value in [('remote_ancestor', False), ('remote_origin', b'git@github.com:fork/repo.git')]:
            with self.subTest(attribute=attribute):
                fake = FakeHC(); setattr(fake, attribute, value)
                transport = LaptopTransport(self.repos, python_path='.local/bin/python3.12', settings=SETTINGS, command=fake,
                                             state_root=self.root / attribute)
                with self.assertRaises(ExecutorError): transport.start(task())
                self.assertFalse(any(argv[1] == 'run' for argv, _ in fake.calls))

    def test_router_derives_trust_and_parks_untrusted_without_laptop_fallback(self):
        laptop = Mock(); router = ExecutorRouter(self.repos, laptop, command=self.fake, settings=SETTINGS, environ={})
        spec = task(); router.start(spec); laptop.start.assert_called_once_with(spec)
        for foreign in (True, False):
            laptop.reset_mock(); self.fake.git.ancestor = not foreign
            value = spec if foreign else task(repo='foreign/fork')
            with self.assertRaisesRegex(ExecutorError, 'CLOUD_NOT_CONFIGURED'): router.start(value)
            laptop.start.assert_not_called()
        self.fake.git.ancestor = True; self.fake.git.dirty = True
        router.start(spec); laptop.start.assert_called_once_with(spec)

    def test_stream_drop_persists_outcome_unknown(self):
        spec = task(); handle = self.transport.start(spec); self.fake.rows = [self.row(spec)]
        stream = self.transport.stream(handle)
        self.assertEqual(next(stream)['type'], 'snapshot')
        original = self.transport.hc
        def unavailable(*args, **kwargs):
            if args[0] == 'wait': raise ExecutorError('TRANSPORT_UNAVAILABLE')
            return original(*args, **kwargs)
        self.transport.hc = unavailable
        self.assertEqual(next(stream)['state'], 'outcome_unknown')
        self.assertEqual(self.transport.store.read(spec.run_id)['state'], 'outcome_unknown')

    def test_remote_rows_with_null_or_missing_labels_reconcile_stream_collect_and_cancel(self):
        for missing in (False, True):
            with self.subTest(missing=missing):
                spec = task(); handle = self.transport.start(spec); state = self.transport.store.read(spec.run_id)
                row = self.row(spec)
                if missing: row.pop('labels')
                else: row['labels'] = None
                self.fake.rows = [row]
                self.assertEqual(self.transport.status(handle), RunState.RUNNING)
                stream = self.transport.stream(handle)
                self.assertEqual(next(stream)['type'], 'snapshot'); stream.close()
                self.transport.cancel(handle)
                self.assertTrue(any(argv[1:] == ['kill', 'laptop-fixture/t42'] for argv, _ in self.fake.calls))
                value = result(spec)
                self.fake.files.update({state['out'] + '/result.json': json.dumps(value.to_dict()).encode(),
                                       state['out'] + '/changes.patch': b'test patch\n', state['out'] + '/report.md': b'report'})
                row['state'] = 'finished'; row['exit_code'] = 0
                self.assertEqual(self.transport.collect(handle), value)

    def test_artifact_cat_preserves_nul_latin1_and_limits_remote_output(self):
        from executors.exec_runner import MAX_PATCH
        spec = task(); handle = self.transport.start(spec); state = self.transport.store.read(spec.run_id)
        patch = b'format-patch latin1 \xe9 and NUL \x00'; value = result(spec, patch)
        self.fake.files.update({state['out'] + '/result.json': json.dumps(value.to_dict()).encode(),
                                state['out'] + '/changes.patch': patch, state['out'] + '/report.md': b'report'})
        self.fake.rows = [self.row(spec, 'finished', 0)]
        self.assertEqual(self.transport.collect(handle), value)
        self.assertEqual((self.root / 'handoff' / spec.run_id / 'changes.patch').read_bytes(), patch)
        self.assertFalse(any(argv[1:3] == ['file', 'read'] and argv[-1].endswith(('changes.patch', 'report.md')) for argv, _ in self.fake.calls))
        self.fake.files[state['out'] + '/changes.patch'] = b'x' * (MAX_PATCH + 10)
        with self.assertRaisesRegex(ExecutorError, 'ARTIFACT_TOO_LARGE'):
            self.transport.collect(handle)
        reads = [argv for argv, _ in self.fake.calls if '/bin/bash' in argv]
        self.assertTrue(all('/bin/cat' in argv[-4] for argv in reads))
        self.assertEqual(reads[-1][-1], str(MAX_PATCH + 1))

    def test_dirty_main_checkouts_do_not_block_fresh_clean_exec_worktree(self):
        self.fake.git.dirty = True; self.fake.remote_dirty = True
        handle = self.transport.start(task())
        self.assertEqual(self.transport.store.read(handle.run_id)['state'], 'running')
        self.assertFalse(any('status' in argv for argv, _ in self.fake.git.calls))
        self.assertFalse(any('status' in argv for argv, _ in self.fake.calls))

    def test_cancel_during_preparation_is_checked_again_before_launch(self):
        spec = task()
        self.fake.on_task_write = lambda: self.transport.store.update(spec.run_id, cancel_requested=True)
        handle = self.transport.start(spec)
        self.assertEqual(self.transport.status(handle), RunState.CANCELLED)
        self.assertFalse(any(argv[1] == 'run' for argv, _ in self.fake.calls))
