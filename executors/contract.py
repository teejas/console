"""Executor API and crash-safe, final-state-only transitions."""
from __future__ import annotations

from abc import ABC, abstractmethod
import dataclasses
from enum import StrEnum
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import uuid

from .exec_runner import ExecutorError, RunResult, TaskSpec, TERMINAL, atomic_json, iso_now


class RunState(StrEnum):
    QUEUED = 'queued'
    STARTING = 'starting'
    RUNNING = 'running'
    BLOCKED = 'blocked'
    OUTCOME_UNKNOWN = 'outcome_unknown'
    SUCCEEDED = 'succeeded'
    FAILED = 'failed'
    TIMED_OUT = 'timed_out'
    RATE_LIMITED = 'rate_limited'
    CANCELLED = 'cancelled'


TRANSITIONS = {
    'queued': {'starting', 'cancelled', 'failed'},
    'starting': {'running', 'blocked', 'outcome_unknown', *TERMINAL},
    'running': {'blocked', 'outcome_unknown', *TERMINAL},
    'blocked': {'running', 'outcome_unknown', *TERMINAL},
    'outcome_unknown': {'running', 'blocked', *TERMINAL},
}


@dataclasses.dataclass(frozen=True)
class RunHandle:
    run_id: str
    transport: str = 'laptop'
    terminal: str | None = None
    worktree: str | None = None
    target: str | None = None

    def __post_init__(self):
        try:
            if str(uuid.UUID(self.run_id)) != self.run_id:
                raise ValueError()
        except (ValueError, TypeError, AttributeError):
            raise ExecutorError('INVALID_RUN_ID') from None


def infer_run_routing(state, settings=None, *, state_root=None):
    """Recover v4 routing without treating a legacy remote run as local."""
    transport, target = state.get('transport'), state.get('target')
    if transport is not None and target is not None:
        return transport, target
    if transport is None:
        cloud_config = None
        if state_root is not None and state.get('out'):
            out = Path(state['out']).resolve()
            if out.is_relative_to(Path(state_root).resolve()):
                cloud_config = out / 'cloud.json'
        if cloud_config is not None and cloud_config.is_file():
            transport = 'cloud'
        elif state.get('state') == 'queued' and not state.get('out'):
            # v4 laptop starts can stop here before assigning a name or terminal.
            transport = 'hc'
        else:
            transport = 'cloud' if state.get('name') is None and state.get('harness_bin') is None else 'hc'
    if target is None:
        if transport == 'cloud':
            target = 'cloud'
        else:
            terminal = state.get('terminal') or ''
            target = terminal.split('/', 1)[0] if '/' in terminal else (settings or {}).get('laptop_machine')
            if not target:
                raise ExecutorError('LEGACY_TARGET_UNKNOWN')
    return transport, target


class StateStore:
    def __init__(self, root):
        self.root = Path(root)

    def read(self, run_id):
        RunHandle(run_id)
        return json.loads((self.root / run_id / 'state.json').read_text())

    @contextmanager
    def locked(self, run_id):
        RunHandle(run_id)
        directory = self.root / run_id
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        with (directory / '.lock').open('a') as lock:
            os.chmod(directory / '.lock', 0o600)
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)

    def create(self, task, *, transport=None, target=None):
        with self.locked(task.run_id):
            state_path = self.root / task.run_id / 'state.json'
            if state_path.exists():
                value = self.read(task.run_id)
                if value['task'] != task.to_dict():
                    raise ExecutorError('RUN_ID_REUSED')
                return value
            value = {'state': 'queued', 'task': task.to_dict(), 'terminal': None, 'worktree': None,
                     'cancel_requested': False, 'collected': False, 'created_at': iso_now()}
            if transport is not None:
                value['transport'] = transport
            if target is not None:
                value['target'] = target
            atomic_json(state_path, value)
            return value

    def update(self, run_id, state=None, *, expected=None, **metadata):
        with self.locked(run_id):
            value = self.read(run_id)
            if expected is not None and value['state'] != expected:
                raise ExecutorError('STATE_CONFLICT')
            if state is not None:
                state = str(state)
                if state != value['state'] and state not in TRANSITIONS.get(value['state'], set()):
                    raise ExecutorError('INVALID_TRANSITION')
                value['state'] = state
            value.update(metadata)
            atomic_json(self.root / run_id / 'state.json', value)
            return value

    def handle(self, run_id, *, settings=None):
        value = self.read(run_id)
        transport, target = infer_run_routing(value, settings, state_root=self.root)
        return RunHandle(run_id, transport=transport, target=target,
                         terminal=value['terminal'], worktree=value['worktree'])

    def list_runs(self):
        runs = []
        if not self.root.exists():
            return runs
        for directory in sorted(self.root.iterdir()):
            try:
                RunHandle(directory.name)
                state_path = directory / 'state.json'
                if directory.is_symlink() or not directory.is_dir() or state_path.is_symlink():
                    continue
                value = self.read(directory.name)
                if (isinstance(value, dict) and isinstance(value.get('task'), dict)
                        and value['task'].get('run_id') == directory.name):
                    RunState(value['state'])
                    runs.append(value)
            except (ExecutorError, OSError, ValueError, KeyError, TypeError):
                continue
        return runs

    def resolve_run_id(self, ref):
        if not isinstance(ref, str) or len(ref) < 8:
            raise ExecutorError('RUN_NOT_FOUND')
        matches = [run['task']['run_id'] for run in self.list_runs() if run['task']['run_id'].startswith(ref)]
        if not matches:
            raise ExecutorError('RUN_NOT_FOUND')
        if len(matches) != 1:
            raise ExecutorError('RUN_ID_AMBIGUOUS')
        return matches[0]


class ExecutorTransport(ABC):
    capabilities: frozenset[str] = frozenset()

    @abstractmethod
    def start(self, task: TaskSpec) -> RunHandle: ...
    @abstractmethod
    def stream(self, handle: RunHandle): ...
    @abstractmethod
    def status(self, handle: RunHandle) -> RunState: ...
    @abstractmethod
    def cancel(self, handle: RunHandle): ...
    @abstractmethod
    def collect(self, handle: RunHandle) -> RunResult: ...
    @abstractmethod
    def cleanup(self, handle: RunHandle, *, dismiss_failed: bool = False): ...


class InteractiveTransport(ExecutorTransport):
    capabilities = frozenset({'interactive', 'send', 'attach', 'labels'})

    @abstractmethod
    def send(self, handle: RunHandle, text: str) -> None: ...
    @abstractmethod
    def blocked_prompt(self, handle: RunHandle) -> dict | None: ...
    @abstractmethod
    def mark_reported(self, handle: RunHandle, message: str | None = None) -> None: ...
    @abstractmethod
    def attach_target(self, handle: RunHandle) -> dict | None: ...
    @abstractmethod
    def prime(self, handle: RunHandle, *, timeout_s: float = 30.0) -> RunState: ...



def executor_event(run_id, transport, event):
    if not isinstance(event, dict):
        raise ExecutorError('INVALID_EVENT')
    kind = event.get('type') or event.get('event_type')
    if kind not in {'state', 'blocked', 'snapshot', 'init', 'tool_use', 'progress', 'result', 'error'}:
        raise ExecutorError('INVALID_EVENT')
    return {**event, 'schema': 'executor-event-v1', 'type': kind, 'run_id': run_id,
            'transport': transport, 'ts': iso_now()}


def __getattr__(name):
    # Preserve existing imports without a circular dependency or eager SDK load.
    if name == 'CloudTransport':
        from .cloud_transport import CloudTransport
        return CloudTransport
    raise AttributeError(name)
