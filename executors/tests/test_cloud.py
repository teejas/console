import base64
import contextlib
import dataclasses
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

from executors import cloud_invoke
from executors.cloud_protocol import (BOTO3_PIN, COUNTS, FAILURE, MAX_SECONDS,
    CloudConfig, cloud_task, cloud_wire_task, save_artifacts, summary_reader, viewer_event)
from executors.cloud_transport import CloudTransport
from executors.contract import RunState
from executors.exec_runner import (CLOUD_MODEL, ExecutorError, MAX_PATCH, Runner,
                                   harness_argv, scrub_environment)
from helpers import assert_executor_event, BASE, FakeGit, FakeProcess, completed, result, task

CONFIG = CloudConfig(runtime_arn='arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/poc_test',
    sso_profile='dedicated-test-profile', region='us-east-1', public_repo='fixture/poc', account_id='123456789012',
    expected_sso_user='fixture-agent', expected_sso_role='FixtureInvokeOnly', blocked_repo_owners=('blocked-owner',))
ACCOUNT = CONFIG.account_id
ROOT = Path(__file__).resolve().parents[2]


def spec(**kwargs):
    return task(**{'repo': CONFIG.public_repo, 'model': 'claude-sonnet-5-5', 'timeout_s': MAX_SECONDS, **kwargs})


def final_event(value, patch=b'test patch\n', report=b'Raw report: never print me'):
    return {'event_type': 'result', 'result': value.to_dict(),
            'patch_b64': base64.b64encode(patch).decode(), 'report_b64': base64.b64encode(report).decode()}


class Body:
    def __init__(self, events):
        self.data = b''.join(b'data: ' + json.dumps(e).encode() + b'\n\n' for e in events); self.closed = False
    def iter_chunks(self, chunk_size):
        for offset in range(0, len(self.data), 37): yield self.data[offset:offset + 37]
    def close(self): self.closed = True


class InvokeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup); self.out = Path(self.tmp.name)
        self.task = spec(); self.value = result(self.task); self.output = io.StringIO()
        self.client = Mock(); self.body = Body([{'event_type': 'init', 'text': 'do not expose', 'seq': 999}, final_event(self.value)])
        self.client.invoke_agent_runtime.return_value = {'contentType': 'text/event-stream', 'response': self.body}

    def invocation(self): return cloud_invoke.Invocation(self.task, CONFIG, self.out, self.client, output=self.output)

    def test_stream_projection_checks_keys_and_values_even_on_malicious_types(self):
        for kind in ('init', 'tool_use', 'progress', 'result'):
            value = viewer_event({'event_type': kind, 'tool_name': 'Bash; injected', 'step': 3.5,
                                  'input_tokens': 'print me', 'output_tokens': True, 'cache_read_tokens': -1,
                                  'elapsed_s': float('nan'), 'message': 'secret', 'args': {'bad': 'stuff'}})
            self.assertEqual(value, {'event_type': kind, 'step': 3, **({'tool_name': 'unknown'} if kind == 'tool_use' else {})})
        for name in ('Read', 'Edit', 'Write', 'Glob', 'Grep'):
            self.assertEqual(viewer_event({'event_type': 'tool_use', 'tool_name': name})['tool_name'], name)
        for bad in (None, [], {}, 'Injected', 3):
            self.assertIsNone(viewer_event({'event_type': bad}))
            self.assertEqual(viewer_event({'event_type': 'tool_use', 'tool_name': bad})['tool_name'], 'unknown')
        self.assertEqual(viewer_event({'event_type': 'error', 'code': 'injected', 'message': 'raw'}), FAILURE)

    def test_invoke_persists_binary_artifacts_and_always_stops_and_closes(self):
        value = self.invocation().run()
        self.assertEqual(value, self.value)
        args = self.client.invoke_agent_runtime.call_args.kwargs
        self.assertEqual(args['agentRuntimeArn'], CONFIG.runtime_arn); self.assertEqual(args['runtimeSessionId'], self.task.run_id)
        self.assertEqual(args['qualifier'], 'DEFAULT'); self.assertEqual(args['accept'], 'text/event-stream')
        self.assertEqual(json.loads(args['payload'])['repo_url'], 'https://github.com/fixture/poc.git')
        self.client.stop_runtime_session.assert_called_once_with(runtimeSessionId=self.task.run_id, agentRuntimeArn=CONFIG.runtime_arn, qualifier='DEFAULT')
        self.assertTrue(self.body.closed); self.assertEqual((self.out / 'changes.patch').read_bytes(), b'test patch\n')
        self.assertNotIn('Raw report', self.output.getvalue()); self.assertNotIn('expose', self.output.getvalue())
        self.assertEqual([json.loads(line) for line in self.output.getvalue().splitlines()], [{'event_type': 'init', 'seq': 1}, {'event_type': 'result', 'seq': 2}])

    def test_failure_invoke_and_invalid_final_artifacts_still_stop(self):
        self.client.invoke_agent_runtime.side_effect = RuntimeError('injected failure')
        with self.assertRaisesRegex(RuntimeError, 'injected'): self.invocation().run()
        self.client.stop_runtime_session.assert_called_once()
        self.assertFalse((self.out / 'result.json').exists())
        self.client.reset_mock(side_effect=True); self.client.invoke_agent_runtime.return_value = {'contentType': 'text/event-stream', 'response': Body([final_event(self.value, b'corrupt')])}
        with self.assertRaises(ExecutorError): self.invocation().run()
        self.client.stop_runtime_session.assert_called_once(); self.assertFalse((self.out / 'result.json').exists())

    def test_cancel_and_timeout_stop_and_close_the_stream(self):
        for timed_out in (False, True):
            self.client.reset_mock(); invocation = self.invocation(); invocation.body = self.body
            if timed_out: invocation.timeout()
            else: invocation.cancel(signal.SIGTERM, None)
            self.assertTrue(invocation.cancelled); self.assertEqual(invocation.timed_out, timed_out)
            self.client.stop_runtime_session.assert_called_once(); self.assertTrue(self.body.closed)
            invocation.stop(); self.client.stop_runtime_session.assert_called_once()

    def test_sse_crlf_and_partial_chunks_are_accepted_but_truncated_or_duplicate_results_are_not(self):
        self.body.data = self.body.data.replace(b'\n', b'\r\n'); self.assertEqual(self.invocation().run(), self.value)
        for events in ([final_event(self.value), final_event(self.value)], [{'event_type': 'progress'}]):
            (self.out / 'result.json').unlink(missing_ok=True)
            self.client.invoke_agent_runtime.return_value = {'contentType': 'text/event-stream', 'response': Body(events)}
            with self.assertRaises(ExecutorError): self.invocation().run()
            self.assertFalse((self.out / 'result.json').exists())

    def test_no_completion_marker_if_stop_fails(self):
        self.client.stop_runtime_session.side_effect = RuntimeError('stop failed')
        with self.assertRaises(RuntimeError): self.invocation().run()
        self.assertFalse((self.out / 'result.json').exists())

    def test_exception_path_logs_raw_exception_only_to_private_stderr_file(self):
        atomic = {'task.json': self.task.to_dict(), 'cloud.json': CONFIG.to_dict()}
        for name, value in atomic.items(): (self.out / name).write_text(json.dumps(value))
        argv = ['--out', str(self.out), '--task', str(self.out / 'task.json'), '--config', str(self.out / 'cloud.json')]
        output = io.StringIO(); stderr = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(stderr):
            code = cloud_invoke.safe_main(argv, session_factory=Mock(side_effect=RuntimeError('injected secret error')))
        self.assertEqual(code, 1); self.assertEqual(output.getvalue(), json.dumps(FAILURE) + '\n'); self.assertEqual(stderr.getvalue(), '')
        log = self.out / 'invoke.stderr'; self.assertIn('injected secret error', log.read_text())
        self.assertEqual(log.stat().st_mode & 0o777, 0o600)

    def test_native_stderr_is_redirected_and_identity_only_mode_never_invokes(self):
        for name, value in {'task.json': self.task.to_dict(), 'cloud.json': CONFIG.to_dict()}.items():
            (self.out / name).write_text(json.dumps(value))
        argv = ['--out', str(self.out), '--config', str(self.out / 'cloud.json'), '--verify-identity']
        session = object(); checked = Mock(); client = Mock(); output = io.StringIO()
        def factory(_):
            os.write(2, b'private native stderr marker\n')
            return session
        with contextlib.redirect_stdout(output):
            code = cloud_invoke.safe_main(argv, session_factory=factory, check_identity=checked, client_factory=client)
        self.assertEqual(code, 0); self.assertEqual(json.loads(output.getvalue()), {'event_type': 'init'})
        checked.assert_called_once_with(session, CONFIG); client.assert_not_called()
        self.assertIn('private native stderr marker', (self.out / 'invoke.stderr').read_text())

    def test_expired_sso_prints_only_fixed_failure_and_never_invokes(self):
        for name, value in {'task.json': self.task.to_dict(), 'cloud.json': CONFIG.to_dict()}.items():
            (self.out / name).write_text(json.dumps(value))
        argv = ['--out', str(self.out), '--config', str(self.out / 'cloud.json'), '--task', str(self.out / 'task.json')]
        output = io.StringIO(); client = Mock()
        with contextlib.redirect_stdout(output):
            code = cloud_invoke.safe_main(argv, session_factory=Mock(return_value=object()),
                check_identity=Mock(side_effect=RuntimeError('SSO expired private context')), client_factory=client)
        self.assertEqual(code, 1); self.assertEqual(json.loads(output.getvalue()), FAILURE); client.assert_not_called()
        self.assertIn('SSO expired private context', (self.out / 'invoke.stderr').read_text())

    def test_sdk_session_uses_configured_sso_profile(self):
        factory = Mock()
        with patch.dict(sys.modules, {'boto3': SimpleNamespace(Session=factory)}): cloud_invoke.sdk_session(CONFIG)
        factory.assert_called_once_with(profile_name=CONFIG.sso_profile, region_name='us-east-1')

    def test_sso_token_requires_provider_and_frozen_token(self):
        provider = Mock()
        session = SimpleNamespace(_session=object())
        with patch.dict(sys.modules, {'botocore.tokens': SimpleNamespace(SSOTokenProvider=Mock(return_value=provider))}):
            provider.load_token.return_value = None
            with self.assertRaisesRegex(ExecutorError, 'SSO_LOGIN_REQUIRED'):
                cloud_invoke.sso_token(session)
            token = Mock()
            provider.load_token.return_value = token
            token.get_frozen_token.return_value = None
            with self.assertRaisesRegex(ExecutorError, 'SSO_LOGIN_REQUIRED'):
                cloud_invoke.sso_token(session)
            token.get_frozen_token.return_value = SimpleNamespace(token='fake-token')
            self.assertEqual(cloud_invoke.sso_token(session), 'fake-token')

    def test_identity_account_role_and_username_mismatches_logout_without_exposing_token(self):
        session = Mock(); sts = Mock(); sso = Mock(); session.client.side_effect = lambda name: {'sts': sts, 'sso': sso}[name]
        good = {'Account': ACCOUNT, 'Arn': f'arn:aws:sts::{ACCOUNT}:assumed-role/AWSReservedSSO_{CONFIG.expected_sso_role}_abc123/{CONFIG.expected_sso_user}'}
        sts.get_caller_identity.return_value = good
        sso.list_accounts.return_value = {'accountList': [{'accountId': ACCOUNT}]}
        sso.list_account_roles.return_value = {'roleList': [{'roleName': CONFIG.expected_sso_role}]}
        logout = Mock(); clear_cache = Mock(); cloud_invoke.identity_check(session, CONFIG, clear_cache=clear_cache, token_provider=lambda _: 'fake-token', logout=logout); logout.assert_not_called()
        for identity in ({**good, 'Account': '111111111111'}, {**good, 'Arn': good['Arn'].replace('/fixture-agent', '/other-agent')},
                         {**good, 'Arn': good['Arn'].replace(CONFIG.expected_sso_role, 'AdministratorAccess')}):
            sts.get_caller_identity.return_value = identity
            with self.assertRaises(ExecutorError): cloud_invoke.identity_check(session, CONFIG, clear_cache=clear_cache, token_provider=lambda _: 'fake-token', logout=logout)
            self.assertEqual(logout.call_args.args[0], ['aws', 'sso', 'logout'])
        sts.get_caller_identity.return_value = good
        sso.list_accounts.return_value = {'accountList': [{'accountId': ACCOUNT}, {'accountId': '111111111111'}]}
        with self.assertRaisesRegex(ExecutorError, 'SSO_SCOPE_MISMATCH'):
            cloud_invoke.identity_check(session, CONFIG, clear_cache=clear_cache, token_provider=lambda _: 'fake-token', logout=logout)

    def test_identity_sso_page_sizes_and_pagination(self):
        session = Mock(); sts = Mock(); sso = Mock()
        session.client.side_effect = lambda name: {'sts': sts, 'sso': sso}[name]
        sts.get_caller_identity.return_value = {'Account': ACCOUNT,
            'Arn': f'arn:aws:sts::{ACCOUNT}:assumed-role/AWSReservedSSO_{CONFIG.expected_sso_role}_abc123/{CONFIG.expected_sso_user}'}
        sso.list_accounts.side_effect = [
            {'accountList': [], 'nextToken': 'accounts-page-2'},
            {'accountList': [{'accountId': ACCOUNT}]},
        ]
        sso.list_account_roles.side_effect = [
            {'roleList': [], 'nextToken': 'roles-page-2'},
            {'roleList': [{'roleName': CONFIG.expected_sso_role}]},
        ]
        logout = Mock(); clear_cache = Mock()
        cloud_invoke.identity_check(session, CONFIG, token_provider=lambda _: 'fake-token',
                                    logout=logout, clear_cache=clear_cache)
        sso.list_accounts.assert_has_calls([
            call(accessToken='fake-token', maxResults=100),
            call(accessToken='fake-token', maxResults=100, nextToken='accounts-page-2'),
        ])
        sso.list_account_roles.assert_has_calls([
            call(accessToken='fake-token', maxResults=100, accountId=ACCOUNT),
            call(accessToken='fake-token', maxResults=100, accountId=ACCOUNT, nextToken='roles-page-2'),
        ])
        self.assertEqual(sso.list_accounts.call_count, 2)
        self.assertEqual(sso.list_account_roles.call_count, 2)
        logout.assert_not_called(); clear_cache.assert_not_called()

    def test_identity_rejects_extra_sso_scope_on_later_pages(self):
        for extra_scope in ('account', 'role'):
            with self.subTest(extra_scope=extra_scope):
                session = Mock(); sts = Mock(); sso = Mock()
                session.client.side_effect = lambda name: {'sts': sts, 'sso': sso}[name]
                sts.get_caller_identity.return_value = {'Account': ACCOUNT,
                    'Arn': f'arn:aws:sts::{ACCOUNT}:assumed-role/AWSReservedSSO_{CONFIG.expected_sso_role}_abc123/{CONFIG.expected_sso_user}'}
                sso.list_accounts.side_effect = [
                    {'accountList': [{'accountId': ACCOUNT}], 'nextToken': 'accounts-page-2'},
                    {'accountList': [{'accountId': '111111111111'}] if extra_scope == 'account' else []},
                ]
                sso.list_account_roles.side_effect = [
                    {'roleList': [{'roleName': CONFIG.expected_sso_role}], 'nextToken': 'roles-page-2'},
                    {'roleList': [{'roleName': 'OtherRole'}] if extra_scope == 'role' else []},
                ]
                logout = Mock(); clear_cache = Mock()
                with self.assertRaisesRegex(ExecutorError, 'SSO_SCOPE_MISMATCH'):
                    cloud_invoke.identity_check(session, CONFIG, token_provider=lambda _: 'fake-token',
                                                logout=logout, clear_cache=clear_cache)
                logout.assert_called_once(); clear_cache.assert_called_once_with(session, CONFIG)

    def test_network_errors_and_expired_tokens_do_not_logout_or_clear_cache(self):
        session = Mock(); logout = Mock(); clear_cache = Mock()
        session.client.return_value.get_caller_identity.side_effect = RuntimeError('network throttled')
        with self.assertRaises(RuntimeError):
            cloud_invoke.identity_check(session, CONFIG, logout=logout, clear_cache=clear_cache)
        logout.assert_not_called(); clear_cache.assert_not_called()
        session.client.return_value.get_caller_identity.side_effect = None
        session.client.return_value.get_caller_identity.return_value = {'Account': ACCOUNT,
            'Arn': f'arn:aws:sts::{ACCOUNT}:assumed-role/AWSReservedSSO_{CONFIG.expected_sso_role}_123/{CONFIG.expected_sso_user}'}
        with self.assertRaisesRegex(ExecutorError, 'SSO_LOGIN_REQUIRED'):
            cloud_invoke.identity_check(session, CONFIG, token_provider=Mock(side_effect=ExecutorError('SSO_LOGIN_REQUIRED')),
                                       logout=logout, clear_cache=clear_cache)
        logout.assert_not_called(); clear_cache.assert_not_called()

    def test_mismatch_clears_only_the_profiles_cached_token_even_if_logout_fails(self):
        import hashlib
        for profile in ({'sso_session': 'fixture-session'}, {'sso_start_url': 'https://fixture.awsapps.com/start'}):
            key = profile.get('sso_session') or profile['sso_start_url']
            session = SimpleNamespace(_session=SimpleNamespace(full_config={'profiles': {CONFIG.sso_profile: profile}}))
            target = self.out / (hashlib.sha1(key.encode()).hexdigest() + '.json')
            target.write_text('fake-token'); other = self.out / 'other.json'; other.write_text('keep')
            cloud_invoke.clear_sso_cache(session, CONFIG, cache_dir=self.out)
            self.assertFalse(target.exists()); self.assertEqual(other.read_text(), 'keep')
        session = Mock(); session.client.return_value.get_caller_identity.return_value = {'Account': '111111111111', 'Arn': 'wrong'}
        clear = Mock()
        with self.assertRaises(RuntimeError):
            cloud_invoke.identity_check(session, CONFIG, logout=Mock(side_effect=RuntimeError('logout failed')), clear_cache=clear)
        clear.assert_called_once_with(session, CONFIG)

    def test_identity_and_repository_policy_are_configuration(self):
        with self.assertRaisesRegex(ExecutorError, 'POC_PUBLIC_REPO_ONLY'):
            dataclasses.replace(CONFIG, public_repo='BLOCKED-OWNER/repo')
        with self.assertRaisesRegex(ExecutorError, 'INVALID_RUNTIME_ARN'):
            dataclasses.replace(CONFIG, account_id='999999999999')
        self.assertTrue(CONFIG.execution_role_valid('arn:aws:iam::123456789012:role/FixtureExec'))
        self.assertFalse(CONFIG.execution_role_valid('arn:aws:iam::999999999999:role/FixtureExec'))
        self.assertEqual(CloudConfig.from_dict(CONFIG.to_dict()), CONFIG)


class FakeLocal:
    def __init__(self): self.calls = []; self.rows = []; self.drop = False; self.snapshot = b''
    def __call__(self, argv, **kwargs):
        self.calls.append((argv, kwargs))
        if argv[0] == 'git':
            if 'clone' in argv: Path(argv[-1]).mkdir(parents=True)
            return completed(argv, stdout=b'https://github.com/fixture/poc.git\n' if 'get-url' in argv else b'')
        if argv[0] == 'hc':
            if argv[1] == 'run':
                if self.drop: raise subprocess.TimeoutExpired('hc', 1)
                return completed(argv, stdout=b'{"address":"t7"}')
            if argv[1] == 'ls':
                key, value = argv[argv.index('--label') + 1].split('=', 1)
                rows = [row for row in self.rows if not isinstance(row.get('labels'), dict)
                        or row['labels'].get(key) == value]
                return completed(argv, stdout=json.dumps({'terminals': rows}).encode())
            if argv[1] == 'read': return completed(argv, stdout=self.snapshot)
        return completed(argv)


class TransportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup); self.root = Path(self.tmp.name)
        self.command = FakeLocal(); self.stop = Mock(); self.quarantine = Mock()
        self.quarantine.return_value.apply.return_value = SimpleNamespace(
            worktree=self.root / 'quarantine', head_sha='b' * 40,
            changed_paths=('src/app.py', 'old.txt'), diff_stat='src/app.py | 2 +-')
        self.transport = CloudTransport(CONFIG, state_root=self.root / 'runs', repo_root=self.root / 'repos',
            handoff_root=self.root / 'handoff', command=self.command, stop=self.stop, quarantine_factory=self.quarantine)

    def test_start_exact_isolated_uv_argv_cwd_labels_local_only_and_persisted_starting(self):
        current = self.command.__call__
        def observe(argv, **kwargs):
            if argv[:2] == ['hc', 'run']: self.assertEqual(self.transport.store.read(self.task.run_id)['state'], 'starting')
            return current(argv, **kwargs)
        self.task = spec(); self.transport.command = observe; handle = self.transport.start(self.task)
        self.assertEqual(handle.transport, 'cloud'); self.assertEqual(handle.terminal, 't7')
        argv = next(argv for argv, _ in self.command.calls if argv[:2] == ['hc', 'run'])
        out = (self.root / 'runs' / self.task.run_id).resolve()
        self.assertEqual(argv[argv.index('--') + 1:], ['uv', 'run', '--no-project', '--no-config', '--with', f'boto3=={BOTO3_PIN}',
            '--with-requirements', str(ROOT / 'executors/requirements.txt'),
            str(ROOT / 'executors/cloud_invoke.py'), '--config', str(out / 'cloud.json'), '--out', str(out), '--task', str(out / 'task.json')])
        self.assertEqual(argv[argv.index('--cwd') + 1], str(out)); self.assertNotIn('--on', argv)
        self.assertIn('executor=cloud', argv); self.assertIn('task=' + self.task.run_id, argv)
        self.assertTrue(any(argv[0] == 'git' and 'clone' in argv and 'core.hooksPath=/dev/null' in argv for argv, _ in self.command.calls))

    def test_launch_keeps_default_parent_and_exit_notifications(self):
        self.transport.start(spec())
        argv = next(argv for argv, _ in self.command.calls if argv[:2] == ['hc', 'run'])
        self.assertNotIn('--no-notify', argv)
        self.assertNotIn('--parent', argv)
        self.assertIn('--outlive-parent', argv)

    def test_launch_names_and_persists_labels_with_authoritative_cloud_identity(self):
        task = spec(labels={'role': 'implementation', 'task': 'review fixture', 'custom': 'value'})
        expected = {**dict(task.labels), 'exec.run_id': task.run_id, 'exec.transport': 'cloud',
                    'exec.target': 'cloud', 'executor': 'cloud', 'repo': task.repo, 'branch': task.branch}
        current = self.transport.command
        def observe(argv, **kwargs):
            if argv[:2] == ['hc', 'run']:
                self.assertEqual(self.transport.store.read(task.run_id).get('labels'), expected)
            return current(argv, **kwargs)
        self.transport.command = observe
        handle = self.transport.start(task)
        argv = next(argv for argv, _ in self.command.calls if argv[:2] == ['hc', 'run'])
        self.assertEqual(argv[argv.index('--name') + 1], 'exec-' + task.run_id[:8])
        labels = dict(argv[i + 1].split('=', 1) for i, arg in enumerate(argv) if arg == '--label')
        self.assertEqual(labels, expected)
        self.command.rows = [{'address': 't7', 'state': 'live', 'labels': labels}]
        self.assertEqual(self.transport.status(handle), RunState.RUNNING)
        self.assertIn('exec.run_id=' + task.run_id, self.command.calls[-1][0])

    def test_legacy_state_still_reconciles_by_task_label(self):
        task = spec(); handle = self.transport.start(task)
        self.transport.store.update(task.run_id, labels={})
        self.command.rows = [{'address': 't7', 'state': 'live', 'labels': {'task': task.run_id}}]
        self.assertEqual(self.transport.status(handle), RunState.RUNNING)
        self.assertIn('task=' + task.run_id, self.command.calls[-1][0])

    def test_cap_and_public_repo_and_model_are_enforced_before_launch(self):
        for value in (spec(timeout_s=3301), spec(model='claude-opus-5-5'), spec(repo='blocked-owner/private-repo'), spec(repo='foreign/poc')):
            with self.assertRaises(ExecutorError): self.transport.start(value)
        self.assertEqual(self.command.calls, [])
        handle = self.transport.start(spec(timeout_s=3300)); self.assertEqual(handle.transport, 'cloud')

    def test_invoke_cwd_inside_any_git_checkout_is_rejected_before_launch(self):
        (self.root / '.git').mkdir()
        with self.assertRaisesRegex(ExecutorError, 'CLOUD_UNSAFE_CWD'):
            self.transport.start(spec())
        self.assertEqual(self.command.calls, [])

    def test_starting_drop_reconciles_without_relaunch_and_null_labels_are_ok(self):
        self.command.drop = True; task = spec(); handle = self.transport.start(task)
        self.assertEqual(self.transport.store.read(task.run_id)['state'], 'outcome_unknown')
        self.transport.start(task); self.assertEqual(sum(argv[:2] == ['hc', 'run'] for argv, _ in self.command.calls), 1)
        self.command.rows = [{'address': 't7', 'state': 'live', 'labels': None}]
        self.assertEqual(self.transport.status(handle), RunState.RUNNING)

    def test_stream_never_returns_raw_hc_output_even_on_exception(self):
        task = spec(); handle = self.transport.start(task)
        self.command.rows = [{'address': 't7', 'state': 'live'}]
        self.command.snapshot = b'raw secret traceback\n{"event_type":"tool_use","tool_name":"Bash","secret":"leak","step":2,"seq":1}\n'
        stream = self.transport.stream(handle)
        assert_executor_event(self, next(stream), {'event_type': 'tool_use', 'tool_name': 'unknown', 'step': 2, 'seq': 1}, handle.run_id, 'cloud')
        self.transport.hc = Mock(side_effect=ExecutorError('injected secret'))
        assert_executor_event(self, next(stream), FAILURE, handle.run_id, 'cloud')
        stream.close()

    def test_stream_deduplicates_overlapping_read_windows_by_sequence(self):
        handle = self.transport.start(spec()); self.command.rows = [{'address': 't7', 'state': 'live'}]
        def snapshot(events): return b''.join(json.dumps(event).encode() + b'\n' for event in events)
        first = {'event_type': 'init', 'seq': 1}; second = {'event_type': 'tool_use', 'tool_name': 'Read', 'seq': 2}
        self.command.snapshot = snapshot([first, second]); stream = self.transport.stream(handle)
        assert_executor_event(self, next(stream), first, handle.run_id, 'cloud')
        assert_executor_event(self, next(stream), second, handle.run_id, 'cloud')
        third = {'event_type': 'progress', 'step': 3, 'seq': 3}
        self.command.snapshot = snapshot([first, second, third])
        assert_executor_event(self, next(stream), third, handle.run_id, 'cloud')
        last = {'event_type': 'result', 'seq': 4}; self.command.snapshot = snapshot([first, second, third, last])
        assert_executor_event(self, next(stream), last, handle.run_id, 'cloud')
        state = self.transport.store.read(handle.run_id)
        saved_task = cloud_task(state['task']); save_artifacts(Path(state['out']), saved_task, final_event(result(saved_task)))
        self.command.rows = [{'address': 't7', 'state': 'finished', 'exit_code': 0}]
        with self.assertRaises(StopIteration): next(stream)
        stream.close()

    def test_cancel_stops_runtime_in_finally_even_if_hc_kill_fails(self):
        handle = self.transport.start(spec()); self.transport.hc = Mock(side_effect=ExecutorError('CLOUD_HC_FAILED'))
        with self.assertRaises(ExecutorError): self.transport.cancel(handle)
        self.stop.assert_called_once_with(CONFIG, handle.run_id)
        self.assertEqual(self.transport.store.read(handle.run_id)['state'], 'cancelled')

    def test_collect_verifies_caps_hash_and_uses_reader_and_existing_quarantine(self):
        task = spec(); handle = self.transport.start(task); state = self.transport.store.read(task.run_id); out = Path(state['out'])
        value = result(task); save_artifacts(out, task, final_event(value))
        self.command.rows = [{'address': 't7', 'state': 'finished', 'exit_code': 0}]
        self.assertEqual(self.transport.collect(handle), value)
        self.quarantine.assert_called_once_with(state['repo_path']); self.quarantine.return_value.apply.assert_called_once_with(value, b'test patch\n')
        summary = json.loads((self.root / 'handoff' / task.run_id / 'report.md').read_text())
        self.assertEqual(summary['tests_run'], 'not_verified'); self.assertNotIn('Raw report', json.dumps(summary))
        review = self.quarantine.return_value.apply.return_value
        self.assertEqual(summary['files_changed'], list(review.changed_paths))
        self.assertEqual(summary['diff_stat'], review.diff_stat)
        self.assertEqual(json.loads((out / 'summary.json').read_text()), summary)
        self.assertTrue(self.transport.store.read(task.run_id)['collected'])
        self.assertEqual(self.transport.collect(handle), value)
        self.quarantine.return_value.apply.assert_called_once()

    def test_collect_rejects_corrupt_hash_and_oversized_patch_before_quarantine(self):
        task = spec(); handle = self.transport.start(task); state = self.transport.store.read(task.run_id); out = Path(state['out'])
        save_artifacts(out, task, final_event(result(task))); self.command.rows = [{'address': 't7', 'state': 'finished', 'exit_code': 0}]
        for data in (b'corrupt patch', b'x' * (MAX_PATCH + 1)):
            (out / 'changes.patch').write_bytes(data)
            with self.assertRaises(ExecutorError): self.transport.collect(handle)
        self.quarantine.assert_not_called()

    def test_failed_run_report_is_collected_safely_without_applying_failed_patch(self):
        task = spec(); handle = self.transport.start(task); state = self.transport.store.read(task.run_id); out = Path(state['out'])
        value = result(task, status='failed'); save_artifacts(out, task, final_event(value))
        self.command.rows = [{'address': 't7', 'state': 'finished', 'exit_code': 1}]
        self.assertEqual(self.transport.collect(handle), value); self.quarantine.assert_not_called()
        summary = json.loads((self.root / 'handoff' / task.run_id / 'report.md').read_text())
        self.assertEqual(summary['blockers'], ['WORKER_NOT_SUCCEEDED'])
        self.assertEqual(summary['files_changed'], [])
        self.assertNotIn('diff_stat', summary)

    def test_cleanup_failed_runs_requires_explicit_dismissal_and_is_idempotent(self):
        for status in ('failed', 'timed_out', 'cancelled', 'rate_limited'):
            for collected in (False, True):
                with self.subTest(status=status, collected=collected):
                    task = spec(); handle = self.transport.start(task)
                    self.transport.store.update(task.run_id, status, collected=collected)
                    before = sum(argv[:2] == ['hc', 'rm'] for argv, _ in self.command.calls)
                    with self.assertRaisesRegex(ExecutorError, 'KEEP_FAILED_WORKTREE'):
                        self.transport.cleanup(handle)
                    self.assertEqual(sum(argv[:2] == ['hc', 'rm'] for argv, _ in self.command.calls), before)
                    self.transport.cleanup(handle, dismiss_failed=True)
                    self.assertTrue(self.transport.store.read(task.run_id)['cleaned'])
                    self.transport.cleanup(handle, dismiss_failed=True)
                    self.assertEqual(sum(argv[:2] == ['hc', 'rm'] for argv, _ in self.command.calls), before + 1)
                    self.assertTrue((self.root / 'runs' / task.run_id / 'task.json').exists())
        self.quarantine.assert_not_called()

    def test_cleanup_still_requires_terminal_state_and_successful_collection(self):
        for dismiss in (False, True):
            task = spec(); handle = self.transport.start(task)
            with self.assertRaisesRegex(ExecutorError, 'RUN_NOT_FINISHED'):
                self.transport.cleanup(handle, dismiss_failed=dismiss)
            self.transport.store.update(task.run_id, 'succeeded')
            with self.assertRaisesRegex(ExecutorError, 'KEEP_FAILED_WORKTREE'):
                self.transport.cleanup(handle, dismiss_failed=dismiss)
            self.transport.store.update(task.run_id, collected=True)
            self.transport.cleanup(handle, dismiss_failed=dismiss)
            self.assertTrue(self.transport.store.read(task.run_id)['cleaned'])

    def test_local_timeout_marker_preserves_timed_out_state_without_worker_artifacts(self):
        task = spec(); handle = self.transport.start(task); state = self.transport.store.read(task.run_id)
        Path(state['out'], 'invoke-status.json').write_text(json.dumps({'status': 'timed_out'}))
        self.command.rows = [{'address': 't7', 'state': 'finished', 'exit_code': 1}]
        self.assertEqual(self.transport.status(handle), RunState.TIMED_OUT)



class CloudRunnerTests(unittest.TestCase):
    def test_cloud_mode_skips_laptop_trust_but_preserves_mmds_and_pins_bedrock(self):
        env = scrub_environment({'HOME': '/tmp/mock', 'USER': 'mock', 'AWS_REGION': CONFIG.region, 'AWS_CONTAINER_CREDENTIALS_FULL_URI': 'http://169.254.170.2/v2/creds',
            'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE': '/tmp/token', 'AWS_ACCESS_KEY_ID': 'fake-key', 'GH_TOKEN': 'fake-gh'}, cloud=True)
        self.assertEqual(env['CLAUDE_CODE_USE_BEDROCK'], '1'); self.assertEqual(env['AWS_REGION'], 'us-east-1')
        self.assertEqual(env['ANTHROPIC_MODEL'], CLOUD_MODEL);
        self.assertEqual(env['ANTHROPIC_DEFAULT_HAIKU_MODEL'], CLOUD_MODEL)
        self.assertEqual(env['ANTHROPIC_SMALL_FAST_MODEL'], CLOUD_MODEL); self.assertIn('AWS_CONTAINER_CREDENTIALS_FULL_URI', env)
        self.assertNotIn('AWS_ACCESS_KEY_ID', env); self.assertNotIn('GH_TOKEN', env)
        self.assertIn(CLOUD_MODEL, harness_argv(spec(), env, cloud=True))
        for scenario in ('ok', 'dirty', 'head'):
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp); cwd = root / 'wt'; cwd.mkdir(); gitdir = root / 'gitdir'; gitdir.mkdir()
                (cwd / '.git').write_text(f'gitdir: {gitdir}\n')
                git = FakeGit(); git.origin = b'foreign'; git.ancestor = False; git.dirty = scenario == 'dirty'; git.committed = scenario == 'head'
                popen = Mock(return_value=FakeProcess())
                value = Runner(cwd, root / 'out', cloud=True, command=git, popen=popen,
                    environ={'HOME': str(root), 'USER': 'mock', 'AWS_REGION': CONFIG.region}, stdout=io.StringIO()).run(spec())
                self.assertEqual(value.status, 'succeeded' if scenario == 'ok' else 'failed')
                self.assertFalse(any('get-url' in argv or 'merge-base' in argv for argv, _ in git.calls))
                if scenario == 'ok': self.assertIn(CLOUD_MODEL, popen.call_args.args[0])
                else: popen.assert_not_called()


class CloudWireCompatibilityTests(unittest.TestCase):
    def test_projection_and_invocation_match_frozen_v4_worker_schema(self):
        from jsonschema import Draft202012Validator, FormatChecker
        schema = json.loads(Path(__file__).with_name('fixtures').joinpath('task.v4.schema.json').read_text())
        validator = Draft202012Validator(schema, format_checker=FormatChecker())
        local = spec(target='cloud', labels={'role': 'implementation', 'task': 'review fixture'})
        wire = cloud_wire_task(local)
        self.assertFalse(validator.is_valid(local.to_dict()))
        validator.validate(wire)
        self.assertEqual(set(wire), {'run_id', 'repo', 'base_sha', 'branch', 'harness', 'model', 'brief', 'creds', 'timeout_s'})
        traced = dataclasses.replace(local, traceparent='00-' + 'a' * 32 + '-' + 'b' * 16 + '-01', correlation_id='fixture')
        validator.validate(cloud_wire_task(traced))
        self.assertEqual(cloud_wire_task(traced)['correlation_id'], 'fixture')
        with tempfile.TemporaryDirectory() as directory:
            client = Mock()
            client.invoke_agent_runtime.return_value = {'contentType': 'text/event-stream', 'response': Body([final_event(result(local))])}
            cloud_invoke.Invocation(local, CONFIG, directory, client, output=io.StringIO()).run()
            payload = json.loads(client.invoke_agent_runtime.call_args.kwargs['payload'])
            validator.validate(payload['task'])
            self.assertEqual(payload['task'], wire)
        self.assertEqual(local.labels['role'], 'implementation')
        with self.assertRaisesRegex(ExecutorError, 'CLOUD_WORKTREE_REQUIRED'):
            cloud_wire_task(SimpleNamespace(no_worktree=True))

    def test_cloud_cleanup_has_shared_keyword_contract(self):
        import inspect
        parameter = inspect.signature(CloudTransport.cleanup).parameters['dismiss_failed']
        self.assertEqual(parameter.kind, inspect.Parameter.KEYWORD_ONLY)
        self.assertIs(parameter.default, False)

    def test_real_v4_cloud_state_with_repo_path_recovers_as_cloud(self):
        from executors.exec_runner import atomic_json
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); command = FakeLocal()
            transport = CloudTransport(CONFIG, state_root=root / 'runs', repo_root=root / 'repos',
                                       handoff_root=root / 'handoff', command=command)
            local = spec(); transport.start(local)
            state = transport.store.read(local.run_id)
            self.assertTrue(state['repo_path']); self.assertNotIn('name', state)
            self.assertNotIn('harness_bin', state)
            state.pop('transport'); state.pop('target')
            atomic_json(transport.store.root / local.run_id / 'state.json', state)
            handle = transport.store.handle(local.run_id, settings={'default_target': 'local', 'laptop_machine': 'workstation'})
            self.assertEqual((handle.transport, handle.target), ('cloud', 'cloud'))
            command.rows = [{'address': 't7', 'state': 'live'}]
            self.assertEqual(transport.status(handle), RunState.RUNNING)

    def test_repository_free_tasks_are_rejected_before_any_cloud_configuration_or_calls(self):
        from helpers import planner_task
        value = planner_task()
        for operation in (CloudTransport().start, cloud_task, cloud_wire_task):
            argument = value.to_dict() if operation is cloud_task else value
            with self.assertRaisesRegex(ExecutorError, 'CLOUD_WORKTREE_REQUIRED'):
                operation(argument)
