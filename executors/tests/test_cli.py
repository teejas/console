import contextlib
import dataclasses
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import tomllib
import unittest
from unittest.mock import Mock, patch

from executors import __version__
from executors.cli import Application, build_parser, main
from executors.contract import ExecutorTransport, RunState, executor_event
from executors.exec_runner import ExecutorError, RunResult, executor_config_path, iso_now, load_executor_settings
from executors.transports import HcTransport, absolute_remote
from helpers import BASE, HEAD, SETTINGS, assert_executor_event, completed, task
from test_transport import FakeClock, FakeHC, LAPTOP_HOME, OPENCODE_IDLE, claude_trusted, codex_trusted

ROOT = Path(__file__).resolve().parents[2]


class OfflineCloud(ExecutorTransport):
    def __init__(self, store):
        self.store = store; self.calls = []
    def start(self, spec):
        self.calls.append(('start', spec.run_id))
        self.store.create(spec, transport='cloud', target='cloud')
        out = self.store.root / spec.run_id
        self.store.update(spec.run_id, 'starting', out=str(out), repo_path='/srv/repo', out_created=True)
        self.store.update(spec.run_id, 'running', terminal='t90')
        return self.store.handle(spec.run_id)
    def status(self, handle):
        self.calls.append(('status', handle.run_id)); return RunState(self.store.read(handle.run_id)['state'])
    def stream(self, handle):
        yield executor_event(handle.run_id, 'cloud', {'event_type': 'progress', 'step': 1})
    def cancel(self, handle):
        self.store.update(handle.run_id, 'cancelled', cancel_requested=True)
    def collect(self, handle):
        self.store.update(handle.run_id, collected=True)
        state = self.store.read(handle.run_id)
        return RunResult(handle.run_id, state['state'], 0, BASE, HEAD, patch_sha256=None, patch_bytes=None,
                         patch_path=None, usage=None, started_at=iso_now(), finished_at=iso_now())
    def cleanup(self, handle, *, dismiss_failed=False):
        self.store.update(handle.run_id, cleaned=True)


class CLITests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve(); self.allowed = self.root / 'handoff-root'; self.allowed.mkdir()
        self.project = self.allowed / 'project'; self.project.mkdir()
        self.fake = FakeHC(machine='local'); self.fake.disk_root = self.root; self.fake.screen = b'Ready\n'
        self.clock = FakeClock(); self.number = 41
        self.settings = {**SETTINGS, 'default_target': 'local', 'allowed_handoff_roots': [str(self.allowed)],
            'repository_paths': {'console': {'mini_path': '/srv/controller/console', 'laptop_path': 'repos/console',
                                           'machines': {'local': '/srv/local/console', 'workstation': 'repos/console'}}},
            'harness_defaults': {'claude': {'model': 'claude-sonnet-5-5'}, 'codex': {'model': 'gpt-5.4'},
                                 'opencode': {'model': 'provider/model-1', 'agent': 'managed'}}}
        self.app = Application(self.settings, command=self.fake, environ={}, state_root=self.root / 'runs',
                               handoff_root=self.root / 'handoff', hc_factory=self.backend)
        self.cloud = OfflineCloud(self.app.store); self.app.cloud_override = self.cloud
        self.fake.run_handler = self.launch

    def backend(self, target):
        self.fake.machine = target
        repository = self.app.repositories['console']
        path = absolute_remote(LAPTOP_HOME, repository.path_for(target, SETTINGS['laptop_machine']))
        self.fake.main_checkout = path
        self.fake.files[LAPTOP_HOME + '/.claude.json'] = claude_trusted(path)
        self.fake.files[LAPTOP_HOME + '/.codex/config.toml'] = codex_trusted(path)
        return HcTransport(self.app.repositories, target=target, settings=self.settings, command=self.fake,
            environ={}, state_root=self.app.store.root, handoff_root=self.app.handoff,
            monotonic=self.clock, wall_clock=self.clock, sleep=self.clock.sleep)

    def launch(self, argv):
        self.number += 1; raw = 't' + str(self.number)
        machine = argv[argv.index('--on') + 1] if '--on' in argv else None
        address = machine + '/' + raw if machine else raw
        labels = dict(argv[i + 1].split('=', 1) for i, part in enumerate(argv) if part == '--label')
        command = argv[argv.index('--') + 1:]
        row = {'address': address, 'state': 'live', 'status': None if '--agent' in command else {'state': 'idle'},
               'turn': 0, 'name': argv[argv.index('--name') + 1], 'labels': labels}
        self.fake.rows.append(row); self.fake.terminal_info[address] = dict(row)
        return completed(argv, stdout=json.dumps({'address': raw, 'turn': 0}).encode())

    def invoke(self, argv, *, application=None):
        output = io.StringIO(); errors = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            code = main(argv, application=application or self.app, stdout=output, stderr=errors)
        return code, output.getvalue(), errors.getvalue()

    def start(self, *extra, planner=False):
        args = ['start', '--harness', 'claude', '--brief', 'Review the fixture.']
        args += ['--no-worktree', '--cwd', str(self.project), '--role', 'planning'] if planner else ['--repo', 'console']
        code, output, errors = self.invoke(args + list(extra))
        self.assertEqual((code, errors), (0, ''))
        return json.loads(output)

    def test_repository_start_status_report_collect_and_cleanup(self):
        brief = self.root / 'brief.md'; brief.write_text('Read this fixture brief.\n')
        code, output, errors = self.invoke(['start', '--repo', 'console', '--harness', 'claude', '--brief-file', str(brief),
                                           '--role', 'implementation', '--task', 'review fixture', '--label', 'milestone=one'])
        self.assertEqual((code, errors), (0, '')); value = json.loads(output); run_id = value['run_id']
        self.assertTrue(value['primed']); self.assertEqual(value['target'], 'local')
        self.assertEqual(value['labels']['role'], 'implementation'); self.assertEqual(value['labels']['brief'], str(brief))
        self.assertTrue(any('fetch' in argv for argv, _ in self.fake.git.calls))
        info = self.fake.terminal_info[value['terminal']]; info.update(status={'state': 'working'}, turn=1)
        code, output, _ = self.invoke(['status', run_id[:8]])
        self.assertEqual(code, 0); self.assertEqual(json.loads(output)['state'], 'running')
        code, output, _ = self.invoke(['mark-reported', run_id, '--message', 'done'])
        self.assertTrue(json.loads(output)['reported'])
        self.fake.files[value['report_path']] = b'done\n'; info['status'] = {'state': 'done'}
        code, output, _ = self.invoke(['collect', run_id])
        result = json.loads(output); self.assertEqual(code, 0); self.assertEqual(result['status'], 'succeeded')
        self.assertEqual(result['head_sha'], HEAD); self.assertTrue(Path(result['handoff_report_path']).is_file())
        code, output, _ = self.invoke(['cleanup', run_id])
        self.assertEqual(code, 0); self.assertTrue(json.loads(output)['cleaned'])
        code, output, _ = self.invoke(['status', run_id])
        self.assertTrue(json.loads(output)['cleaned']); self.assertFalse(json.loads(output)['report_exists'])

    def test_planner_start_prime_send_and_nullable_collection(self):
        value = self.start('--no-prime', planner=True); run_id = value['run_id']
        self.assertIsNone(value['repo']); self.assertIsNone(value['worktree']); self.assertFalse(value['primed'])
        code, _, error = self.invoke(['send', run_id, 'next task'])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'NOT_PRIMED')
        code, output, error = self.invoke(['send', run_id, '--prime'])
        self.assertEqual((code, error), (0, '')); self.assertTrue(json.loads(output)['primed'])
        before = len(self.fake.calls)
        code, _, error = self.invoke(['send', run_id, '--prime'])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'ALREADY_PRIMED')
        self.assertEqual(len(self.fake.calls), before)
        code, output, _ = self.invoke(['send', run_id, '--', '-h'])
        self.assertEqual(code, 0); self.assertTrue(json.loads(output)['sent'])
        self.assertEqual(self.fake.calls[-1][0][-2:], [value['terminal'], '-h'])
        self.assertIn('--', self.fake.calls[-1][0])
        Path(value['report_path']).write_text('plan complete\n')
        self.fake.terminal_info[value['terminal']].update(status={'state': 'done'}, turn=1)
        code, output, _ = self.invoke(['collect', run_id])
        self.assertEqual(code, 0); self.assertIsNone(json.loads(output)['base_sha']); self.assertIsNone(json.loads(output)['head_sha'])
        code, output, _ = self.invoke(['cleanup', run_id])
        self.assertTrue(json.loads(output)['cleaned']); self.assertFalse(self.fake.git.calls)

    def test_opencode_defaults_and_disabled_steering(self):
        self.fake.screen = OPENCODE_IDLE
        code, output, error = self.invoke(['start', '--no-worktree', '--cwd', str(self.project), '--role', 'planning',
                                           '--harness', 'opencode', '--brief', 'Write a fixture plan.'])
        self.assertEqual((code, error), (0, '')); value = json.loads(output)
        self.assertTrue(value['primed']); self.assertTrue(value['send_disabled'])
        code, _, error = self.invoke(['send', value['run_id'], 'another milestone'])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'SEND_DISABLED')

    def test_blocked_start_has_json_exit_zero_or_opt_in_exit_nine_and_never_answers(self):
        self.fake.screen = b'Is this a directory you trust?\n'
        for flag, expected in (([], 0), (['--fail-on-blocked'], 9)):
            code, output, errors = self.invoke(['start', '--repo', 'console', '--harness', 'claude', '--brief', 'fixture', *flag])
            self.assertEqual((code, errors), (expected, '')); value = json.loads(output)
            self.assertEqual(value['state'], 'blocked'); self.assertFalse(value['primed']); self.assertEqual(value['blocked']['kind'], 'trust')
            code, _, error = self.invoke(['send', value['run_id'], 'continue'])
            self.assertEqual(code, 9); self.assertEqual(json.loads(error)['error']['code'], 'RUN_BLOCKED')
        self.assertFalse(any(argv[1] in ('send', 'keys') for argv, _ in self.fake.calls))

    def test_send_prime_handles_blocked_and_timeout_without_claiming_delivery(self):
        value = self.start('--no-prime'); self.fake.screen = b'Is this a directory you trust?\n'
        code, output, error = self.invoke(['send', value['run_id'], '--prime'])
        self.assertEqual((code, output), (9, '')); self.assertEqual(json.loads(error)['error']['code'], 'RUN_BLOCKED')
        self.fake.screen = b'Ready\n'
        value = self.start('--no-prime'); self.app.hc('local').prime_timeout_s = 0
        # The direct prime API uses its own explicit default; an unknown OSC status never sends.
        self.fake.terminal_info[value['terminal']]['status'] = None
        backend = self.app.hc('local'); original = backend.prime
        backend.prime = lambda handle: original(handle, timeout_s=0)
        code, output, error = self.invoke(['send', value['run_id'], '--prime'])
        self.assertEqual((code, output), (1, '')); self.assertEqual(json.loads(error)['error']['code'], 'PRIME_TIMEOUT')

    def test_ls_is_local_unless_refreshed_filters_and_orders_runs(self):
        one = self.start('--label', 'milestone=one', '--task', 'first', '--no-prime')
        two = self.start('--label', 'milestone=two', '--task', 'second', '--no-prime')
        self.app.store.update(one['run_id'], created_at='2026-01-01T00:00:00+00:00')
        self.app.store.update(two['run_id'], created_at='2026-01-02T00:00:00+00:00')
        before = len(self.fake.calls)
        code, output, _ = self.invoke(['ls']); self.assertEqual(code, 0)
        self.assertEqual([run['run_id'] for run in json.loads(output)['runs']], [two['run_id'], one['run_id']])
        self.assertEqual(len(self.fake.calls), before)
        code, output, _ = self.invoke(['ls', '--active', '--state', 'running', '--repo', 'console', '--target', 'local', '--label', 'milestone=one'])
        self.assertEqual([run['run_id'] for run in json.loads(output)['runs']], [one['run_id']])
        self.app.store.update(one['run_id'], 'failed')
        _, output, _ = self.invoke(['ls', '--active'])
        self.assertEqual([run['run_id'] for run in json.loads(output)['runs']], [two['run_id']])
        _, output, _ = self.invoke(['ls', '--repo', 'absent']); self.assertEqual(json.loads(output)['runs'], [])
        _, output, _ = self.invoke(['ls', '--target', 'workstation']); self.assertEqual(json.loads(output)['runs'], [])
        _, output, _ = self.invoke(['ls', '--state', 'failed']); self.assertEqual(len(json.loads(output)['runs']), 1)

    def test_ls_refresh_batches_discovery_once_for_multiple_runs(self):
        runs = [self.start('--no-prime'), self.start('--no-prime')]
        for value in runs: self.fake.terminal_info[value['terminal']]['status'] = {'state': 'working'}
        before = len(self.fake.calls)
        code, output, error = self.invoke(['ls', '--refresh'])
        self.assertEqual((code, error), (0, '')); self.assertEqual(len(json.loads(output)['runs']), 2)
        commands = [argv for argv, _ in self.fake.calls[before:]]
        self.assertEqual(sum(argv[1] == 'ls' for argv in commands), 1)
        self.assertEqual(sum(argv[1:3] == ['machine', 'ls'] for argv in commands), 1)
        self.assertEqual(sum(argv[1] == 'get' for argv in commands), 2)

    def test_prefix_resolution_exact_ids_and_ambiguous_or_missing_refs(self):
        one = self.start('--run-id', '12345678-0000-4000-8000-000000000001')
        self.start('--run-id', '12345678-0000-4000-8000-000000000002')
        code, _, error = self.invoke(['status', '12345678'])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'RUN_ID_AMBIGUOUS')
        code, output, _ = self.invoke(['status', one['run_id']])
        self.assertEqual(code, 0); self.assertEqual(json.loads(output)['run_id'], one['run_id'])
        code, _, error = self.invoke(['status', 'missing-ref'])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'RUN_NOT_FOUND')

    def test_cancel_and_failed_cleanup_keep_explicit_dismissal(self):
        value = self.start(); run_id = value['run_id']
        code, output, _ = self.invoke(['cancel', run_id])
        self.assertEqual(code, 0); self.assertTrue(json.loads(output)['cancel_requested'])
        _, output, _ = self.invoke(['status', run_id]); self.assertEqual(json.loads(output)['state'], 'cancelled')
        code, _, error = self.invoke(['cleanup', run_id])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'KEEP_FAILED_WORKTREE')
        code, output, _ = self.invoke(['cleanup', run_id, '--dismiss-failed'])
        self.assertEqual(code, 0); self.assertTrue(json.loads(output)['cleaned'])

    def test_cloud_and_legacy_records_use_saved_routing_not_current_default(self):
        spec = task(); self.app.store.create(spec)
        old_worktree = LAPTOP_HOME + '/.worktrees/console/' + spec.branch
        self.app.store.update(spec.run_id, 'starting', name='exec-fixture', harness_bin='claude', out=old_worktree + '/.exec',
                              worktree=old_worktree, repo_path=LAPTOP_HOME + '/repos/console')
        row = {'address': 'laptop-fixture/t8q', 'state': 'live', 'status': {'state': 'working'}, 'labels': {'task': spec.run_id}}
        self.fake.rows = [row]; self.fake.terminal_info[row['address']] = row
        code, output, error = self.invoke(['status', spec.run_id])
        self.assertEqual((code, error), (0, '')); self.assertEqual(json.loads(output)['target'], 'laptop-fixture')
        cloud_spec = task(model='claude-sonnet-5-5'); handle = self.cloud.start(cloud_spec)
        state = self.app.store.read(handle.run_id); state.pop('transport'); state.pop('target')
        from executors.exec_runner import atomic_json
        atomic_json(self.app.store.root / handle.run_id / 'state.json', state)
        before = len(self.fake.calls)
        code, output, error = self.invoke(['status', handle.run_id])
        self.assertEqual((code, error), (0, '')); self.assertEqual(json.loads(output)['transport'], 'cloud')
        self.assertEqual(len(self.fake.calls), before)
        code, _, error = self.invoke(['send', handle.run_id, 'text'])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'UNSUPPORTED_OPERATION')
        code, output, _ = self.invoke(['stream', handle.run_id])
        self.assertEqual(code, 0); self.assertEqual(json.loads(output)['schema'], 'executor-event-v1')

    def test_stream_ndjson_and_generic_interactive_backend_need_no_cli_special_case(self):
        value = self.start(); self.app.store.update(value['run_id'], 'succeeded')
        code, output, error = self.invoke(['stream', value['run_id']])
        self.assertEqual((code, error), (0, '')); event = json.loads(output)
        assert_executor_event(self, event, {'type': 'state', 'run_id': value['run_id'], 'state': 'succeeded'}, value['run_id'], 'hc')
        self.app.store.update(value['run_id'], transport='fixture-interactive', target='fixture')
        backend = Mock(); backend.capabilities = frozenset({'interactive', 'send'})
        backend.stream.return_value = iter([{'type': 'progress', 'step': 2}])
        self.app.factories['fixture-interactive'] = lambda handle: backend
        code, output, _ = self.invoke(['stream', value['run_id']])
        self.assertEqual(code, 0); self.assertEqual(json.loads(output)['transport'], 'fixture-interactive')
        code, output, _ = self.invoke(['send', value['run_id'], 'steer'])
        self.assertEqual(code, 0); self.assertTrue(json.loads(output)['sent']); backend.send.assert_called_once()
        backend.stream.return_value = iter(['not an event'])
        code, output, error = self.invoke(['stream', value['run_id']])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'INVALID_EVENT')
        self.app.factories.clear()
        code, _, error = self.invoke(['status', value['run_id']])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'UNSUPPORTED_TRANSPORT')

    def test_argument_and_io_errors_are_structured_and_help_needs_no_backend(self):
        for argv in ([], ['unknown'], ['start'], ['ls', '--label', 'bad'], ['ls', '--label', 'x=1', '--label', 'x=2']):
            code, output, error = self.invoke(argv)
            self.assertEqual((code, output), (2, '')); self.assertEqual(json.loads(error)['error']['code'], 'ARGUMENT_ERROR')
        code, _, error = self.invoke(['start', '--repo', 'console', '--harness', 'claude', '--brief-file', str(self.root / 'missing')])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'FILE_NOT_FOUND')
        value = self.start('--no-prime')
        for args in (['send', value['run_id']], ['send', value['run_id'], 'text', '--prime']):
            code, _, error = self.invoke(args); self.assertEqual(code, 2)
        for args in (['start', '--no-worktree', '--harness', 'claude', '--brief', 'x'],
                     ['start', '--repo', 'console', '--cwd', str(self.project), '--harness', 'claude', '--brief', 'x'],
                     ['start', '--no-worktree', '--cwd', str(self.project), '--base-sha', BASE, '--harness', 'claude', '--brief', 'x']):
            code, _, error = self.invoke(args); self.assertEqual(code, 2)
        before = len(self.fake.calls)
        code, output, error = self.invoke(['--help']); self.assertEqual((code, error), (0, '')); self.assertIn('start', output)
        code, output, error = self.invoke(['--version']); self.assertEqual(output.strip(), __version__)
        self.assertEqual(len(self.fake.calls), before)
        code, output, error = self.invoke(['ls', '--human']); self.assertEqual(code, 0); self.assertIn(value['run_id'][:8], output)
        code, output, error = self.invoke(['status', value['run_id'], '--human']); self.assertEqual(code, 0); self.assertIn('run_id', output)

    def test_named_codex_and_explicit_cloud_launch_use_the_requested_backend(self):
        code, output, error = self.invoke(['start', '--repo', 'console', '--target', 'workstation', '--harness', 'codex', '--brief', 'fixture'])
        self.assertEqual((code, error), (0, '')); value = json.loads(output)
        self.assertEqual(value['target'], 'workstation'); self.assertTrue(value['terminal'].startswith('workstation/'))
        code, output, error = self.invoke(['start', '--repo', 'fixture/poc', '--target', 'cloud', '--base-sha', BASE,
                                           '--harness', 'claude', '--model', 'claude-sonnet-5-5', '--brief', 'fixture'])
        self.assertEqual((code, error), (0, '')); self.assertEqual(json.loads(output)['transport'], 'cloud')
        self.assertEqual(self.cloud.calls[-1][0], 'start')

    def test_invalid_launch_options_and_missing_defaults_never_create_a_terminal(self):
        for option in ('-1', 'nan'):
            before = len(self.fake.calls)
            code, _, error = self.invoke(['start', '--repo', 'console', '--harness', 'claude', '--brief', 'fixture', '--prime-timeout', option])
            self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'INVALID_PRIME_TIMEOUT')
            self.assertFalse(any(argv[1] == 'run' for argv, _ in self.fake.calls[before:]))
        self.app.settings['harness_defaults'] = {}
        code, _, error = self.invoke(['start', '--repo', 'console', '--harness', 'claude', '--brief', 'fixture'])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'MODEL_REQUIRED')
        code, _, error = self.invoke(['start', '--no-worktree', '--cwd', str(self.project), '--role', 'planning',
                                      '--harness', 'opencode', '--model', 'provider/model-1', '--brief', 'fixture'])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'AGENT_REQUIRED')
        with self.assertRaisesRegex(ExecutorError, 'Storage paths'):
            Application(self.settings, state_root='relative')

    def test_dirty_automatic_cloud_routing_is_a_structured_warning(self):
        self.fake.git.dirty = True
        code, output, error = self.invoke(['start', '--repo', 'console', '--harness', 'claude', '--brief', 'fixture'])
        self.assertEqual(code, 0); self.assertEqual(json.loads(output)['target'], 'cloud')
        log = json.loads(error)
        self.assertEqual(log['log']['level'], 'warning'); self.assertIn('DIRTY_WORKTREE', log['log']['message'])

    def test_private_cloud_configuration_is_lazy_and_saved_run_configuration_is_preferred(self):
        from test_cloud import CONFIG
        self.app.cloud_override = None
        self.app.settings['cloud_config_file'] = str(self.root / 'missing-cloud.json')
        self.start()  # Optional cloud configuration must not break hc runs.
        code, _, error = self.invoke(['start', '--target', 'cloud', '--repo', 'fixture/poc', '--base-sha', BASE,
                                      '--harness', 'claude', '--model', 'claude-sonnet-5-5', '--brief', 'fixture'])
        self.assertEqual(code, 1); self.assertEqual(json.loads(error)['error']['code'], 'CLOUD_CONFIG_REQUIRED')
        spec = task(); self.app.store.create(spec, transport='cloud', target='cloud')
        config = self.app.store.root / spec.run_id / 'cloud.json'; config.write_text(json.dumps(CONFIG.to_dict())); config.chmod(0o600)
        self.assertEqual(self.app.cloud(spec.run_id).config, CONFIG)


class ConfigAndPackageTests(unittest.TestCase):
    def test_config_precedence_and_insecure_preferred_config_never_fall_through(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory); user = home / '.config/console-exec/config.json'; user.parent.mkdir(parents=True)
            alternate = home / 'alternate.json'; explicit = home / 'explicit.json'
            for file in (user, alternate, explicit): file.write_text(json.dumps(SETTINGS)); file.chmod(0o600)
            env = {'HOME': str(home), 'EXECUTOR_CONFIG_FILE': str(alternate)}
            self.assertEqual(executor_config_path(explicit, environ=env), explicit)
            self.assertEqual(executor_config_path(environ=env), alternate)
            self.assertEqual(executor_config_path(environ={'HOME': str(home)}), user)
            self.assertEqual(load_executor_settings(environ={'HOME': str(home)}), SETTINGS)
            user.chmod(0o644)
            with self.assertRaisesRegex(ExecutorError, 'EXECUTOR_CONFIG_INSECURE'):
                load_executor_settings(environ={'HOME': str(home)})
            user.unlink()
            self.assertEqual(executor_config_path(environ={'HOME': str(home)}).name, 'config.local.json')

    def test_main_loads_an_explicit_private_config_for_offline_listing(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); config = root / 'config.json'
            config.write_text(json.dumps({'trusted_repositories': {}, 'state_root': str(root / 'runs'), 'handoff_root': str(root / 'handoff')}))
            config.chmod(0o600); output = io.StringIO(); errors = io.StringIO()
            self.assertEqual(main(['ls', '--config', str(config)], stdout=output, stderr=errors), 0)
            self.assertEqual(json.loads(output.getvalue()), {'runs': []}); self.assertEqual(errors.getvalue(), '')
            config.chmod(0o644); output = io.StringIO(); errors = io.StringIO()
            self.assertEqual(main(['ls', '--config', str(config)], stdout=output, stderr=errors), 1)
            self.assertEqual(json.loads(errors.getvalue())['error']['code'], 'EXECUTOR_CONFIG_INSECURE')

    def test_package_metadata_pins_runtime_dependencies_and_only_public_data(self):
        metadata = tomllib.loads((ROOT / 'executors/pyproject.toml').read_text())
        self.assertEqual(metadata['project']['version'], __version__)
        self.assertEqual(metadata['project']['scripts']['console-exec'], 'executors.cli:main')
        self.assertEqual(set(metadata['project']['dependencies']), set((ROOT / 'executors/requirements.in').read_text().splitlines()))
        data = metadata['tool']['setuptools']['package-data']['executors']
        self.assertIn('task.schema.json', data); self.assertIn('result.schema.json', data); self.assertIn('requirements.txt', data)
        self.assertFalse(any('*' in value or 'local.json' in value for value in data))
        self.assertFalse(metadata['tool']['setuptools']['include-package-data'])

    def test_symlinked_wrapper_and_module_entrypoint_show_help_without_config_or_hc(self):
        with tempfile.TemporaryDirectory(prefix='executor cli ') as directory:
            alias = Path(directory) / 'console-exec'; alias.symlink_to(ROOT / 'executors/bin/console-exec')
            environment = {**os.environ, 'EXECUTOR_CONFIG_FILE': str(Path(directory) / 'absent.json')}
            result = subprocess.run([str(alias), '--version'], cwd=directory, env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
            self.assertEqual((result.returncode, result.stdout.strip()), (0, __version__.encode()))
            result = subprocess.run([str(ROOT / '.venv/bin/python'), '-m', 'executors', '--help'], cwd=ROOT,
                                    env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
            self.assertEqual(result.returncode, 0); self.assertIn(b'cleanup', result.stdout)
