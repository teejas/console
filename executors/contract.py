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

from .exec_runner import ExecutorError, RunResult, TaskSpec, TERMINAL, atomic_json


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
    'queued': {'starting', 'cancelled'},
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

    def __post_init__(self):
        try:
            if str(uuid.UUID(self.run_id)) != self.run_id:
                raise ValueError()
        except (ValueError, TypeError, AttributeError):
            raise ExecutorError('INVALID_RUN_ID') from None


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

    def create(self, task):
        with self.locked(task.run_id):
            state_path = self.root / task.run_id / 'state.json'
            if state_path.exists():
                value = self.read(task.run_id)
                if value['task'] != task.to_dict():
                    raise ExecutorError('RUN_ID_REUSED')
                return value
            value = {'state': 'queued', 'task': task.to_dict(), 'terminal': None, 'worktree': None,
                     'cancel_requested': False, 'collected': False}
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

    def handle(self, run_id):
        value = self.read(run_id)
        return RunHandle(run_id, terminal=value['terminal'], worktree=value['worktree'])


class ExecutorTransport(ABC):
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
    def cleanup(self, handle: RunHandle): ...


def __getattr__(name):
    # Preserve existing imports without a circular dependency or eager SDK load.
    if name == 'CloudTransport':
        from .cloud_transport import CloudTransport
        return CloudTransport
    raise AttributeError(name)
