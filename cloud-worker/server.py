"""AgentCore's minimal HTTP/SSE contract. No work or SDK clients at startup."""
from __future__ import annotations

import base64
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from executors.cloud_protocol import MAX_FRAME, cloud_task, public_repo_url, viewer_event
from executors.exec_runner import ExecutorError, GIT_FLAGS, Git, Runner, scrub_environment

MAX_PAYLOAD = 8 * 1024 * 1024


class ProgressWriter:
    def __init__(self, emit): self.emit = emit; self.pending = ''
    def write(self, text):
        self.pending += text
        if len(self.pending) > 20 * 1024 * 1024: raise ExecutorError('EVENT_TOO_LARGE')
        while '\n' in self.pending:
            line, self.pending = self.pending.split('\n', 1)
            try: event = json.loads(line)
            except ValueError: continue
            if not isinstance(event, dict): continue
            if event.get('type') == 'assistant':
                message = event.get('message', {})
                for item in message.get('content', []) if isinstance(message, dict) else []:
                    if isinstance(item, dict) and item.get('type') == 'tool_use':
                        self.emit({'event_type': 'tool_use', 'tool_name': item.get('name')})
            elif event.get('type') == 'result':
                usage = event.get('usage', {})
                self.emit({'event_type': 'progress', **{
                    key: usage.get(source) for key, source in [('input_tokens', 'input_tokens'),
                    ('output_tokens', 'output_tokens'), ('cache_read_tokens', 'cache_read_input_tokens')]
                    if isinstance(usage, dict)}})
        return len(text)
    def flush(self): pass


def execute(task, repo_url, emit, *, runner_factory=Runner, command=subprocess.run):
    with tempfile.TemporaryDirectory(prefix='cloud-poc-') as temporary:
        root = Path(temporary); repo = root / 'repo'; worktree = root / 'worktree'; out = root / 'out'
        env = scrub_environment(os.environ)  # Clone cannot use ambient credentials.
        response = command(['git', *GIT_FLAGS, 'clone', '--no-checkout', '--', repo_url, str(repo)],
            env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120, check=False)
        if response.returncode: raise ExecutorError('CLONE_FAILED')
        git = Git(repo, command, env=env)
        git.run('fetch', 'origin', task.base_sha)
        git.run('worktree', 'add', '-b', task.branch, str(worktree), task.base_sha)
        emit({'event_type': 'init'})
        runner = runner_factory(worktree, out, cloud=True, stdout=ProgressWriter(emit))
        result = runner.run(task)
        report = (out / 'report.md').read_bytes(); patch = (out / 'changes.patch').read_bytes()
        # Runner owns the artifact byte limits and result hash. Mini verifies again.
        emit({'event_type': 'result', 'result': result.to_dict(),
              'report_b64': base64.b64encode(report).decode(), 'patch_b64': base64.b64encode(patch).decode()})


def make_server(address=('0.0.0.0', 8080), *, allowed_repo=None, executor=execute, request_timeout: float = 30):
    allowed_repo = allowed_repo or os.environ.get('POC_PUBLIC_REPO')
    lock = threading.Lock()
    class Handler(BaseHTTPRequestHandler):
        timeout = request_timeout
        def log_message(self, *_): pass
        def json_response(self, code, value):
            data = json.dumps(value).encode(); self.send_response(code)
            self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(data)))
            self.end_headers(); self.wfile.write(data)
        def do_GET(self):
            if self.path == '/ping': self.json_response(200, {'status': 'Healthy'})
            else: self.json_response(404, {'error': 'NOT_FOUND'})
        def do_POST(self):
            if self.path != '/invocations': self.json_response(404, {'error': 'NOT_FOUND'}); return
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= MAX_PAYLOAD or self.headers.get_content_type() != 'application/json':
                    raise ExecutorError('INVALID_PAYLOAD')
                payload = json.loads(self.rfile.read(length))
                if set(payload) != {'task', 'repo_url'}: raise ExecutorError('INVALID_PAYLOAD')
                task = cloud_task(payload['task'])
                if not allowed_repo or task.repo != allowed_repo or payload['repo_url'] != public_repo_url(task.repo):
                    raise ExecutorError('POC_PUBLIC_REPO_ONLY')
            except (ExecutorError, ValueError, TypeError, KeyError):
                self.json_response(400, {'error': 'INVALID_PAYLOAD'}); return
            if not lock.acquire(blocking=False): self.json_response(409, {'error': 'BUSY'}); return
            try:
                self.send_response(200); self.send_header('Content-Type', 'text/event-stream')
                self.send_header('Cache-Control', 'no-cache'); self.send_header('Connection', 'close'); self.end_headers()
                self.close_connection = True
                def emit(value):
                    # Artifacts are a separate final frame, never a progress field.
                    event = value if value.get('event_type') == 'result' and 'result' in value else viewer_event(value)
                    if not event: return
                    frame = b'data: ' + json.dumps(event, allow_nan=False).encode() + b'\n\n'
                    if len(frame) > MAX_FRAME: raise ExecutorError('FRAME_TOO_LARGE')
                    self.wfile.write(frame); self.wfile.flush()
                try: executor(task, payload['repo_url'], emit)
                except (BrokenPipeError, ConnectionResetError, TimeoutError): pass
                except Exception: emit({'event_type': 'error'})
            finally: lock.release()
    return ThreadingHTTPServer(address, Handler)


if __name__ == '__main__':
    make_server().serve_forever()
