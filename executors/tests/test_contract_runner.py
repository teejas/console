import dataclasses
import io
import json
import os
import re
from pathlib import Path
import select
import signal
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch
import sys
import time

from executors.contract import (CloudTransport, RunHandle, RunState, StateStore, infer_run_routing)
from executors.exec_runner import (ExecutorError, Git, MAX_BRIEF, MAX_EVENTS, MAX_PATCH, MAX_REPORT,
                                  RunResult, Runner, TaskSpec, clean_report, harness_argv, iso_now, scrub_environment, verify_trust)
from helpers import BASE, HEAD, FakeGit, FakeProcess, SETTINGS, result, task

TRACEPARENT = '00-' + 'a' * 32 + '-' + 'b' * 16 + '-01'


class ContractTests(unittest.TestCase):
    def test_optional_trace_fields_roundtrip_and_reject_invalid_values_in_schema_and_runtime(self):
        schema = json.loads(Path(__file__).parents[1].joinpath('task.schema.json').read_text())
        self.assertFalse(schema['additionalProperties'])
        self.assertNotIn('traceparent', schema['required'])
        self.assertNotIn('traceparent', task().to_dict())
        spec = task(traceparent=TRACEPARENT, correlation_id='v-fake-42')
        self.assertEqual(TaskSpec.from_dict(spec.to_dict()), spec)
        examples = {
            'traceparent': [TRACEPARENT, TRACEPARENT[:-2] + '00'],
            'correlation_id': ['v-fake-42', 'a' * 32],
        }
        invalid = {
            'traceparent': ['', TRACEPARENT.upper(), TRACEPARENT + '\n', TRACEPARENT.replace('a' * 32, '0' * 32),
                            TRACEPARENT.replace('b' * 16, '0' * 16), TRACEPARENT.replace('00-', '01-', 1)],
            'correlation_id': ['', 'has space', '../escape', 'x\ny', 'value\n', 'x' * 129],
        }
        for key in examples:
            pattern = schema['properties'][key]['pattern']
            for value in examples[key]:
                self.assertIsNotNone(re.search(pattern, value))
            for value in invalid[key]:
                with self.subTest(key=key, value=value):
                    self.assertIsNone(re.search(pattern, value))
                    with self.assertRaises(ExecutorError):
                        TaskSpec.from_dict({**task().to_dict(), key: value})
            with self.assertRaises(ExecutorError):
                TaskSpec.from_dict({**task().to_dict(), key: None})

    def test_only_validated_task_parent_and_local_telemetry_allowlist_reach_harness(self):
        source = dict(HOME='/Users/mock', USER='mock', AWS_REGION='us-west-2', TRACEPARENT=TRACEPARENT.replace('a', 'c'),
            CLAUDE_CODE_ENABLE_TELEMETRY='1', CLAUDE_CODE_ENHANCED_TELEMETRY_BETA='1',
            OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:4318', OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf',
            OTEL_TRACES_EXPORTER='otlp', OTEL_METRICS_EXPORTER='otlp', OTEL_LOGS_EXPORTER='otlp',
            OTEL_LOG_USER_PROMPTS='1', OTEL_LOG_TOOL_DETAILS='1', OTEL_LOG_FUTURE_CONTENT='1',
            OTEL_RESOURCE_ATTRIBUTES='user.email=private@example.invalid', OTEL_SERVICE_NAME='private-name',
            OTEL_EXPORTER_OTLP_HEADERS='Authorization=Bearer fake', HTTPS_PROXY='http://example.invalid')
        env = scrub_environment(source, traceparent=TRACEPARENT)
        self.assertEqual(env['TRACEPARENT'], TRACEPARENT)
        for key in ('CLAUDE_CODE_ENABLE_TELEMETRY', 'CLAUDE_CODE_ENHANCED_TELEMETRY_BETA',
                    'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_PROTOCOL',
                    'OTEL_TRACES_EXPORTER', 'OTEL_METRICS_EXPORTER', 'OTEL_LOGS_EXPORTER'):
            self.assertEqual(env[key], source[key])
        for key in ('OTEL_LOG_USER_PROMPTS', 'OTEL_LOG_TOOL_DETAILS', 'OTEL_LOG_FUTURE_CONTENT',
                    'OTEL_RESOURCE_ATTRIBUTES', 'OTEL_SERVICE_NAME', 'OTEL_EXPORTER_OTLP_HEADERS', 'HTTPS_PROXY'):
            self.assertNotIn(key, env)
        self.assertIn('TRACEPARENT=' + TRACEPARENT, harness_argv(task(), env))
        self.assertNotIn('TRACEPARENT', scrub_environment(source))
        self.assertNotIn('TRACEPARENT', scrub_environment(source, traceparent='invalid'))
        cloud = scrub_environment(source, cloud=True, traceparent=TRACEPARENT)
        self.assertFalse(any(key.startswith(('OTEL_', 'TRACEPARENT', 'CLAUDE_CODE_ENABLE_TELEMETRY',
                                             'CLAUDE_CODE_ENHANCED_TELEMETRY')) for key in cloud))
        self.assertEqual(cloud['DISABLE_ADOT_OBSERVABILITY'], 'true')
        self.assertEqual(cloud['AWS_REGION'], 'us-west-2')
        self.assertEqual(cloud['AWS_DEFAULT_REGION'], 'us-west-2')
        for override in [dict(OTEL_EXPORTER_OTLP_ENDPOINT='https://example.invalid:4318'),
                         dict(OTEL_EXPORTER_OTLP_LOGS_ENDPOINT='https://example.invalid:4318/v1/logs'),
                         dict(OTEL_EXPORTER_OTLP_ENDPOINT='http://fake@127.0.0.1:4318'),
                         dict(OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:4318?token=fake'),
                         dict(OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:invalid'),
                         dict(OTEL_TRACES_EXPORTER='console'), dict(OTEL_EXPORTER_OTLP_PROTOCOL='grpc')]:
            with self.subTest(override=override):
                rejected = scrub_environment({**source, **override}, traceparent=TRACEPARENT)
                self.assertFalse(any(key.startswith('OTEL_') or key in ('CLAUDE_CODE_ENABLE_TELEMETRY',
                    'CLAUDE_CODE_ENHANCED_TELEMETRY_BETA') for key in rejected))
                self.assertEqual(rejected['TRACEPARENT'], TRACEPARENT)

    def test_schema_rejects_caller_trust_refs_creds_and_unsupported_harnesses(self):
        data = task().to_dict()
        with self.assertRaises(ExecutorError) as trust_failure:
            TaskSpec.from_dict({**data, 'trust': 'trusted'})
        self.assertEqual(trust_failure.exception.code, 'INVALID_TASK')
        cases = [
            ({'base_sha': 'refs/pull/9/head'}, 'INVALID_BASE_SHA'),
            ({'creds': ['GH_TOKEN']}, 'CREDS_NOT_ALLOWED'),
            ({'harness': 'unknown'}, 'HARNESS_NOT_SUPPORTED'),
            ({'brief': 'x' * (MAX_BRIEF + 1)}, 'BRIEF_TOO_LARGE'),
        ]
        for override, expected_code in cases:
            with self.subTest(override=list(override)):
                with self.assertRaises(ExecutorError) as failure:
                    TaskSpec.from_dict({**data, **override})
                self.assertEqual(failure.exception.code, expected_code)
        with self.assertRaises(ExecutorError) as handle_failure:
            RunHandle('../../escape')
        self.assertEqual(handle_failure.exception.code, 'INVALID_RUN_ID')

    def test_task_schema_and_semantic_guards_apply_to_direct_construction(self):
        for override in ({'creds': None}, {'timeout_s': None}, {'repo': '../../escape'},
                         {'base_sha': BASE + '\n'}, {'run_id': 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'},
                         {'branch': 'exec/00000000-0000-4000-8000-000000000000'},
                         {'brief': 'é' * MAX_BRIEF}):
            with self.subTest(field=list(override)), self.assertRaises(ExecutorError):
                task(**override)

    def test_full_model_ids_with_or_without_date_suffix_are_accepted(self):
        schema = json.loads(Path(__file__).parents[1].joinpath('task.schema.json').read_text())
        for harness, model in [('claude', 'claude-opus-5-5'), ('claude', 'claude-sonnet-5-5'),
                               ('claude', 'claude-sonnet-4-5-20250929'), ('codex', 'gpt-5.4'),
                               ('codex', 'gpt-5.3-codex'), ('codex', 'gpt-5.1-codex-mini'),
                               ('codex', 'o3-2025-04-16')]:
            with self.subTest(harness=harness, model=model):
                self.assertEqual(task(harness=harness, model=model).model, model)
                self.assertIsNotNone(re.fullmatch(schema['properties']['model']['pattern'], model))

    def test_model_aliases_and_incomplete_ids_are_rejected(self):
        schema = json.loads(Path(__file__).parents[1].joinpath('task.schema.json').read_text())
        for model in ('opusplan', 'best', 'opus', 'sonnet', 'haiku', 'default', 'auto', 'fable',
                      'claude-opus', 'claude-sonnet-latest', 'pinned-test-model', 'codex', 'gpt-5-latest', 'o3'):
            with self.subTest(model=model):
                for harness in ('claude', 'codex'):
                    with self.assertRaisesRegex(ExecutorError, 'INVALID_MODEL'):
                        task(harness=harness, model=model)
                self.assertIsNone(re.fullmatch(schema['properties']['model']['pattern'], model))
        with self.assertRaisesRegex(ExecutorError, 'INVALID_MODEL'):
            task(harness='codex', model='claude-sonnet-4-5-20250929')
        with self.assertRaisesRegex(ExecutorError, 'INVALID_MODEL'):
            task(harness='claude', model='gpt-5.3-codex')

    def test_interactive_run_result_allows_null_patch_usage_and_exit_code(self):
        spec = task()
        interactive = RunResult(spec.run_id, 'succeeded', None, BASE, HEAD,
                                patch_sha256=None, patch_bytes=None, patch_path=None, usage=None,
                                started_at=iso_now(), finished_at=iso_now(), diff_stat=' 1 file changed')
        self.assertEqual(RunResult.from_dict(interactive.to_dict()), interactive)
        with self.assertRaisesRegex(ExecutorError, 'INVALID_RESULT'):
            RunResult(spec.run_id, 'succeeded', 0, BASE, HEAD,
                      patch_sha256='0' * 64, patch_bytes=None, patch_path=None, usage=None,
                      started_at=iso_now(), finished_at=iso_now())

    def test_result_wire_requires_usage_and_all_other_required_fields(self):
        data = result(task()).to_dict()
        schema = json.loads(Path(__file__).parents[1].joinpath('result.schema.json').read_text())
        for field in schema['required']:
            with self.subTest(field=field), self.assertRaises(ExecutorError):
                RunResult.from_dict({key: value for key, value in data.items() if key != field})
        self.assertIsNone(RunResult.from_dict({**data, 'usage': None}).usage)

    def test_result_timestamps_require_rfc3339_date_time_with_timezone(self):
        data = result(task()).to_dict()
        for field in ('started_at', 'finished_at'):
            for timestamp in ('2026-12-03', '2026-12-03T12:34:56', '2026-12-03T12:34:56+25:00'):
                invalid = {**data, field: timestamp}
                with self.subTest(field=field, timestamp=timestamp):
                    with self.assertRaisesRegex(ExecutorError, 'INVALID_RESULT'):
                        RunResult.from_dict(invalid)
                    with self.assertRaisesRegex(ExecutorError, 'INVALID_RESULT'):
                        RunResult(**invalid)
            for timestamp in ('2026-12-03T12:34:56Z', '2026-12-03T12:34:56-08:00'):
                self.assertEqual(getattr(RunResult.from_dict({**data, field: timestamp}), field), timestamp)

    def test_schema_rejects_invalid_result_fields_and_non_json_numbers(self):
        data = result(task()).to_dict()
        for override in ({'status': 'running'}, {'exit_code': True}, {'base_sha': BASE + '\n'},
                         {'patch_bytes': MAX_PATCH + 1}, {'report_path': '../report.md'},
                         {'patch_path': '../changes.patch'}, {'error_code': 'invalid code'},
                         {'usage': {}}, {'usage': {**data['usage'], 'input_tokens': True}},
                         {'usage': {**data['usage'], 'cost_usd': float('nan')}},
                         {'usage': {**data['usage'], 'cost_usd': float('inf')}},
                         {'retry_after_s': float('nan')}, {'retry_after_s': -1},
                         {'diff_stat': 'é' * MAX_REPORT}, {'unexpected': True}):
            with self.subTest(override=override), self.assertRaises(ExecutorError):
                RunResult.from_dict({**data, **override})

    def test_starting_unknown_reconcile_running_blocked_terminal_is_final_and_start_is_cas(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = StateStore(Path(tmp)); spec = task(); store.create(spec)
            store.update(spec.run_id, 'starting', expected='queued')
            with self.assertRaises(ExecutorError):
                store.update(spec.run_id, 'starting', expected='queued')
            store.update(spec.run_id, 'outcome_unknown'); store.update(spec.run_id, 'blocked')
            store.update(spec.run_id, 'running'); store.update(spec.run_id, 'blocked')
            store.update(spec.run_id, 'running'); store.update(spec.run_id, 'succeeded')
            with self.assertRaises(ExecutorError):
                store.update(spec.run_id, 'running')
            self.assertEqual(store.read(spec.run_id)['state'], 'succeeded')
            self.assertEqual(store.create(spec)['state'], 'succeeded')
            self.assertEqual(RunState.BLOCKED, 'blocked')

    def test_unconfigured_cloud_rejects_every_contract_method(self):
        cloud = CloudTransport()
        for method in ('start', 'stream', 'status', 'cancel', 'collect', 'cleanup'):
            with self.subTest(method=method), self.assertRaisesRegex(ExecutorError, 'CLOUD_NOT_CONFIGURED'):
                value = getattr(cloud, method)(None)
                if method == 'stream': next(value)


class TrustAndEnvironmentTests(unittest.TestCase):
    def test_allowlisted_ancestor_trusted_and_pr_foreign_repo_dirty_rejected(self):
        git = FakeGit(); spec = task()
        verify_trust(spec, Git('/fake/repo', git), fresh=True, require_head=True, require_clean=True, settings=SETTINGS)
        self.assertTrue(any('+refs/heads/main:refs/remotes/origin/main' in argv for argv, _ in git.calls))
        for scenario in ('pr-head', 'foreign-origin', 'foreign-repo', 'dirty'):
            fake = FakeGit(); value = spec
            if scenario == 'pr-head': fake.ancestor = False
            if scenario == 'foreign-origin': fake.origin = b'git@github.com:someone/fork.git'
            if scenario == 'foreign-repo': value = task(repo='someone/fork')
            if scenario == 'dirty': fake.dirty = True
            with self.subTest(scenario=scenario), self.assertRaises(ExecutorError):
                verify_trust(value, Git('/fake/repo', fake), require_head=True, require_clean=True, settings=SETTINGS)

    def test_environment_has_only_minimal_identity_and_explicit_credential_nulls(self):
        source = dict(HOME='/Users/mock', USER='mock', LOGNAME='mock', PATH='/evil', LANG='en_US.UTF-8',
                      AWS_ACCESS_KEY_ID='obviously-fake', AWS_PROFILE='prod', GH_TOKEN='obviously-fake',
                      GITHUB_TOKEN='obviously-fake', KUBECONFIG='/secret', SSH_AUTH_SOCK='/secret/socket', NODE_OPTIONS='evil')
        env = scrub_environment(source)
        for key in ('AWS_ACCESS_KEY_ID', 'AWS_PROFILE', 'GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'NODE_OPTIONS'):
            self.assertNotIn(key, env)
        self.assertEqual(env['AWS_CONFIG_FILE'], '/dev/null'); self.assertEqual(env['KUBECONFIG'], '/dev/null')
        self.assertEqual(env['GIT_CONFIG_VALUE_0'], ''); self.assertEqual(env['GIT_CONFIG_VALUE_1'], 'no_push')
        self.assertIn('/usr/bin', env['PATH'].split(':')); self.assertNotIn('/evil', env['PATH'])
        self.assertEqual(env['HOME'], '/Users/mock'); self.assertEqual(env['LOGNAME'], 'mock')
        argv = harness_argv(task(), env)
        self.assertEqual(argv[:2], ['/usr/bin/env', '-i'])
        for flag in ('--restricted', '--strict-mcp-config', 'Read,Edit,Write,Glob,Grep', '--no-session-persistence'):
            self.assertIn(flag, argv)
        self.assertNotIn('Bash', argv); self.assertNotIn('--bare', argv)
        with self.assertRaisesRegex(ExecutorError, 'CLOUD_RUNNER_ONLY'):
            harness_argv(task(), env, cloud=False)


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name); self.cwd = self.root / 'worktree'; self.cwd.mkdir()
        self.gitdir = self.root / 'main.git' / 'worktrees' / 'exec'; self.gitdir.mkdir(parents=True)
        (self.cwd / '.git').write_text(f'gitdir: {self.gitdir}\n')
        self.out = self.root / 'out'; self.git = FakeGit(); self.calls = []
        self.env = {'HOME': '/Users/mock', 'USER': 'mock', 'LOGNAME': 'mock',
                    'AWS_REGION': 'us-east-1', 'GH_TOKEN': 'obviously-fake'}

    def cloud_spec(self, **overrides):
        return task(**{'model': 'claude-sonnet-5-5', 'timeout_s': 3300, **overrides})

    def runner(self, process, **options):
        changed = options.pop('changed', False)
        def popen(argv, **kwargs):
            self.calls.append((argv, kwargs)); self.git.changed = changed
            return process
        return Runner(self.cwd, self.out, command=self.git, popen=popen, environ=self.env,
                      stdout=io.StringIO(), settings=SETTINGS, **options)

    def test_non_cloud_runner_is_rejected(self):
        with self.assertRaisesRegex(ExecutorError, 'CLOUD_RUNNER_ONLY'):
            Runner(self.cwd, self.out, cloud=False)

    def test_success_usage_private_artifacts_and_binary_patch(self):
        process = FakeProcess([{'type': 'result', 'result': 'Report\x1b[31m clean',
                                'usage': {'input_tokens': 5, 'output_tokens': 8, 'cache_read_input_tokens': 3}, 'total_cost_usd': .01}])
        result = self.runner(process, changed=True).run(self.cloud_spec())
        self.assertEqual(result.status, 'succeeded'); self.assertEqual(result.usage['cache_read_tokens'], 3)
        self.assertEqual(result.head_sha, HEAD); self.assertEqual((self.out / 'changes.patch').read_bytes(), self.git.patch)
        self.assertEqual(json.loads((self.out / 'result.json').read_text())['status'], 'succeeded')
        self.assertEqual((self.out / 'report.md').read_text(), 'Report clean')
        self.assertEqual((self.out / 'result.json').stat().st_mode & 0o777, 0o600)
        argv, kwargs = self.calls[0]; self.assertTrue(kwargs['start_new_session']); self.assertNotIn('GH_TOKEN', kwargs['env'])
        self.assertTrue(any('format-patch' in argv and '--binary' in argv for argv, _ in self.git.calls))
        self.assertTrue(any('commit' in argv and '--no-verify' in argv for argv, _ in self.git.calls))
        self.assertTrue(all('core.hooksPath=/dev/null' in argv for argv, _ in self.git.calls))

    def test_cloud_runner_does_not_forward_task_trace_context_to_child(self):
        self.env['TRACEPARENT'] = TRACEPARENT.replace('a', 'c')
        result = self.runner(FakeProcess()).run(self.cloud_spec(traceparent=TRACEPARENT))
        self.assertEqual(result.status, 'succeeded')
        argv, options = self.calls[0]
        self.assertNotIn('TRACEPARENT', options['env'])
        self.assertFalse(any(part.startswith('TRACEPARENT=') for part in argv))
        self.assertTrue(all('core.hooksPath=/dev/null' in argv for argv, _ in self.git.calls))

    def test_wrapper_rechecks_cloud_policy_head_and_dirty_before_harness(self):
        for scenario in ('dirty', 'head', 'model', 'timeout'):
            with self.subTest(scenario=scenario):
                self.out = self.root / ('out-' + scenario); self.git = FakeGit()
                spec = self.cloud_spec()
                if scenario == 'dirty': self.git.dirty = True
                if scenario == 'head': self.git.committed = True
                if scenario == 'model': spec = self.cloud_spec(model='claude-opus-5-5')
                if scenario == 'timeout': spec = self.cloud_spec(timeout_s=3301)
                before = len(self.calls)
                result = self.runner(FakeProcess()).run(spec)
                self.assertEqual(result.status, 'failed'); self.assertEqual(len(self.calls), before)
                self.assertTrue((self.out / 'result.json').is_file())

    def test_rate_limit_and_malformed_usage_handled(self):
        process = FakeProcess([{'type': 'system', 'subtype': 'api_retry', 'error': 'rate_limit', 'retry_after_s': 12},
                               {'type': 'result', 'is_error': True, 'result': 'Rate limited', 'usage': []}], exit_code=1)
        result = self.runner(process).run(self.cloud_spec())
        self.assertEqual(result.status, 'rate_limited'); self.assertEqual(result.retry_after_s, 12)

    def test_timeout_and_cancel_kill_the_harness_process_group(self):
        for cancelled in (False, True):
            self.out = self.root / ('cancel' if cancelled else 'timeout'); self.git = FakeGit()
            process = FakeProcess(); kills = []
            ticks = iter([0, 2, 3])
            runner = self.runner(process, killpg=lambda pid, sig: kills.append((pid, sig)), monotonic=lambda: next(ticks))
            if cancelled:
                def popen(argv, **kwargs): runner.process = process; runner.cancel(); return process
                runner.popen = popen
            result = runner.run(dataclasses.replace(self.cloud_spec(), timeout_s=1))
            self.assertEqual(result.status, 'cancelled' if cancelled else 'timed_out')
            self.assertEqual(kills[0], (process.pid, signal.SIGTERM))

    def test_cancel_escalates_to_sigkill_after_process_group_grace(self):
        process = FakeProcess(); process.wait = Mock(side_effect=[subprocess.TimeoutExpired('fake', 15), -9])
        kills = []; runner = self.runner(process, killpg=lambda pid, sig: kills.append((pid, sig))); runner.process = process
        runner.cancel()
        self.assertEqual(kills, [(process.pid, signal.SIGTERM), (process.pid, signal.SIGKILL)])

    def test_patch_and_report_limits(self):
        self.git.patch = b'x' * (MAX_PATCH + 1)
        result = self.runner(FakeProcess([{'type': 'result', 'result': 'x' * (MAX_REPORT + 1)}]), changed=True).run(self.cloud_spec())
        self.assertEqual(result.error_code, 'PATCH_TOO_LARGE'); self.assertEqual(result.patch_bytes, 0)
        report_size = (self.out / 'report.md').stat().st_size
        self.assertLessEqual(report_size, MAX_REPORT)
        self.assertLess(report_size, MAX_REPORT + 1)
        self.assertEqual(report_size, MAX_REPORT)

    def test_no_reexecution_of_finished_result_and_output_must_be_outside_worktree(self):
        spec = self.cloud_spec(); self.runner(FakeProcess()).run(spec)
        with self.assertRaises(ExecutorError): self.runner(FakeProcess()).run(spec)
        with self.assertRaises(ExecutorError):
            Runner(self.cwd, self.cwd / 'output', command=self.git).run(spec)

    def test_gitfile_rewrite_symlink_or_directory_prevents_post_agent_git(self):
        for kind in ('rewrite', 'symlink', 'directory'):
            with self.subTest(kind=kind):
                dotgit = self.cwd / '.git'
                if dotgit.is_dir() and not dotgit.is_symlink(): dotgit.rmdir()
                else: dotgit.unlink(missing_ok=True)
                dotgit.write_text(f'gitdir: {self.gitdir}\n')
                self.out = self.root / ('out-' + kind); self.git = FakeGit()
                runner = self.runner(FakeProcess(), changed=True)
                def mutate(argv, **kwargs):
                    self.calls.append((argv, kwargs)); dotgit.unlink()
                    if kind == 'rewrite': dotgit.write_text('gitdir: attacker\n')
                    elif kind == 'symlink': dotgit.symlink_to(self.gitdir)
                    else: dotgit.mkdir()
                    return FakeProcess()
                runner.popen = mutate
                value = runner.run(self.cloud_spec())
                self.assertEqual(value.error_code, 'GIT_FILE_CHANGED')
                self.assertFalse(any('add' in argv or 'format-patch' in argv for argv, _ in self.git.calls))

    def test_post_agent_git_is_pinned_scrubbed_and_filters_disabled(self):
        original = self.git.__call__
        def config(argv, **kwargs):
            if '--get-regexp' in argv:
                from helpers import completed
                self.git.calls.append((argv, kwargs))
                return completed(argv, stdout=b'filter.test.clean\nfilter.test.process\nfilter.test.required\n')
            return original(argv, **kwargs)
        runner = self.runner(FakeProcess(), changed=True); runner.git.command = config
        self.assertEqual(runner.run(self.cloud_spec()).status, 'succeeded')
        for argv, kwargs in self.git.calls:
            self.assertIn('--git-dir=' + str(self.gitdir.resolve()), argv)
            self.assertIn('--work-tree=' + str(self.cwd.resolve()), argv)
            self.assertNotIn('GH_TOKEN', kwargs['env'])
            self.assertIn('diff.external=', argv)
        post = [argv for argv, _ in self.git.calls if 'add' in argv or 'format-patch' in argv]
        for argv in post:
            for flag in ('filter.test.clean=', 'filter.test.process=', 'filter.test.required=false'):
                self.assertIn(flag, argv)
        self.assertIn('--no-ext-diff', post[-1]); self.assertIn('--no-textconv', post[-1])

    def test_report_escape_scrub(self):
        self.assertEqual(clean_report('x\x1b]0;title\x07\x1b[31my'), 'xy')

    def test_report_truncation_is_utf8_safe_and_event_log_is_tail_bounded(self):
        value = self.runner(FakeProcess([{'type': 'result', 'result': 'é' * MAX_REPORT}])).run(self.cloud_spec())
        self.assertEqual(value.status, 'succeeded')
        self.assertLessEqual((self.out / 'report.md').stat().st_size, MAX_REPORT)
        (self.out / 'report.md').read_text('utf-8')
        self.out = self.root / 'rotated'; self.git = FakeGit()
        events = [{'type': 'assistant', 'message': 'progress' * 3}] * 10 + [{'type': 'result', 'result': 'done'}]
        with patch('executors.exec_runner.MAX_EVENTS', 128):
            self.assertEqual(self.runner(FakeProcess(events)).run(self.cloud_spec()).status, 'succeeded')
        self.assertLessEqual((self.out / 'events.jsonl').stat().st_size, 128)
        self.assertIn('done', (self.out / 'events.jsonl').read_text())

    def test_copied_runner_with_schemas_hash_matches_without_a_harness_run(self):
        import hashlib
        import executors.exec_runner as module
        source = Path(module.__file__).read_bytes(); standalone = self.root / 'exec-runner'
        standalone.write_bytes(source)
        for name in ('task.schema.json', 'result.schema.json'):
            self.root.joinpath(name).write_bytes(Path(module.__file__).with_name(name).read_bytes())
        checked = subprocess.run([sys.executable, str(standalone), '--sha256'], capture_output=True, timeout=5, check=True)
        self.assertEqual(checked.stdout.decode().strip(), hashlib.sha256(source).hexdigest())

    def test_crashed_harness_report_preserves_bounded_stderr_tail(self):
        process = FakeProcess(exit_code=2); process.stdout = io.BytesIO(b'fake harness crashed\n')
        value = self.runner(process).run(self.cloud_spec())
        self.assertEqual(value.status, 'failed'); self.assertEqual(value.exit_code, 2)
        self.assertEqual(value.error_code, 'HARNESS_FAILED')
        self.assertIn('fake harness crashed', (self.out / 'report.md').read_text())

    def test_headless_runner_rejects_codex_harness(self):
        value = self.runner(FakeProcess()).run(task(harness='codex', model='gpt-5.3-codex', timeout_s=3300))
        self.assertEqual(value.status, 'failed')
        self.assertEqual(value.error_code, 'HARNESS_NOT_SUPPORTED')
        self.assertEqual(self.calls, [])


class RealGitRunnerTests(unittest.TestCase):
    def test_post_agent_git_disables_new_filters_and_external_diff(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve(); repo = root / 'repo'; repo.mkdir()
            git = Git(repo)
            git.run('init'); git.run('remote', 'add', 'origin', 'git@github.com:example/console.git')
            (repo / 'app.txt').write_text('base\n'); git.run('add', '--all')
            git.run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                    '-c', 'commit.gpgsign=false', 'commit', '-m', 'base')
            base = git.run('rev-parse', 'HEAD').stdout.decode().strip()
            git.run('update-ref', 'refs/remotes/origin/main', base)
            spec = task(base_sha=base, model='claude-sonnet-5-5', timeout_s=3300); worktree = root / 'worktree'
            git.run('worktree', 'add', '-b', spec.branch, str(worktree), base)
            marker = root / 'filter-executed'
            def popen(argv, **kwargs):
                (worktree / 'app.txt').write_text('changed\n')
                (worktree / '.gitattributes').write_text('app.txt filter=fixture diff=fixture\n')
                git.run('config', 'filter.fixture.clean', f'/usr/bin/touch {marker}')
                git.run('config', 'filter.fixture.required', 'true')
                git.run('config', 'diff.external', f'/usr/bin/touch {marker}')
                git.run('config', 'diff.fixture.textconv', f'/usr/bin/touch {marker}')
                return FakeProcess([{'type': 'result', 'result': 'done'}])
            value = Runner(worktree, root / 'out', popen=popen,
                           environ={'HOME': str(root), 'USER': 'fixture', 'AWS_REGION': 'us-east-1'},
                           stdout=io.StringIO(), settings=SETTINGS).run(spec)
            self.assertEqual(value.status, 'succeeded', value.error_code)
            self.assertFalse(marker.exists())
            self.assertIn(b'+changed', (root / 'out' / 'changes.patch').read_bytes())


class PipeLineReader:
    def __init__(self, fd):
        self.fd = fd
        self.buffer = bytearray()

    def readline(self, timeout=5.0):
        deadline = time.monotonic() + timeout
        while True:
            newline = self.buffer.find(b'\n')
            if newline != -1:
                line = bytes(self.buffer[:newline]).decode()
                del self.buffer[:newline + 1]
                return line
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('Timed out waiting for pipe line')
            ready, _, _ = select.select([self.fd], [], [], remaining)
            if not ready:
                raise TimeoutError('Timed out waiting for pipe line')
            chunk = os.read(self.fd, 4096)
            if not chunk:
                return ''
            self.buffer.extend(chunk)


class LifetimeGuardTests(unittest.TestCase):
    def run_guard(self, *, parent_dies):
        import executors.exec_runner as module
        child_r, child_w = os.pipe()
        child = (
            "import os,signal,sys;"
            " signal.signal(signal.SIGTERM,lambda *_:(os.write(1,b'stopped\\n'),sys.exit(0)));"
            " os.write(1,f'ready:{os.getpid()}\\n'.encode());"
            " [signal.pause() for _ in iter(int,1)]"
        )
        parent = (
            "import os,signal,subprocess,sys;"
            " r,w=os.pipe();"
            " cw=int(sys.argv[4]);"
            " p=subprocess.Popen([sys.executable,sys.argv[1],'--guard',str(r),sys.argv[2],sys.executable,'-S','-c',sys.argv[3]],pass_fds=(r,),stdout=cw,start_new_session=True);"
            " os.close(r); os.close(cw);"
            " os.write(1,f'{p.pid}\\n'.encode());"
            " [signal.pause() for _ in iter(int,1)]"
        )
        env = {**os.environ, 'CONSOLE_EXEC_GUARD_GRACE_S': '0.5'}
        process = None
        group = None
        child_pid = None
        try:
            process = subprocess.Popen(
                [sys.executable, '-S', '-c', parent, module.__file__, '60' if parent_dies else '0.2', child, str(child_w)],
                pass_fds=(child_w,), stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
            )
            os.close(child_w)
            child_w = None
            assert process.stdout is not None
            parent_reader = PipeLineReader(process.stdout.fileno())
            child_reader = PipeLineReader(child_r)
            group = int(parent_reader.readline(timeout=5.0))
            ready = child_reader.readline(timeout=5.0)
            self.assertTrue(ready.startswith('ready:'), ready)
            child_pid = int(ready.split(':', 1)[1])
            if parent_dies:
                process.kill()
                process.wait(timeout=5)
            self.assertEqual(child_reader.readline(timeout=5.0), 'stopped')
            self.assertEqual(child_reader.readline(timeout=5.0), '')
            if not parent_dies:
                self.assertIsNone(process.poll())
            with self.assertRaises(ProcessLookupError):
                os.killpg(child_pid, 0)
        finally:
            if child_w is not None:
                os.close(child_w)
            os.close(child_r)
            if child_pid is not None:
                try:
                    os.killpg(child_pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
            if group is not None:
                try:
                    os.killpg(group, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
            if process is not None:
                if process.poll() is None:
                    process.kill()
                process.communicate(timeout=5)

    def test_guard_stops_fake_child_when_runner_is_sigkilled(self):
        self.run_guard(parent_dies=True)

    def test_guard_enforces_timeout_independently_of_runner(self):
        self.run_guard(parent_dies=False)

    def test_guard_exits_early_after_cooperative_child_and_kills_stubborn_child(self):
        from executors.exec_runner import guard_argv
        for stubborn in (False, True):
            with self.subTest(stubborn=stubborn):
                grace_s = 0.25 if stubborn else 5.0
                env = {**os.environ, 'CONSOLE_EXEC_GUARD_GRACE_S': str(grace_s)}
                handler = 'signal.SIG_IGN' if stubborn else 'lambda *_: sys.exit(0)'
                child = (
                    f"import os,signal,sys;"
                    f" signal.signal(signal.SIGTERM,{handler});"
                    f" os.write(1,f'{{os.getpid()}}\\n'.encode());"
                    f" [signal.pause() for _ in iter(int,1)]"
                )
                reader, writer = os.pipe()
                process = None
                child_pid = None
                try:
                    process = subprocess.Popen(
                        guard_argv(reader, 60, [sys.executable, '-S', '-c', child]),
                        pass_fds=(reader,), start_new_session=True,
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
                    )
                    os.close(reader)
                    reader = None
                    assert process.stdout is not None
                    child_pid = int(PipeLineReader(process.stdout.fileno()).readline(timeout=5.0))
                    started = time.monotonic()
                    os.close(writer)
                    writer = None
                    code = process.wait(timeout=5)
                    elapsed = time.monotonic() - started
                    self.assertEqual(code, 256 - signal.SIGKILL if stubborn else 0)
                    if stubborn:
                        self.assertGreaterEqual(elapsed, grace_s)
                        self.assertLess(elapsed, 3.0)
                    else:
                        self.assertLess(elapsed, 2.0)
                    with self.assertRaises(ProcessLookupError):
                        os.killpg(child_pid, 0)
                finally:
                    if reader is not None:
                        os.close(reader)
                    if writer is not None:
                        os.close(writer)
                    if child_pid is not None:
                        try:
                            os.killpg(child_pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                    if process is not None:
                        if process.poll() is None:
                            process.kill()
                        process.communicate(timeout=5)


class ExtensionContractTests(unittest.TestCase):
    def test_per_harness_model_schema_and_optional_metadata(self):
        from executors.exec_runner import TASK_VALIDATOR
        examples = [('claude', 'claude-opus-5-5', None), ('codex', 'gpt-5.4', None),
                    ('opencode', 'provider/model-1', 'managed')]
        for harness, model, agent in examples:
            spec = task(harness=harness, model=model, agent=agent, target='local',
                        labels={'role': 'planning', 'task': 'review plan', 'custom.key': 'value'})
            self.assertEqual(TaskSpec.from_dict(spec.to_dict()), spec)
            TASK_VALIDATOR.validate(spec.to_dict())
            for other_harness, _, other_agent in examples:
                if other_harness != harness:
                    raw = {**spec.to_dict(), 'harness': other_harness}
                    raw.pop('agent', None)
                    if other_agent:
                        raw['agent'] = other_agent
                    self.assertFalse(TASK_VALIDATOR.is_valid(raw))
        raw = task().to_dict()
        for field in ('target', 'labels', 'agent'):
            self.assertNotIn(field, raw)
        with self.assertRaisesRegex(ExecutorError, 'AGENT_REQUIRED'):
            task(harness='opencode', model='provider/model-1')
        for alias in ('opus', 'sonnet', 'haiku', 'auto', 'default', 'best', 'opusplan', 'o3', 'model-latest'):
            with self.subTest(alias=alias), self.assertRaisesRegex(ExecutorError, 'INVALID_MODEL'):
                task(harness='opencode', model='provider/' + alias, agent='managed')

    def test_metadata_rejects_reserved_labels_collisions_and_invalid_fields(self):
        invalid = [{'agent': 'managed'}, {'target': '../host'}, {'target': 'host\n'},
                   {'labels': None}, {'labels': []}, {'labels': {'custom': ''}},
                   {'labels': {'custom': 'a' * 257}}, {'labels': {'custom': 'bad\nvalue'}},
                   {'labels': {f'key{i}': 'value' for i in range(17)}}]
        for key in ('exec.run_id', 'herdr.test', 'executor', 'repo', 'branch', 'worktree', 'cwd', 'trust', 'Upper'):
            invalid.append({'labels': {key: 'fake'}})
        for override in invalid:
            with self.subTest(override=override), self.assertRaises(ExecutorError):
                task(**override)
        spec = task()
        for value in (spec.run_id, spec.run_id.replace('-', ''), '{' + spec.run_id + '}'):
            with self.subTest(value=value), self.assertRaisesRegex(ExecutorError, 'UUID_TASK_LABEL_FORBIDDEN'):
                task(labels={'task': value})
        for agent in ('bad agent', 'bad\n', 'x' * 65):
            with self.assertRaises(ExecutorError):
                task(harness='opencode', model='provider/model-1', agent=agent)

    def test_legacy_routing_and_persisted_handles(self):
        settings = {'default_target': 'local', 'laptop_machine': 'workstation'}
        legacy = {'name': 'exec-fixture', 'harness_bin': 'codex', 'repo_path': '/srv/repo', 'terminal': 'workstation/t8q'}
        self.assertEqual(infer_run_routing(legacy, settings), ('hc', 'workstation'))
        self.assertEqual(infer_run_routing({**legacy, 'terminal': 't8q'}, settings), ('hc', 'workstation'))
        with self.assertRaisesRegex(ExecutorError, 'LEGACY_TARGET_UNKNOWN'):
            infer_run_routing({**legacy, 'terminal': 't8q'}, {'default_target': 'local'})
        self.assertEqual(infer_run_routing({'repo_path': '/srv/repo', 'terminal': 't7'}, settings), ('cloud', 'cloud'))
        self.assertEqual(infer_run_routing({**legacy, 'transport': 'hc', 'target': 'local'}, settings), ('hc', 'local'))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'cloud.json').write_text('{}')
            self.assertEqual(infer_run_routing({**legacy, 'out': str(root)}, settings, state_root=root), ('cloud', 'cloud'))
            store = StateStore(root / 'runs'); spec = task()
            store.create(spec, transport='hc', target='local')
            handle = store.handle(spec.run_id)
            self.assertEqual((handle.transport, handle.target), ('hc', 'local'))
            legacy['task'] = spec.to_dict()
            legacy.update(state='running', worktree='/srv/worktree', terminal='t8q')
            from executors.exec_runner import atomic_json
            atomic_json(store.root / spec.run_id / 'state.json', legacy)
            handle = store.handle(spec.run_id, settings=settings)
            self.assertEqual((handle.transport, handle.target), ('hc', 'workstation'))

    def test_run_listing_and_prefix_lookup_skip_invalid_entries(self):
        from executors.exec_runner import atomic_json
        with tempfile.TemporaryDirectory() as directory:
            store = StateStore(Path(directory) / 'runs')
            self.assertEqual(store.list_runs(), [])
            ids = ['12345678-0000-4000-8000-000000000001', '12345678-0000-4000-8000-000000000002']
            for run_id in ids:
                store.create(task(run_id=run_id), transport='hc', target='local')
            for name, value in [('not-a-uuid', {}), ('22222222-0000-4000-8000-000000000001', {}),
                                ('22222222-0000-4000-8000-000000000002', []),
                                ('22222222-0000-4000-8000-000000000003', {'task': {'run_id': 'other'}})]:
                atomic_json(store.root / name / 'state.json', value)
            broken = store.root / '33333333-0000-4000-8000-000000000001'
            broken.mkdir(); (broken / 'state.json').write_text('invalid json')
            (store.root / '44444444-0000-4000-8000-000000000001').symlink_to(store.root / ids[0], target_is_directory=True)
            missing = store.root / '55555555-0000-4000-8000-000000000001'; missing.mkdir()
            (missing / 'state.json').symlink_to(store.root / ids[0] / 'state.json')
            self.assertEqual([run['task']['run_id'] for run in store.list_runs()], ids)
            self.assertEqual(store.resolve_run_id(ids[0]), ids[0])
            unique = task(run_id='87654321-0000-4000-8000-000000000001')
            store.create(unique)
            self.assertEqual(store.resolve_run_id('87654321'), unique.run_id)
            with self.assertRaisesRegex(ExecutorError, 'RUN_ID_AMBIGUOUS'):
                store.resolve_run_id('12345678')
            for ref in ('1234567', 'missing-id', '99999999-0000-4000-8000-000000000001'):
                with self.assertRaisesRegex(ExecutorError, 'RUN_NOT_FOUND'):
                    store.resolve_run_id(ref)


class LabelImmutabilityTests(unittest.TestCase):
    def test_validated_labels_are_a_frozen_copy_and_still_serialize_and_replace(self):
        labels = {'role': 'planning', 'task': 'review plan'}
        spec = task(labels=labels)
        labels['repo'] = 'misleading'; labels['task'] = spec.run_id
        self.assertEqual(dict(spec.labels), {'role': 'planning', 'task': 'review plan'})
        with self.assertRaises(TypeError):
            spec.labels['repo'] = 'misleading'
        wire = spec.to_dict(); wire['labels']['role'] = 'changed'
        self.assertEqual(spec.labels['role'], 'planning')
        replaced = dataclasses.replace(spec, traceparent=TRACEPARENT)
        self.assertEqual(replaced.labels, spec.labels)
        self.assertIsNot(replaced.labels, spec.labels)
        self.assertEqual(TaskSpec.from_dict(json.loads(json.dumps(spec.to_dict()))), spec)


class PlannerContractTests(unittest.TestCase):
    def test_planner_wire_omits_repository_fields_and_preserves_constructor_compatibility(self):
        from helpers import planner_task
        from executors.exec_runner import TASK_VALIDATOR
        spec = planner_task(); wire = spec.to_dict()
        self.assertIsNone(spec.repo); self.assertIsNone(spec.base_sha); self.assertIsNone(spec.branch)
        self.assertTrue(TASK_VALIDATOR.is_valid(wire)); self.assertEqual(TaskSpec.from_dict(wire), spec)
        for field in ('repo', 'base_sha', 'branch'): self.assertNotIn(field, wire)
        direct = TaskSpec(spec.run_id, None, None, None, spec.harness, spec.model, spec.brief,
                          no_worktree=True, cwd=spec.cwd, labels={'role': 'planning'})
        self.assertEqual(direct, spec)
        self.assertNotIn('no_worktree', task().to_dict()); self.assertNotIn('cwd', task().to_dict())
        for field in ('repo', 'base_sha', 'branch'):
            with self.assertRaises(ExecutorError): TaskSpec.from_dict({**wire, field: None})

    def test_planner_role_cwd_and_repo_exclusivity_apply_in_schema_and_runtime(self):
        from helpers import planner_task
        from executors.exec_runner import TASK_VALIDATOR
        wire = planner_task().to_dict()
        for override in ({'labels': {}}, {'labels': {'role': 'implementation'}}, {'cwd': 'relative'},
                         {'cwd': '~/handoff/project'}, {'cwd': '/allowed/../outside'}, {'cwd': '/../outside'},
                         {'cwd': '/allowed/line\n'}, {'no_worktree': False}):
            with self.subTest(override=override):
                value = {**wire, **override}
                self.assertFalse(TASK_VALIDATOR.is_valid(value))
                with self.assertRaises(ExecutorError): TaskSpec.from_dict(value)
        missing = dict(wire); missing.pop('labels')
        with self.assertRaisesRegex(ExecutorError, 'NO_WORKTREE_PLANNING_ONLY'): TaskSpec.from_dict(missing)
        with self.assertRaises(ExecutorError): TaskSpec.from_dict({**task().to_dict(), 'cwd': '/srv/handoff/project'})

    def test_nullable_result_shas_require_a_pair_and_no_patch(self):
        value = dataclasses.replace(result(task()), base_sha=None, head_sha=None,
                                    patch_sha256=None, patch_bytes=None, patch_path=None, usage=None)
        self.assertEqual(RunResult.from_dict(value.to_dict()), value)
        from executors.exec_runner import RESULT_VALIDATOR
        for override in ({'base_sha': BASE}, {'head_sha': HEAD}, {'patch_sha256': 'a' * 64,
                         'patch_bytes': 0, 'patch_path': 'changes.patch'}):
            with self.subTest(override=override):
                wire = {**value.to_dict(), **override}
                self.assertFalse(RESULT_VALIDATOR.is_valid(wire))
                with self.assertRaises(ExecutorError): RunResult.from_dict(wire)
        wire = value.to_dict(); wire.pop('usage')
        with self.assertRaises(ExecutorError): RunResult.from_dict(wire)
