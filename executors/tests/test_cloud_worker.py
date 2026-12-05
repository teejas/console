import base64
import contextlib
import http.client
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shlex
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest

from executors.cloud_protocol import FAILURE
from helpers import result
from test_cloud import CONFIG, ROOT, final_event, spec


def module(name, filename):
    loader = importlib.util.spec_from_file_location(name, ROOT / 'cloud-worker' / filename)
    loaded = importlib.util.module_from_spec(loader); loader.loader.exec_module(loaded); return loaded


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.server_module = module('cloud_worker_server', 'server.py')
        self.task = spec(); self.value = result(self.task)
        self.seen = []
        def execute(task, repo, emit):
            self.seen.append((task, repo)); emit({'event_type': 'tool_use', 'tool_name': 'Bash', 'text': 'raw secret'})
            emit(final_event(self.value))
        self.server = self.server_module.make_server(('127.0.0.1', 0), allowed_repo=CONFIG.public_repo, executor=execute)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True); self.thread.start()
        self.addCleanup(self.close)

    def close(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join(timeout=3)

    def request(self, method, path, body=None):
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        connection.request(method, path, json.dumps(body) if body is not None else None, {'Content-Type': 'application/json'})
        response = connection.getresponse(); code = response.status; data = response.read(); connection.close()
        return code, data

    def test_ping_and_invocation_sse_with_mock_runner_path(self):
        self.assertEqual(self.request('GET', '/ping'), (200, b'{"status": "Healthy"}'))
        code, data = self.request('POST', '/invocations', {'task': self.task.to_dict(), 'repo_url': 'https://github.com/fixture/poc.git'})
        self.assertEqual(code, 200); self.assertNotIn(b'raw secret', data); self.assertNotIn(b'Bash', data)
        events = [json.loads(frame[6:]) for frame in data.split(b'\n\n') if frame]
        self.assertEqual(events[0], {'event_type': 'tool_use', 'tool_name': 'unknown'})
        self.assertEqual(events[-1]['result']['run_id'], self.task.run_id); self.assertEqual(len(self.seen), 1)

    def test_invalid_payload_wrong_repo_nonclient_model_and_timeout_rejected_without_execution(self):
        for body in ({}, {'task': self.task.to_dict(), 'repo_url': 'https://evil.invalid/repo'},
                     {'task': spec(timeout_s=3301).to_dict(), 'repo_url': 'https://github.com/fixture/poc.git'},
                     {'task': spec(model='claude-opus-5-5').to_dict(), 'repo_url': 'https://github.com/fixture/poc.git'},
                     {'task': self.task.to_dict(), 'repo_url': 'https://github.com/fixture/poc.git', 'creds': 'bad'}):
            self.assertEqual(self.request('POST', '/invocations', body), (400, b'{"error": "INVALID_PAYLOAD"}'))
        self.assertEqual(self.seen, [])

    def test_worker_failure_emits_only_fixed_error(self):
        self.close(); self._cleanups.pop()
        def fail(*_): raise RuntimeError('do not expose this error')
        self.server = self.server_module.make_server(('127.0.0.1', 0), allowed_repo=CONFIG.public_repo, executor=fail)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True); self.thread.start(); self.addCleanup(self.close)
        code, data = self.request('POST', '/invocations', {'task': self.task.to_dict(), 'repo_url': 'https://github.com/fixture/poc.git'})
        self.assertEqual(code, 200); self.assertEqual(json.loads(data[6:].strip()), FAILURE)

    def test_stalled_request_body_times_out_without_holding_lock(self):
        self.assertEqual(self.server.RequestHandlerClass.timeout, 30)
        self.close(); self._cleanups.pop()
        def execute(task, repo, emit):
            self.seen.append((task, repo))
            emit(final_event(self.value))
        self.server = self.server_module.make_server(
            ('127.0.0.1', 0), allowed_repo=CONFIG.public_repo, executor=execute, request_timeout=0.2)
        self.assertEqual(self.server.RequestHandlerClass.timeout, 0.2)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True); self.thread.start(); self.addCleanup(self.close)
        started = time.monotonic()
        with socket.create_connection(self.server.server_address, timeout=2) as sock:
            sock.sendall(b'POST /invocations HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n')
            data = sock.recv(1024)
        elapsed = time.monotonic() - started
        self.assertEqual(data, b'')
        self.assertLess(elapsed, 1.5)
        self.assertEqual(self.seen, [])
        code, body = self.request('POST', '/invocations', {'task': self.task.to_dict(), 'repo_url': 'https://github.com/fixture/poc.git'})
        self.assertEqual(code, 200)
        self.assertEqual(len(self.seen), 1)
        self.assertIn(self.task.run_id.encode(), body)

    def test_streaming_timeout_releases_lock_without_error_frame(self):
        self.close(); self._cleanups.pop()
        calls = 0
        def execute(task, repo, emit):
            nonlocal calls
            calls += 1
            emit({'event_type': 'init'})
            if calls == 1:
                raise TimeoutError('stalled client socket')
            emit(final_event(self.value))
        self.server = self.server_module.make_server(
            ('127.0.0.1', 0), allowed_repo=CONFIG.public_repo, executor=execute, request_timeout=0.2)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True); self.thread.start(); self.addCleanup(self.close)
        payload = {'task': self.task.to_dict(), 'repo_url': 'https://github.com/fixture/poc.git'}
        code1, data1 = self.request('POST', '/invocations', payload)
        self.assertEqual(code1, 200)
        events1 = [json.loads(frame[6:]) for frame in data1.split(b'\n\n') if frame]
        self.assertEqual(events1, [{'event_type': 'init'}])
        code2, data2 = self.request('POST', '/invocations', payload)
        self.assertEqual(code2, 200)
        events2 = [json.loads(frame[6:]) for frame in data2.split(b'\n\n') if frame]
        self.assertEqual(events2[-1]['result']['run_id'], self.task.run_id)
        self.assertEqual(calls, 2)

    def test_progress_writer_never_passes_model_text_or_arguments(self):
        emitted = []; writer = self.server_module.ProgressWriter(emitted.append)
        writer.write(json.dumps({'type': 'assistant', 'message': {'content': [{'type': 'text', 'text': 'injected'},
            {'type': 'tool_use', 'name': 'Edit', 'input': {'file_path': 'secret'}}]}}) + '\n')
        writer.write(json.dumps({'type': 'result', 'result': 'raw report', 'usage': {'input_tokens': 8}}) + '\n')
        self.assertEqual(emitted[0], {'event_type': 'tool_use', 'tool_name': 'Edit'})
        self.assertNotIn('secret', json.dumps(emitted)); self.assertNotIn('injected', json.dumps(emitted))
        self.assertNotIn('raw report', json.dumps(emitted))


class RecipeTests(unittest.TestCase):
    def test_deploy_and_teardown_are_print_only_with_or_without_dry_run_and_have_no_iam_commands(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary); marker = root / 'unexpected-execution'
            for name in ('aws', 'docker'):
                path = root / name; path.write_text(f'#!/bin/sh\necho called > "{marker}"\nexit 99\n'); path.chmod(0o700)
            config = root / 'config.json'; config.write_text(json.dumps({
                'execution_role_arn': 'arn:aws:iam::123456789012:role/FixtureExec', 'admin_profile': 'fixture-admin',
                'budget_email': 'user@example.com', 'cloud': CONFIG.to_dict(), 'runtime_name': 'fixture_runtime',
                'git_author_name': 'Fixture', 'git_author_email': 'fixture@example.invalid', 'ecr_repository': 'fixture-repository', 'budget_name': 'fixture-budget', 'image_tag': 'test',
            }))
            for filename in ('deploy.py', 'teardown.py'):
                argv = [sys.executable, str(ROOT / 'cloud-worker' / filename), '--config', str(config)]
                if filename == 'teardown.py': argv += ['--runtime-id', 'poc_fixture']
                outputs = []
                for extra in ([], ['--dry-run']):
                    response = subprocess.run(argv + extra, env={**os.environ, 'PATH': str(root)}, capture_output=True, timeout=5, check=True)
                    self.assertFalse(marker.exists()); outputs.append(response.stdout)
                    for line in response.stdout.decode().splitlines():
                        if line.startswith('aws '):
                            self.assertIn(shlex.split(line)[1], {'ecr', 'budgets', 'logs', 'bedrock-agentcore-control'})
                            self.assertNotIn('create-role', line); self.assertNotIn('sso-admin', line); self.assertNotIn('identitystore', line)
                self.assertEqual(outputs[0], outputs[1])
                if filename == 'deploy.py':
                    lines = outputs[0].decode().splitlines()
                    command = shlex.split(next(line for line in lines if 'create-agent-runtime' in line))
                    runtime = json.loads(command[command.index('--cli-input-json') + 1])
                    self.assertEqual(runtime['agentRuntimeName'], 'fixture_runtime'); self.assertEqual(runtime['platformVersion'], 'V2')
                    self.assertEqual(runtime['lifecycleConfiguration'], {'idleRuntimeSessionTimeout': 300})
                    self.assertNotIn('metadataConfiguration', runtime)
                    self.assertEqual(runtime['roleArn'], json.loads(config.read_text())['execution_role_arn'])
                    budget = shlex.split(next(line for line in lines if 'create-budget' in line))
                    notice = json.loads(budget[budget.index('--notifications-with-subscribers') + 1])
                    self.assertEqual([row['Notification']['Threshold'] for row in notice], [50, 80, 100])
                denied = subprocess.run(argv + ['--apply'], env={**os.environ, 'PATH': str(root)}, capture_output=True, timeout=5)
                self.assertNotEqual(denied.returncode, 0); self.assertFalse(marker.exists())

    def test_container_pins_arm64_claude_and_reuses_runner_without_building(self):
        dockerfile = (ROOT / 'cloud-worker/Dockerfile').read_text()
        self.assertIn('--platform=linux/arm64', dockerfile)
        self.assertIn('openssl-snapsafe-libs', dockerfile)
        self.assertRegex(dockerfile, r'(?m)^ARG CLAUDE_CODE_VERSION=\d+\.\d+\.\d+\s*$')
        self.assertIn('@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}', dockerfile)
        self.assertIn('USER worker', dockerfile)
        instructions = [line.strip() for line in re.sub(r'\\\n[ \t]*', ' ', dockerfile).splitlines()
                        if line.strip() and not line.lstrip().startswith('#')]
        def installs_requirements_without_cache(line):
            if not re.match(r'^RUN\s+', line):
                return False
            for segment in re.split(r'\s*(?:&&|;)\s*', line[3:].strip()):
                tokens = shlex.split(segment)
                has_pip = any(tok == 'pip' or tok.endswith('/pip') or tok.startswith('pip3') for tok in tokens)
                if not (has_pip and 'install' in tokens and '--no-cache-dir' in tokens):
                    continue
                for idx, tok in enumerate(tokens):
                    if tok in ('-r', '--requirement') and idx + 1 < len(tokens) and Path(tokens[idx + 1]).name == 'requirements.txt':
                        return True
                    if tok.startswith('--requirement=') and Path(tok.split('=', 1)[1]).name == 'requirements.txt':
                        return True
            return False
        self.assertTrue(any(installs_requirements_without_cache(line) for line in instructions))
        copy_sources = []
        for line in instructions:
            if not re.match(r'^COPY\s+', line):
                continue
            rest = line[4:].strip()
            if rest.startswith('['):
                tokens = json.loads(rest)
            else:
                tokens = shlex.split(rest)
            if any(tok.startswith('--from=') for tok in tokens):
                continue
            paths = [tok for tok in tokens if not tok.startswith('--')]
            self.assertGreaterEqual(len(paths), 2, line)
            copy_sources.extend(paths[:-1])
        self.assertIn('executors/exec_runner.py', copy_sources)
        for name in ('task.schema.json', 'result.schema.json', 'requirements.txt'):
            self.assertIn('executors/' + name, copy_sources)
        dockerignore = [line.strip() for line in (ROOT / 'cloud-worker/Dockerfile.dockerignore').read_text().splitlines()
                        if line.strip() and not line.lstrip().startswith('#')]
        self.assertGreater(len(dockerignore), 1)
        self.assertEqual(dockerignore[0], '**')
        unignored = dockerignore[1:]
        for source in copy_sources:
            with self.subTest(source=source):
                self.assertTrue((ROOT / source).exists())
                normalized = source.lstrip('./')
                self.assertIn('!' + normalized, unignored)
                parent_parts = Path(normalized).parts[:-1]
                for depth in range(1, len(parent_parts) + 1):
                    self.assertIn('!' + '/'.join(parent_parts[:depth]) + '/', unignored)
                last_rule = [rule for rule in dockerignore if rule in (normalized, '!' + normalized)][-1]
                self.assertEqual(last_rule, '!' + normalized)
