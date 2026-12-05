import contextlib
from functools import partial
import io
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from jsonschema import Draft202012Validator, FormatChecker

from executors import cloud_invoke
from executors.cli import Application, main
from executors.quarantine import QuarantineApply
from helpers import BASE, HEAD, SETTINGS, completed, result, task
from test_cloud import Body, FakeLocal, final_event
from test_quarantine import FakeQuarantine


def test_cli_cloud_real_config_identity_stream_artifacts_and_quarantine(tmp_path):
    fixtures = Path(__file__).with_name('fixtures')
    config_path = tmp_path / 'cloud.json'
    config_path.write_bytes((fixtures / 'cloud.real-shape.json').read_bytes())
    config_path.chmod(0o600)
    config = json.loads(config_path.read_bytes())
    spec = task(repo=config['public_repo'], model='claude-sonnet-5-5', timeout_s=3300)
    value = result(spec)
    report = b'Fixture worker report\n'
    body = Body([
        {'event_type': 'init'},
        {'event_type': 'tool_use', 'tool_name': 'Edit', 'step': 1},
        {'event_type': 'progress', 'step': 2, 'input_tokens': 10},
        final_event(value, report=report),
    ])
    sts = Mock()
    sts.get_caller_identity.return_value = {
        'Account': config['account_id'],
        'Arn': (f"arn:aws:sts::{config['account_id']}:assumed-role/"
                f"AWSReservedSSO_{config['expected_sso_role']}_abc123/{config['expected_sso_user']}"),
    }
    sso = Mock()
    sso.list_accounts.return_value = {'accountList': [{'accountId': config['account_id']}]}
    sso.list_account_roles.return_value = {'roleList': [{'roleName': config['expected_sso_role']}]}
    runtime = Mock()
    runtime.invoke_agent_runtime.return_value = {'contentType': 'text/event-stream', 'response': body}
    session = Mock()
    session.client.side_effect = lambda name, **kwargs: {
        'sts': sts, 'sso': sso, 'bedrock-agentcore': runtime}[name]
    token_provider = Mock()
    token_provider.load_token.return_value.get_frozen_token.return_value = SimpleNamespace(token='fake-token')
    local = FakeLocal()
    viewer = io.StringIO()

    def command(argv, **kwargs):
        response = local(argv, **kwargs)
        if argv[0] == 'git' and 'get-url' in argv:
            return completed(argv, stdout=f"https://github.com/{config['public_repo']}.git\n".encode())
        if argv[:2] == ['hc', 'run']:
            script = str(Path(cloud_invoke.__file__).resolve())
            args = argv[argv.index(script) + 1:]
            with contextlib.redirect_stdout(viewer):
                code = cloud_invoke.safe_main(args)
            assert code == 0, (tmp_path / 'runs' / spec.run_id / 'invoke.stderr').read_text()
            local.rows = [{'address': 't7', 'state': 'finished', 'exit_code': code,
                           'labels': {'exec.run_id': spec.run_id}}]
        return response

    app = Application({**SETTINGS, 'cloud_config_file': str(config_path), 'repo_root': str(tmp_path / 'repos')},
                      command=command, environ={}, state_root=tmp_path / 'runs', handoff_root=tmp_path / 'handoff')

    def cli(args):
        output = io.StringIO(); errors = io.StringIO()
        assert main(args, application=app, stdout=output, stderr=errors) == 0, errors.getvalue()
        assert errors.getvalue() == ''
        return json.loads(output.getvalue())

    with patch('boto3.Session', return_value=session) as sdk, \
         patch('botocore.tokens.SSOTokenProvider', return_value=token_provider), \
         patch('socket.socket', side_effect=AssertionError('Unexpected network access')), \
         patch('subprocess.Popen', side_effect=AssertionError('Unexpected subprocess')):
        started = cli(['start', '--target', 'cloud', '--repo', spec.repo, '--base-sha', BASE,
                       '--run-id', spec.run_id, '--harness', 'claude', '--model', spec.model,
                       '--timeout', '3300', '--brief', spec.brief])
        assert (started['transport'], started['target'], started['terminal']) == ('cloud', 'cloud', 't7')
        transport = app.cloud(spec.run_id)
        assert transport.config.to_dict() == config
        out = tmp_path / 'runs' / spec.run_id
        assert json.loads((out / 'cloud.json').read_bytes()) == config
        sdk.assert_called_once_with(profile_name=config['sso_profile'], region_name=config['region'])
        sts.get_caller_identity.assert_called_once_with()
        token_provider.load_token.assert_called_once_with()
        for method in (sso.list_accounts, sso.list_account_roles):
            method.assert_called_once()
            assert method.call_args.kwargs['accessToken'] == 'fake-token'
            assert 'nextToken' not in method.call_args.kwargs
        assert sso.list_account_roles.call_args.kwargs['accountId'] == config['account_id']

        runtime.invoke_agent_runtime.assert_called_once()
        invoked = runtime.invoke_agent_runtime.call_args.kwargs
        assert invoked['agentRuntimeArn'] == config['runtime_arn']
        assert invoked['runtimeSessionId'] == spec.run_id
        assert invoked['accept'] == 'text/event-stream'
        payload = json.loads(invoked['payload'])
        schema = json.loads((fixtures / 'task.v4.schema.json').read_bytes())
        Draft202012Validator(schema, format_checker=FormatChecker()).validate(payload['task'])
        assert payload == {'task': {
            'run_id': spec.run_id, 'repo': config['public_repo'], 'base_sha': BASE,
            'branch': f'exec/{spec.run_id}', 'harness': 'claude', 'model': 'claude-sonnet-5-5',
            'brief': spec.brief, 'timeout_s': 3300, 'creds': [],
        }, 'repo_url': f"https://github.com/{config['public_repo']}.git"}
        assert [json.loads(line) for line in viewer.getvalue().splitlines()] == [
            {'event_type': 'init', 'seq': 1},
            {'event_type': 'tool_use', 'tool_name': 'Edit', 'step': 1, 'seq': 2},
            {'event_type': 'progress', 'step': 2, 'input_tokens': 10, 'seq': 3},
            {'event_type': 'result', 'seq': 4},
        ]
        assert body.closed
        runtime.stop_runtime_session.assert_called_once_with(
            runtimeSessionId=spec.run_id, agentRuntimeArn=config['runtime_arn'], qualifier='DEFAULT')
        assert json.loads((out / 'result.json').read_bytes()) == value.to_dict()
        assert (out / 'changes.patch').read_bytes() == b'test patch\n'
        assert (out / 'report.md').read_bytes() == report

        quarantine = FakeQuarantine()
        transport.quarantine_factory = partial(QuarantineApply, command=quarantine, scratch_root=tmp_path)
        collected = cli(['collect', spec.run_id])
        state = app.store.read(spec.run_id)
        assert state['state'] == 'succeeded' and state['collected']
        assert state['quarantine_head'] == HEAD
        assert collected['worktree'] == state['worktree']
        applied = next(kwargs['input'] for argv, kwargs in quarantine.calls if 'am' in argv)
        assert applied == (out / 'changes.patch').read_bytes()
        assert any(argv[0] == 'trufflehog' for argv, _ in quarantine.calls)
        handoff = tmp_path / 'handoff' / spec.run_id
        summary = json.loads((handoff / 'report.md').read_bytes())
        assert summary['files_changed'] == quarantine.changed
        assert summary['diff_stat'] == quarantine.diff_stat.decode().strip()
        assert summary['tests_run'] == 'not_verified'
        assert (handoff / 'changes.patch').read_bytes() == (out / 'changes.patch').read_bytes()
        assert json.loads((handoff / 'result.json').read_bytes()) == value.to_dict()
