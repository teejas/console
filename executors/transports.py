"""hc laptop transport; every external call is injectable for offline testing."""
from __future__ import annotations

import dataclasses
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import time

from .cloud_transport import CloudTransport
from .contract import ExecutorTransport, RunHandle, RunState, StateStore
from .exec_runner import (ExecutorError, GIT_FLAGS, Git, MAX_PATCH, MAX_REPORT, RunResult,
                          TaskSpec, TERMINAL, atomic_json, clean_report, private_write, valid_traceparent,
                          verify_trust, load_executor_settings, validate_executor_settings)


@dataclasses.dataclass(frozen=True)
class Repository:
    mini_path: Path
    laptop_path: str  # Relative to the resolved laptop HOME, or an absolute path.


def repositories_from_settings(settings):
    paths = settings.get('repository_paths')
    if not isinstance(paths, dict): raise ExecutorError('REPOSITORY_PATHS_REQUIRED')
    try:
        return {name: Repository(Path(value['mini_path']).expanduser(), value['laptop_path']) for name, value in paths.items()}
    except (KeyError, TypeError):
        raise ExecutorError('REPOSITORY_PATHS_INVALID') from None


def absolute_remote(home, value):
    if not isinstance(value, str) or not value or '~' in value or any(char in value for char in '\0\n\r'):
        raise ExecutorError('INVALID_REMOTE_PATH')
    path = PurePosixPath(value)
    if '~' in path.parts or '..' in path.parts or not value:
        raise ExecutorError('INVALID_REMOTE_PATH')
    return str(path if path.is_absolute() else PurePosixPath(home) / path)


class LaptopTransport(ExecutorTransport):
    def __init__(self, repositories, *, python_path, machine=None, hc_bin='hc', settings=None,
                 state_root=None, handoff_root=None, command=subprocess.run, exec_timeout_s=600):
        if not 1 <= exec_timeout_s <= 600:
            raise ExecutorError('INVALID_EXEC_TIMEOUT')
        self.settings = validate_executor_settings(settings) if settings is not None else load_executor_settings()
        machine = machine or self.settings.get('laptop_machine')
        if not isinstance(machine, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', machine):
            raise ExecutorError('LAPTOP_MACHINE_REQUIRED')
        self.repositories = repositories; self.python_path = python_path
        self.machine = machine; self.hc_bin = hc_bin; self.command = command; self.exec_timeout_s = exec_timeout_s
        self.store = StateStore(state_root or Path.home() / '.local/state/executors/runs')
        self.handoff = Path(handoff_root or Path.home() / 'handoff/executors')
        self.home = None; self.python = None
        self.runner_path = Path(__file__).with_name('exec_runner.py')

    def hc(self, *args, input=None, check=True):
        try:
            result = self.command([self.hc_bin, *map(str, args)], input=input, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, timeout=self.exec_timeout_s + 10, check=False)
        except (OSError, subprocess.SubprocessError):
            raise ExecutorError('TRANSPORT_UNAVAILABLE') from None
        if check and result.returncode:
            raise ExecutorError('HC_FAILED')
        return result

    def exec(self, *argv, cwd=None, check=True):
        cwd = cwd or self.home
        args = ['exec', '--on', self.machine, '--timeout', str(self.exec_timeout_s)]
        if cwd:
            args += ['--cwd', cwd]
        return self.hc(*args, '--', *argv, check=check)

    def remote_git(self, cwd, *args, check=True):
        return self.exec('git', *GIT_FLAGS, '-C', cwd, *args, cwd=cwd, check=check)

    def connected(self):
        value = json.loads(self.hc('machine', 'ls', '--json').stdout)
        return any(row.get('name') == self.machine and row.get('state') == 'connected' for row in value['machines'])

    def resolve_home(self):
        if self.home is None:
            home = self.exec('printenv', 'HOME').stdout.decode().strip()
            if not home.startswith('/') or '\n' in home or '~' in home or '..' in PurePosixPath(home).parts:
                raise ExecutorError('INVALID_REMOTE_HOME')
            python = absolute_remote(home, self.python_path)
            version = self.exec(python, '--version', cwd=home).stdout.decode().strip()
            match = re.fullmatch(r'Python (\d+)\.(\d+)\..+', version)
            if not match or tuple(map(int, match.groups())) < (3, 11):
                raise ExecutorError('PYTHON_VERSION', 'Configure a pinned Python 3.11+ interpreter on the laptop')
            self.home = home; self.python = python
        return self.home

    def paths(self, task):
        home = self.resolve_home()
        repo = absolute_remote(home, self.repositories[task.repo].laptop_path)
        worktree = absolute_remote(home, f'.worktrees/{task.repo}/{task.branch}')
        out = absolute_remote(home, f'.local/state/executors/runs/{task.run_id}')
        runner = absolute_remote(home, '.local/bin/exec-runner')
        return repo, worktree, out, runner

    def sync_runner(self, runner):
        source = self.runner_path.read_bytes(); expected = hashlib.sha256(source).hexdigest()
        remote = self.hc('file', 'read', '--on', self.machine, runner, check=False)
        if remote.returncode or hashlib.sha256(remote.stdout).hexdigest() != expected:
            self.hc('file', 'write', '--on', self.machine, runner, input=source)
            if hashlib.sha256(self.hc('file', 'read', '--on', self.machine, runner).stdout).hexdigest() != expected:
                raise ExecutorError('RUNNER_VERSION_MISMATCH')

    def start(self, task):
        task = TaskSpec.from_dict(task.to_dict())
        if task.repo not in self.repositories:
            raise ExecutorError('UNTRUSTED_REF')
        verify_trust(task, Git(self.repositories[task.repo].mini_path, self.command), fresh=True, settings=self.settings)
        state = self.store.create(task)
        if state['state'] != 'queued' or not self.connected():
            return self.store.handle(task.run_id)
        repo, worktree, out, runner = self.paths(task)
        # Persist before any remote mutation, including preparation. A drop must
        # be reconciled, never turned into a second launch.
        try:
            self.store.update(task.run_id, 'starting', expected='queued', worktree=worktree, repo_path=repo, out=out)
        except ExecutorError as error:
            if error.code == 'STATE_CONFLICT':
                return self.store.handle(task.run_id)
            raise
        try:
            self.sync_runner(runner)
            self.remote_git(repo, 'fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main', task.base_sha)
            remote = Git(repo)
            remote.run = lambda *args, input=None, check=True: self.remote_git(repo, *args, check=check)
            verify_trust(task, remote, settings=self.settings)
            self.remote_git(repo, 'worktree', 'add', '-b', task.branch, worktree, task.base_sha)
            self.exec(self.python, '-c', 'import os,pathlib,sys; p=pathlib.Path(sys.argv[1]); p.mkdir(parents=True,exist_ok=True,mode=0o700); os.chmod(p,0o700)', out)
            self.hc('file', 'write', '--on', self.machine, out + '/task.json', input=json.dumps(task.to_dict()).encode())
            self.hc('file', 'write', '--on', self.machine, out + '/config.json', input=json.dumps(self.settings).encode())
            self.exec(self.python, '-c', 'import os,sys; os.chmod(sys.argv[1],0o600)', out + '/config.json')
            labels = {'role': 'executor', 'executor': 'laptop', 'task': task.run_id, 'repo': task.repo,
                      'branch': task.branch, 'worktree': worktree}
            args = ['run', '--bg', '--json', '--on', self.machine, '--cwd', worktree,
                    '--name', 'exec-' + task.run_id[:8], '--outlive-parent', '--no-notify']
            for key, value in labels.items():
                args += ['--label', f'{key}={value}']
            if self.store.read(task.run_id)['cancel_requested']:
                self.store.update(task.run_id, 'cancelled')
                return self.store.handle(task.run_id)
            result = json.loads(self.hc(*args, '--', self.python, runner, '--config', out + '/config.json', '--task', out + '/task.json', '--out', out).stdout)
            terminal = self.address(result['address'])
            self.store.update(task.run_id, 'running', terminal=terminal)
        except ExecutorError as error:
            if error.code in {'UNTRUSTED_REF', 'DIRTY_WORKTREE', 'RUNNER_VERSION_MISMATCH'}:
                self.store.update(task.run_id, 'failed', error_code=error.code)
                raise
            self.store.update(task.run_id, 'outcome_unknown')
        except (ValueError, KeyError):
            self.store.update(task.run_id, 'outcome_unknown')
        return self.store.handle(task.run_id)

    def address(self, address):
        if not isinstance(address, str) or not re.fullmatch(r'(?:' + re.escape(self.machine) + r'/)?t[0-9a-z]+', address):
            raise ExecutorError('INVALID_TERMINAL')
        return address if '/' in address else f'{self.machine}/{address}'

    def remote_result(self, state):
        response = self.hc('file', 'read', '--on', self.machine, state['out'] + '/result.json', check=False)
        if response.returncode:
            return None
        if len(response.stdout) > 64 * 1024:
            raise ExecutorError('INVALID_RESULT')
        result = RunResult.from_dict(json.loads(response.stdout))
        if result.run_id != state['task']['run_id'] or result.base_sha != state['task']['base_sha']:
            raise ExecutorError('RESULT_ID_MISMATCH')
        return result

    def status(self, handle):
        state = self.store.read(handle.run_id)
        if state['state'] in TERMINAL or state['state'] == 'queued':
            return RunState(state['state'])
        try:
            if not self.connected():
                self.store.update(handle.run_id, 'outcome_unknown'); return RunState.OUTCOME_UNKNOWN
            # Reconcile starting as well as running. Never infer completion from
            # the agent's idle/done status word; only the terminal process exit.
            listing = json.loads(self.hc('ls', '--all', '--json', '--label', f'task={handle.run_id}').stdout)
            rows = listing['terminals']
            # The server-side task filter is authoritative. Remote rows omit
            # labels or return null, so do not re-filter using local row labels.
            matches = [row for row in rows
                       if row.get('address', '').startswith(self.machine + '/') or row.get('machine') == self.machine]
            if len(matches) != 1:
                self.store.update(handle.run_id, 'outcome_unknown'); return RunState.OUTCOME_UNKNOWN
            terminal = matches[0]; address = self.address(terminal['address'])
            if terminal['state'] == 'live':
                self.store.update(handle.run_id, 'running', terminal=address); return RunState.RUNNING
            if terminal['state'] != 'finished':
                self.store.update(handle.run_id, 'outcome_unknown'); return RunState.OUTCOME_UNKNOWN
            result = self.remote_result(state)
            final = result.status if result else 'cancelled' if state['cancel_requested'] else 'failed'
            self.store.update(handle.run_id, final, terminal=address,
                              error_code=None if result else 'RESULT_MISSING', exit_code=terminal.get('exit_code'))
            return RunState(final)
        except (ExecutorError, ValueError, KeyError):
            self.store.update(handle.run_id, 'outcome_unknown'); return RunState.OUTCOME_UNKNOWN

    def stream(self, handle):
        previous = None
        while True:
            state = self.status(handle)
            if state == RunState.OUTCOME_UNKNOWN or state.value in TERMINAL or state == RunState.QUEUED:
                yield {'type': 'state', 'run_id': handle.run_id, 'state': state.value}; return
            terminal = self.store.handle(handle.run_id).terminal
            try:
                text = clean_report(self.hc('read', '--lines', '100', terminal).stdout.decode('utf-8', 'replace'))
                if text != previous:
                    yield {'type': 'snapshot', 'run_id': handle.run_id, 'text': text}; previous = text
                self.hc('wait', '--json', '--timeout', '30', terminal)
            except ExecutorError:
                self.store.update(handle.run_id, 'outcome_unknown')
                yield {'type': 'state', 'run_id': handle.run_id, 'state': 'outcome_unknown'}; return
            time.sleep(0.1)  # Avoid a hot loop if a status notification precedes exit.

    def cancel(self, handle):
        state = self.store.read(handle.run_id)
        if state['state'] in TERMINAL:
            return
        if state['state'] == 'queued':
            self.store.update(handle.run_id, 'cancelled', cancel_requested=True); return
        self.store.update(handle.run_id, cancel_requested=True)
        if self.status(handle) == RunState.RUNNING:
            self.hc('kill', self.store.handle(handle.run_id).terminal)
        else:
            self.store.update(handle.run_id, 'outcome_unknown')

    def read_artifact(self, path, limit):
        # hc file read rejects non-text. Keep cat binary-safe, but bound the
        # remote stream before it reaches hc (one extra byte detects overflow).
        response = self.exec('/bin/bash', '-o', 'pipefail', '-c',
                             '/bin/cat "$1" | /usr/bin/head -c "$2"',
                             'executor-artifact', path, str(limit + 1), check=False)
        if len(response.stdout) > limit:
            raise ExecutorError('ARTIFACT_TOO_LARGE')
        if response.returncode:
            raise ExecutorError('HC_FAILED')
        return response.stdout

    def collect(self, handle):
        if self.status(handle).value not in TERMINAL:
            raise ExecutorError('RUN_NOT_FINISHED')
        state = self.store.read(handle.run_id)
        result = self.remote_result(state)
        if result is None:
            raise ExecutorError('RESULT_MISSING')
        if result.status != state['state']:
            raise ExecutorError('RESULT_STATE_MISMATCH')
        report = self.read_artifact(state['out'] + '/report.md', MAX_REPORT)
        patch = self.read_artifact(state['out'] + '/changes.patch', MAX_PATCH)
        if len(report) > MAX_REPORT or len(patch) > MAX_PATCH or len(patch) != result.patch_bytes:
            raise ExecutorError('ARTIFACT_TOO_LARGE')
        if hashlib.sha256(patch).hexdigest() != result.patch_sha256:
            raise ExecutorError('PATCH_HASH_MISMATCH')
        for directory in (self.store.root / handle.run_id, self.handoff / handle.run_id):
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
            private_write(directory / 'report.md', clean_report(report.decode('utf-8', 'replace')).encode())
            private_write(directory / 'changes.patch', patch)
            atomic_json(directory / 'result.json', result.to_dict())
        self.store.update(handle.run_id, collected=True)
        return result

    def cleanup(self, handle, *, dismiss_failed=False):
        state = self.store.read(handle.run_id)
        if state['state'] not in TERMINAL:
            raise ExecutorError('RUN_NOT_FINISHED')
        if state['state'] != 'succeeded' and not dismiss_failed:
            raise ExecutorError('KEEP_FAILED_WORKTREE')
        if state['state'] == 'succeeded' and not state['collected']:
            raise ExecutorError('COLLECT_FIRST')
        if state.get('cleaned'):
            return
        if state['terminal']:
            if self.hc('rm', state['terminal'], check=False).returncode not in (0, 3):
                raise ExecutorError('HC_FAILED')
        if state['worktree']:
            self.remote_git(state['repo_path'], 'worktree', 'remove', '--force', state['worktree'])
        self.store.update(handle.run_id, cleaned=True)


class ExecutorRouter:
    def __init__(self, repositories, laptop, cloud=None, command=subprocess.run, settings=None, *, environ=None):
        self.settings = validate_executor_settings(settings) if settings is not None else load_executor_settings()
        self.repositories = repositories; self.laptop = laptop; self.cloud = cloud or CloudTransport(); self.command = command
        self.environ = os.environ if environ is None else environ

    def start(self, task):
        task = TaskSpec.from_dict(task.to_dict())
        # Valid env TRACEPARENT takes precedence over caller-supplied traceparent and correlation_id.
        parent = self.environ.get('TRACEPARENT')
        if valid_traceparent(parent):
            task = dataclasses.replace(task, traceparent=parent, correlation_id=parent.split('-')[1])
        try:
            if task.repo not in self.repositories:
                raise ExecutorError('UNTRUSTED_REF')
            verify_trust(task, Git(self.repositories[task.repo].mini_path, self.command), fresh=True, settings=self.settings)
        except ExecutorError as error:
            if error.code not in {'UNTRUSTED_REF', 'DIRTY_WORKTREE'}:
                raise
            return self.cloud.start(task)  # Untrusted work never falls back to the laptop.
        return self.laptop.start(task)
