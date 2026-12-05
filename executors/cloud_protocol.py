"""POC wire validation and viewer projection; no AWS imports or I/O on import."""
from __future__ import annotations

import base64
import dataclasses
import hashlib
import json
from pathlib import Path
import re

from .exec_runner import ExecutorError, MAX_PATCH, MAX_REPORT, RunResult, TaskSpec, atomic_json, private_write

BOTO3_PIN = '1.44.18'
MODEL = 'claude-sonnet-5-5'
MAX_SECONDS = 3300
MAX_FRAME = 9 * 1024 * 1024
MAX_STREAM = 99 * 1024 * 1024
EVENTS = frozenset({'init', 'tool_use', 'progress', 'result', 'error'})
TOOLS = frozenset({'Read', 'Edit', 'Write', 'Glob', 'Grep'})
COUNTS = ('step', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'elapsed_s', 'seq')
FAILURE = {'event_type': 'error', 'code': 'INVOKE_FAILED'}


def public_repo_url(repo, blocked_owners=()):
    if not isinstance(repo, str) or not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', repo):
        raise ExecutorError('INVALID_PUBLIC_REPO')
    if repo.split('/')[0].casefold() in {owner.casefold() for owner in blocked_owners} or any(part in {'.', '..'} for part in repo.split('/')):
        raise ExecutorError('POC_PUBLIC_REPO_ONLY')
    return f'https://github.com/{repo}.git'


@dataclasses.dataclass(frozen=True)
class CloudConfig:
    sso_profile: str
    public_repo: str
    account_id: str
    expected_sso_user: str
    expected_sso_role: str
    region: str
    blocked_repo_owners: tuple = ()
    runtime_arn: str | None = None

    def __post_init__(self):
        if not isinstance(self.account_id, str) or not re.fullmatch(r'[0-9]{12}', self.account_id):
            raise ExecutorError('INVALID_ACCOUNT_ID')
        if not isinstance(self.region, str) or not re.fullmatch(r'[a-z]{2}(?:-[a-z]+)+-[0-9]+', self.region):
            raise ExecutorError('INVALID_REGION')
        for value in (self.expected_sso_user, self.expected_sso_role):
            if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_.@+=,-]{1,128}', value):
                raise ExecutorError('INVALID_SSO_IDENTITY')
        if not isinstance(self.sso_profile, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', self.sso_profile):
            raise ExecutorError('INVALID_SSO_PROFILE')
        if not isinstance(self.blocked_repo_owners, (list, tuple)) or any(
            not isinstance(owner, str) or not re.fullmatch(r'[A-Za-z0-9_.-]+', owner) for owner in self.blocked_repo_owners):
            raise ExecutorError('INVALID_REPO_POLICY')
        object.__setattr__(self, 'blocked_repo_owners', tuple(self.blocked_repo_owners))
        public_repo_url(self.public_repo, self.blocked_repo_owners)
        if self.runtime_arn is not None: self.require_runtime()

    def require_runtime(self):
        prefix = f'arn:aws:bedrock-agentcore:{self.region}:{self.account_id}:runtime/'
        if not isinstance(self.runtime_arn, str) or not re.fullmatch(re.escape(prefix) + r'[A-Za-z0-9_-]+', self.runtime_arn):
            raise ExecutorError('INVALID_RUNTIME_ARN')

    def execution_role_valid(self, arn):
        return isinstance(arn, str) and re.fullmatch(re.escape(f'arn:aws:iam::{self.account_id}:role/') + r'[A-Za-z0-9_+=,.@/-]+', arn) is not None

    @classmethod
    def from_dict(cls, value):
        try:
            return cls(**value)
        except (TypeError, AttributeError):
            raise ExecutorError('INVALID_CLOUD_CONFIG') from None

    def to_dict(self):
        return {**dataclasses.asdict(self), 'blocked_repo_owners': list(self.blocked_repo_owners)}


def cloud_task(value):
    task = TaskSpec.from_dict(value)
    if task.no_worktree:
        raise ExecutorError('CLOUD_WORKTREE_REQUIRED')
    if task.timeout_s > MAX_SECONDS:
        raise ExecutorError('CLOUD_TIMEOUT_CAP')
    if task.model != MODEL:
        raise ExecutorError('CLOUD_MODEL_REQUIRED')
    public_repo_url(task.repo)
    return task


def cloud_wire_task(task):
    """Project the control-plane task onto the deployed v4 worker contract."""
    if getattr(task, 'no_worktree', False):
        raise ExecutorError('CLOUD_WORKTREE_REQUIRED')
    task = cloud_task(task.to_dict())
    fields = {'run_id', 'repo', 'base_sha', 'branch', 'harness', 'model', 'brief',
              'creds', 'timeout_s', 'traceparent', 'correlation_id'}
    return {key: value for key, value in task.to_dict().items() if key in fields}


def viewer_event(value):
    if not isinstance(value, dict) or not isinstance(value.get('event_type'), str) or value['event_type'] not in EVENTS:
        return None
    kind = value['event_type']
    if kind == 'error':
        return dict(FAILURE)
    safe = {'event_type': kind}
    if kind == 'tool_use':
        tool = value.get('tool_name')
        safe['tool_name'] = tool if isinstance(tool, str) and tool in TOOLS else 'unknown'
    for key in COUNTS:
        number = value.get(key)
        # Do not call arbitrary __int__ or echo arbitrary strings or huge ints.
        if type(number) is int and 0 <= number <= 2**63 - 1:
            safe[key] = number
        elif type(number) is float and 0 <= number <= 2**63 - 1:
            safe[key] = int(number)
    return safe


def save_artifacts(out, task, event):
    result = RunResult.from_dict(event['result'])
    if result.run_id != task.run_id or result.base_sha != task.base_sha:
        raise ExecutorError('RESULT_ID_MISMATCH')
    def decode(key, limit):
        value = event[key]
        if not isinstance(value, str) or len(value) > 4 * ((limit + 2) // 3):
            raise ExecutorError('ARTIFACT_TOO_LARGE')
        data = base64.b64decode(value, validate=True)
        if len(data) > limit:
            raise ExecutorError('ARTIFACT_TOO_LARGE')
        return data
    report = decode('report_b64', MAX_REPORT); patch = decode('patch_b64', MAX_PATCH)
    if len(patch) != result.patch_bytes or hashlib.sha256(patch).hexdigest() != result.patch_sha256:
        raise ExecutorError('PATCH_HASH_MISMATCH')
    private_write(out / 'report.md', report); private_write(out / 'changes.patch', patch)
    atomic_json(out / 'result.json', result.to_dict())  # Completion marker is last.
    return result


def summary_reader(report, result):
    """No-tools, fixed-schema reader. Worker prose is deliberately not interpreted.

    Tests claimed by a worker remain unverified. File changes are reviewed in the
    quarantine, not inferred from untrusted prose. No raw text crosses this gate.
    """
    if len(report) > MAX_REPORT:
        raise ExecutorError('ARTIFACT_TOO_LARGE')
    return {'status': result.status, 'files_changed': [], 'tests_run': 'not_verified',
            'blockers': [] if result.status == 'succeeded' else ['WORKER_NOT_SUCCEEDED'],
            'patch_sha256': result.patch_sha256}
