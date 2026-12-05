"""Direct Mini transport; local hc is a viewer, never an AWS credential hop."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import subprocess
import time

from .cloud_protocol import (BOTO3_PIN, CloudConfig, FAILURE, cloud_task, cloud_wire_task, public_repo_url,
                            summary_reader, viewer_event)
from .contract import ExecutorTransport, RunHandle, RunState, StateStore, executor_event
from .exec_runner import (ExecutorError, GIT_FLAGS, Git, MAX_PATCH, MAX_REPORT, RunResult,
                          TERMINAL, atomic_json, private_write)
from .quarantine import QuarantineApply


class CloudTransport(ExecutorTransport):
    def __init__(self, config=None, *, state_root=None, repo_root=None, handoff_root=None,
                 command=subprocess.run, stop=None, quarantine_factory=QuarantineApply):
        self.config = CloudConfig.from_dict(config) if isinstance(config, dict) else config
        self.store = StateStore(state_root or Path.home() / '.local/state/executors/runs')
        self.repos = Path(repo_root or Path.home() / '.local/state/executors/repos').resolve()
        self.handoff = Path(handoff_root or Path.home() / 'handoff/executors')
        self.command = command; self.stop_fallback = stop; self.quarantine_factory = quarantine_factory
        self.script = Path(__file__).with_name('cloud_invoke.py').resolve()

    def require_config(self):
        if not isinstance(self.config, CloudConfig): raise ExecutorError('CLOUD_NOT_CONFIGURED')
        self.config.require_runtime()

    def handle(self, run_id):
        stored = self.store.read(run_id)
        return RunHandle(run_id, transport='cloud', target='cloud', terminal=stored['terminal'], worktree=stored['worktree'])

    def hc(self, *args, timeout=45, check=True):
        try:
            response = self.command(['hc', *map(str, args)], stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, timeout=timeout, check=False)
        except (OSError, subprocess.SubprocessError):
            raise ExecutorError('CLOUD_TRANSPORT_UNAVAILABLE') from None
        if check and response.returncode: raise ExecutorError('CLOUD_HC_FAILED')
        return response

    def uv_argv(self, out):
        return ['uv', 'run', '--no-project', '--no-config', '--with', 'boto3==' + BOTO3_PIN,
                '--with-requirements', str(self.script.with_name('requirements.txt')),
                str(self.script), '--config', str(out / 'cloud.json'), '--out', str(out)]

    def start(self, task):
        if getattr(task, 'no_worktree', False):
            raise ExecutorError('CLOUD_WORKTREE_REQUIRED')
        self.require_config(); cloud_wire_task(task); task = cloud_task(task.to_dict())
        if task.repo != self.config.public_repo: raise ExecutorError('POC_PUBLIC_REPO_ONLY')
        assert task.repo is not None and task.base_sha is not None  # cloud_task requires repository fields.
        state = self.store.create(task, transport='cloud', target='cloud')
        if state['state'] != 'queued': return self.handle(task.run_id)
        out = (self.store.root / task.run_id).resolve()
        repo = self.repos / task.repo
        in_git_tree = any((parent / '.git').exists() or (parent / '.git').is_symlink() for parent in (out, *out.parents))
        if in_git_tree or out.is_relative_to(self.repos) or self.script.is_relative_to(self.repos):
            raise ExecutorError('CLOUD_UNSAFE_CWD')
        labels = {'role': 'executor', 'task': task.run_id, **task.labels,
                  'exec.run_id': task.run_id, 'exec.transport': 'cloud', 'exec.target': 'cloud',
                  'executor': 'cloud', 'repo': task.repo, 'branch': task.branch}
        try:
            self.store.update(task.run_id, 'starting', expected='queued', repo_path=str(repo),
                              out=str(out), labels=labels)
        except ExecutorError as error:
            if error.code == 'STATE_CONFLICT': return self.handle(task.run_id)
            raise
        try:
            atomic_json(out / 'task.json', task.to_dict()); atomic_json(out / 'cloud.json', self.config.to_dict())
            repo.parent.mkdir(parents=True, exist_ok=True)
            if not repo.exists():
                response = self.command(['git', *GIT_FLAGS, 'clone', '--no-checkout', '--',
                    public_repo_url(task.repo), str(repo)], stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE, timeout=600, check=False)
                if response.returncode: raise ExecutorError('CLOUD_CLONE_FAILED')
            git = Git(repo, self.command)
            if git.run('remote', 'get-url', 'origin').stdout.decode().strip() != public_repo_url(task.repo):
                raise ExecutorError('POC_PUBLIC_REPO_ONLY')
            git.run('fetch', 'origin', task.base_sha); git.run('cat-file', '-e', task.base_sha + '^{commit}')
            if self.store.read(task.run_id)['cancel_requested']:
                self.store.update(task.run_id, 'cancelled'); return self.handle(task.run_id)
            # Keep the default parent and exit notification; the viewer emits only
            # the allowlisted JSON projection from cloud_invoke.
            args = ['run', '--bg', '--json', '--cwd', str(out),
                    '--name', 'exec-' + task.run_id[:8], '--outlive-parent']
            for key, value in labels.items():
                args += ['--label', f'{key}={value}']
            launched = json.loads(self.hc(*args, '--', *self.uv_argv(out), '--task', str(out / 'task.json')).stdout)
            address = self.address(launched['address'])
            self.store.update(task.run_id, 'running', terminal=address)
        except (ExecutorError, OSError, ValueError, KeyError, subprocess.SubprocessError):
            self.store.update(task.run_id, 'outcome_unknown')
        return self.handle(task.run_id)

    @staticmethod
    def address(value):
        if not isinstance(value, str) or not re.fullmatch(r't[0-9a-z]+', value):
            raise ExecutorError('INVALID_TERMINAL')
        return value

    def result(self, state):
        path = Path(state['out']) / 'result.json'
        if not path.exists(): return None
        data = path.read_bytes()
        if len(data) > 65536: raise ExecutorError('INVALID_RESULT')
        result = RunResult.from_dict(json.loads(data))
        if result.run_id != state['task']['run_id'] or result.base_sha != state['task']['base_sha']:
            raise ExecutorError('RESULT_ID_MISMATCH')
        return result

    def status(self, handle):
        self.require_config(); state = self.store.read(handle.run_id)
        if state['state'] in TERMINAL or state['state'] == 'queued': return RunState(state['state'])
        try:
            # Legacy cloud state predates exec.run_id; caller task labels can now
            # contain human-readable metadata, just as in HcTransport.
            key = 'exec.run_id' if state.get('labels', {}).get('exec.run_id') == handle.run_id else 'task'
            rows = json.loads(self.hc('ls', '--all', '--json', '--label', f'{key}={handle.run_id}').stdout)['terminals']
            rows = [row for row in rows if '/' not in row.get('address', '') and row.get('address')]
            if len(rows) != 1: raise ExecutorError('AMBIGUOUS_TERMINAL')
            row = rows[0]; address = self.address(row['address'])
            if row['state'] == 'live':
                self.store.update(handle.run_id, 'running', terminal=address); return RunState.RUNNING
            if row['state'] != 'finished': raise ExecutorError('TERMINAL_NOT_FINISHED')
            result = self.result(state)
            control = Path(state['out']) / 'invoke-status.json'
            control_status = json.loads(control.read_text()).get('status') if control.exists() and control.stat().st_size < 1024 else None
            final = ('cancelled' if state['cancel_requested'] else
                     control_status if control_status in {'cancelled', 'timed_out'} else
                     result.status if result and (result.status != 'succeeded' or row.get('exit_code') == 0) else 'failed')
            self.store.update(handle.run_id, final, terminal=address,
                              error_code=None if result else 'RESULT_MISSING')
            return RunState(final)
        except (ExecutorError, OSError, ValueError, KeyError, TypeError):
            self.store.update(handle.run_id, 'outcome_unknown'); return RunState.OUTCOME_UNKNOWN

    def stream(self, handle):
        for event in self._stream_events(handle):
            yield executor_event(handle.run_id, 'cloud', event)

    def _stream_events(self, handle):
        self.require_config(); last_sequence = 0; error_seen = False; last_type = None
        while True:
            state = self.status(handle)
            if state != RunState.RUNNING:
                if (state == RunState.SUCCEEDED and last_type == 'result') or (error_seen and state.value in TERMINAL): return
                # State is an enum; no terminal stderr or worker text is returned.
                yield (dict(FAILURE) if state in {RunState.FAILED, RunState.TIMED_OUT, RunState.RATE_LIMITED, RunState.OUTCOME_UNKNOWN}
                       else {'event_type': 'result' if state.value in TERMINAL else 'progress'}); return
            try:
                response = self.hc('read', '--lines', '100', self.handle(handle.run_id).terminal)
                for line in response.stdout.splitlines():
                    try: event = viewer_event(json.loads(line))
                    except (ValueError, TypeError): continue
                    if not event: continue
                    sequence = event.get('seq')
                    if type(sequence) is int and sequence > last_sequence:
                        last_sequence = sequence; last_type = event['event_type']; yield event
                    elif event['event_type'] == 'error' and not error_seen:
                        error_seen = True; yield event
                self.hc('wait', '--json', '--timeout', '30', self.handle(handle.run_id).terminal)
            except ExecutorError:
                yield dict(FAILURE); return
            time.sleep(.1)

    def cancel(self, handle):
        self.require_config(); state = self.store.read(handle.run_id)
        if state['state'] in TERMINAL: return
        self.store.update(handle.run_id, cancel_requested=True)
        if state['state'] == 'queued':
            self.store.update(handle.run_id, 'cancelled'); return
        try:
            if not state['terminal']:
                self.status(handle); state = self.store.read(handle.run_id)
            if state['terminal']: self.hc('kill', self.address(state['terminal']))
        finally:
            # Always stop directly too: a vanished/killed viewer cannot prove that
            # the AgentCore session was stopped by its signal/finally handler.
            if self.stop_fallback:
                self.stop_fallback(self.config, handle.run_id)
            else:
                out = Path(state['out'])
                response = self.command([*self.uv_argv(out), '--stop', handle.run_id], cwd=out,
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60, check=False)
                if response.returncode: raise ExecutorError('CLOUD_STOP_FAILED')
            self.store.update(handle.run_id, 'cancelled')

    def collect(self, handle):
        self.require_config()
        if self.status(handle).value not in TERMINAL: raise ExecutorError('RUN_NOT_FINISHED')
        state = self.store.read(handle.run_id)
        if state.get('collected'): return self.result(state)
        result = self.result(state)
        if result is None or result.status != state['state']: raise ExecutorError('INVALID_RESULT')
        out = Path(state['out'])
        def bounded(name, limit):
            with (out / name).open('rb') as stream: data = stream.read(limit + 1)
            if len(data) > limit: raise ExecutorError('ARTIFACT_TOO_LARGE')
            return data
        patch = bounded('changes.patch', MAX_PATCH); report = bounded('report.md', MAX_REPORT)
        if len(patch) != result.patch_bytes or hashlib.sha256(patch).hexdigest() != result.patch_sha256:
            raise ExecutorError('PATCH_HASH_MISMATCH')
        summary = summary_reader(report, result)
        review = self.quarantine_factory(state['repo_path']).apply(result, patch) if result.status == 'succeeded' else None
        if review:
            summary.update(files_changed=list(review.changed_paths), diff_stat=review.diff_stat)
        atomic_json(out / 'summary.json', summary)
        target = self.handoff / handle.run_id; target.mkdir(parents=True, exist_ok=True, mode=0o700)
        private_write(target / 'report.md', (json.dumps(summary) + '\n').encode())
        private_write(target / 'changes.patch', patch); atomic_json(target / 'result.json', result.to_dict())
        self.store.update(handle.run_id, collected=True, **({'worktree': str(review.worktree), 'quarantine_head': review.head_sha} if review else {}))
        return result

    def cleanup(self, handle, *, dismiss_failed=False):
        self.require_config(); state = self.store.read(handle.run_id)
        if state['state'] not in TERMINAL: raise ExecutorError('RUN_NOT_FINISHED')
        if ((state['state'] != 'succeeded' and not dismiss_failed)
                or (state['state'] == 'succeeded' and not state.get('collected'))):
            raise ExecutorError('KEEP_FAILED_WORKTREE')
        if state.get('cleaned'): return
        if state['terminal']: self.hc('rm', self.address(state['terminal']))
        # Keep the quarantine for the operator walkthrough; only remove it explicitly
        # via QuarantineApply.cleanup after review.
        self.store.update(handle.run_id, cleaned=True)
