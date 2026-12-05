"""Python 3.11+ runner; deploy with the schemas and pinned requirements."""
from __future__ import annotations

import argparse
import dataclasses
import datetime
import hashlib
import json
import math
import os
from pathlib import Path, PurePosixPath
import queue
import re
import signal
import select
import stat
import subprocess
import sys
import threading
import time
from collections.abc import Mapping
from types import MappingProxyType
from urllib.parse import urlparse
import uuid

from jsonschema import Draft202012Validator, FormatChecker, ValidationError

if sys.version_info < (3, 11):
    raise SystemExit('Python 3.11+ is required')

MAX_BRIEF = 1024 * 1024
MAX_REPORT = 512 * 1024
MAX_PATCH = 5 * 1024 * 1024
MAX_EVENTS = 20 * 1024 * 1024
CLOUD_MODEL = 'us.anthropic.claude-sonnet-5-5'
CLAUDE_MODEL_RE = re.compile(r'claude-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]+')
CODEX_MODEL_RE = re.compile(r'(?!.*-latest$)(?:gpt-[0-9]+(?:\.[0-9]+)*(?:-[a-z0-9]+)*|o[0-9]+(?:-[a-z0-9]+)*-[0-9]{4}-[0-9]{2}-[0-9]{2})')
OPENCODE_MODEL_RE = re.compile(r'[a-z0-9][a-z0-9_-]*/(?!.*-latest$)(?!(?:opus|sonnet|haiku|default|auto|best|opusplan|o3)$)[a-z0-9][a-z0-9._-]*[a-z0-9]')
AGENT_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,63}')
MODEL_PATTERNS = {'claude': CLAUDE_MODEL_RE, 'codex': CODEX_MODEL_RE, 'opencode': OPENCODE_MODEL_RE}
TERMINAL = frozenset({'succeeded', 'failed', 'timed_out', 'rate_limited', 'cancelled'})
GIT_FLAGS = ['--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=', '-c', 'diff.external=', '-c', 'core.attributesFile=/dev/null']


class ExecutorError(Exception):
    def __init__(self, code: str, message: str = ''):
        super().__init__(message or code)
        self.code = code


FORMAT_CHECKER = FormatChecker(formats=['uuid', 'date-time'])
TASK_VALIDATOR = Draft202012Validator(
    json.loads(Path(__file__).with_name('task.schema.json').read_text()), format_checker=FORMAT_CHECKER)
RESULT_VALIDATOR = Draft202012Validator(
    json.loads(Path(__file__).with_name('result.schema.json').read_text()), format_checker=FORMAT_CHECKER)
TASK_ERROR_CODES = {
    'run_id': 'INVALID_RUN_ID', 'base_sha': 'INVALID_BASE_SHA', 'repo': 'INVALID_REPO',
    'branch': 'INVALID_BRANCH', 'harness': 'HARNESS_NOT_SUPPORTED', 'creds': 'CREDS_NOT_ALLOWED',
    'model': 'INVALID_MODEL', 'brief': 'BRIEF_TOO_LARGE', 'timeout_s': 'INVALID_TIMEOUT',
    'traceparent': 'INVALID_TRACEPARENT', 'correlation_id': 'INVALID_CORRELATION_ID', 'cwd': 'CWD_NOT_ALLOWED',
}


def validate_contract(value, validator, code, field_codes):
    try:
        validator.validate(value)
    except ValidationError as error:
        if validator is TASK_VALIDATOR and isinstance(value, dict) and value.get('no_worktree') is True:
            labels = value.get('labels')
            if not isinstance(labels, dict) or labels.get('role') != 'planning':
                raise ExecutorError('NO_WORKTREE_PLANNING_ONLY') from None
        field = next(iter(error.path), None)
        raise ExecutorError(field_codes.get(field, code)) from None


def executor_config_path(path=None, *, environ=None):
    env = os.environ if environ is None else environ
    explicit = path or env.get('EXECUTOR_CONFIG_FILE')
    if explicit:
        return Path(explicit)
    home = Path(env.get('HOME') or Path.home())
    user_config = home / '.config/console-exec/config.json'
    if user_config.exists() or user_config.is_symlink():
        return user_config
    return Path(__file__).with_name('config.local.json')


def read_private_json(path, *, prefix='EXECUTOR_CONFIG', missing_message=None):
    try:
        fd = os.open(Path(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'r', encoding='utf-8') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise ExecutorError(prefix + '_INSECURE')
            raw = stream.read(1024 * 1024 + 1)
            if len(raw.encode('utf-8')) > 1024 * 1024:
                raise ExecutorError(prefix + '_INVALID')
            return json.loads(raw)
    except FileNotFoundError:
        raise ExecutorError(prefix + '_REQUIRED', missing_message or '') from None
    except (OSError, ValueError):
        raise ExecutorError(prefix + '_INVALID') from None


def load_executor_settings(path=None, *, environ=None):
    source = executor_config_path(path, environ=environ)
    value = read_private_json(source, missing_message='Set EXECUTOR_CONFIG_FILE or --config to a private configured JSON file')
    return validate_executor_settings(value)


def validate_harness_bins(value):
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ExecutorError('EXECUTOR_CONFIG_INVALID')
    validated = {}
    for key, binary in value.items():
        if key not in MODEL_PATTERNS or not isinstance(binary, str) or not binary.startswith('/') or binary.endswith('/'):
            raise ExecutorError('EXECUTOR_CONFIG_INVALID')
        if any(ch in binary for ch in '\0\n\r~') or '..' in PurePosixPath(binary).parts:
            raise ExecutorError('EXECUTOR_CONFIG_INVALID')
        validated[key] = str(PurePosixPath(binary))
    return validated


def validate_executor_settings(value):
    if not isinstance(value, dict) or not isinstance(value.get('trusted_repositories'), dict):
        raise ExecutorError('EXECUTOR_CONFIG_INVALID')
    for key, origin in value['trusted_repositories'].items():
        if not isinstance(key, str) or not isinstance(origin, str) or not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', origin):
            raise ExecutorError('EXECUTOR_CONFIG_INVALID')
    hosts = value.get('git_hosts', ['github.com'])
    if not isinstance(hosts, list) or not all(isinstance(host, str) and re.fullmatch(r'[A-Za-z0-9.-]+', host) for host in hosts):
        raise ExecutorError('EXECUTOR_CONFIG_INVALID')
    result = {**value, 'git_hosts': hosts}
    if 'harness_bins' in value:
        result['harness_bins'] = validate_harness_bins(value['harness_bins'])
    if 'harness_defaults' in value:
        defaults = value['harness_defaults']
        if not isinstance(defaults, dict):
            raise ExecutorError('EXECUTOR_CONFIG_INVALID')
        for harness, options in defaults.items():
            if harness not in MODEL_PATTERNS or not isinstance(options, dict) or set(options) - {'model', 'agent'}:
                raise ExecutorError('EXECUTOR_CONFIG_INVALID')
            if 'model' in options and (not isinstance(options['model'], str) or not MODEL_PATTERNS[harness].fullmatch(options['model'])):
                raise ExecutorError('EXECUTOR_CONFIG_INVALID')
            if 'agent' in options and (harness != 'opencode' or not isinstance(options['agent'], str) or not AGENT_RE.fullmatch(options['agent'])):
                raise ExecutorError('EXECUTOR_CONFIG_INVALID')
    if 'allowed_handoff_roots' in value:
        roots = value['allowed_handoff_roots']
        if not isinstance(roots, list) or any(not isinstance(root, str) or not root.startswith('/')
                or any(char in root for char in '\0\n\r~') or '..' in PurePosixPath(root).parts for root in roots):
            raise ExecutorError('EXECUTOR_CONFIG_INVALID')
        result['allowed_handoff_roots'] = [str(PurePosixPath(root)) for root in roots]
    if 'claude_additional_dirs' in value:
        dirs = value['claude_additional_dirs']
        if not isinstance(dirs, list) or any(not isinstance(d, str) or not d or any(ch in d for ch in '\0\n\r~')
                                              or '..' in PurePosixPath(d).parts for d in dirs):
            raise ExecutorError('EXECUTOR_CONFIG_INVALID')
    return result


def hex_value(value, length):
    return isinstance(value, str) and re.fullmatch(r'[0-9a-f]{%d}' % length, value) is not None


def valid_traceparent(value):
    return (isinstance(value, str)
            and re.fullmatch(r'00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}', value) is not None)


def iso_now():
    return datetime.datetime.now(datetime.UTC).isoformat()


def atomic_json(path: Path, value):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        with temporary.open('x', encoding='utf-8') as stream:
            os.chmod(temporary, 0o600)
            json.dump(value, stream, ensure_ascii=False, allow_nan=False)
            stream.write('\n'); stream.flush(); os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def private_write(path: Path, data: bytes):
    with path.open('wb') as stream:
        os.chmod(path, 0o600)
        stream.write(data)


@dataclasses.dataclass(frozen=True)
class TaskSpec:
    run_id: str
    repo: str | None
    base_sha: str | None
    branch: str | None
    harness: str
    model: str
    brief: str
    creds: tuple = ()
    timeout_s: int = 3600
    traceparent: str | None = None
    correlation_id: str | None = None
    agent: str | None = None
    target: str | None = None
    labels: Mapping[str, str] = dataclasses.field(default_factory=dict)
    no_worktree: bool = False
    cwd: str | None = None

    def __post_init__(self):
        serialized = self.to_dict()
        validate_contract(serialized, TASK_VALIDATOR, 'INVALID_TASK', TASK_ERROR_CODES)
        if str(uuid.UUID(self.run_id)) != self.run_id:
            raise ExecutorError('INVALID_RUN_ID')
        if not self.no_worktree and self.branch != f'exec/{self.run_id}':
            raise ExecutorError('INVALID_BRANCH', 'Use exec/<run_id>')
        object.__setattr__(self, 'creds', tuple(self.creds))
        model_re = MODEL_PATTERNS[self.harness]
        if not model_re.fullmatch(self.model):
            raise ExecutorError('INVALID_MODEL')
        if len(self.brief.encode('utf-8')) > MAX_BRIEF:
            raise ExecutorError('BRIEF_TOO_LARGE')
        if self.harness == 'opencode' and self.agent is None:
            raise ExecutorError('AGENT_REQUIRED')
        labels = serialized.get('labels', {})
        if 'task' in labels:
            try:
                uuid.UUID(labels['task'])
            except ValueError:
                pass
            else:
                raise ExecutorError('UUID_TASK_LABEL_FORBIDDEN')
        object.__setattr__(self, 'labels', MappingProxyType(labels))

    @classmethod
    def from_dict(cls, value):
        validate_contract(value, TASK_VALIDATOR, 'INVALID_TASK', TASK_ERROR_CODES)
        if value.get('no_worktree') is True:
            value = {'repo': None, 'base_sha': None, 'branch': None, **value}
        return cls(**value)

    def to_dict(self):
        value = {field.name: getattr(self, field.name) for field in dataclasses.fields(self)}
        if isinstance(self.labels, Mapping):
            value['labels'] = dict(self.labels)
        if isinstance(self.creds, tuple):
            value['creds'] = list(self.creds)
        return {key: item for key, item in value.items()
                if (key not in ('traceparent', 'correlation_id', 'agent', 'target', 'cwd') or item is not None)
                and (key != 'labels' or item != {})
                and (key != 'no_worktree' or item is not False)
                and (not self.no_worktree or key not in ('repo', 'base_sha', 'branch') or item is not None)}


@dataclasses.dataclass(frozen=True)
class RunResult:
    run_id: str
    status: str
    exit_code: int | None
    base_sha: str | None
    head_sha: str | None
    patch_sha256: str | None = None
    patch_bytes: int | None = None
    report_path: str = 'report.md'
    patch_path: str | None = 'changes.patch'
    usage: dict | None = dataclasses.field(default_factory=lambda: {
        'input_tokens': 0, 'output_tokens': 0, 'cache_read_tokens': 0, 'cost_usd': 0.0})
    error_code: str | None = None
    retry_after_s: float | None = None
    started_at: str = ''
    finished_at: str = ''
    diff_stat: str | None = None

    def __post_init__(self):
        validate_contract(self.to_dict(), RESULT_VALIDATOR, 'INVALID_RESULT', {'usage': 'INVALID_USAGE'})
        patch_fields = (self.patch_sha256, self.patch_bytes, self.patch_path)
        if any(value is None for value in patch_fields) and not all(value is None for value in patch_fields):
            raise ExecutorError('INVALID_RESULT')
        # JSON Schema numbers do not exclude Python's non-JSON NaN/infinity values.
        if self.usage is not None and any(isinstance(value, float) and not math.isfinite(value)
                                          for value in self.usage.values()):
            raise ExecutorError('INVALID_USAGE')
        if isinstance(self.retry_after_s, float) and not math.isfinite(self.retry_after_s):
            raise ExecutorError('INVALID_RESULT')
        if self.diff_stat is not None and len(self.diff_stat.encode('utf-8')) > MAX_REPORT:
            raise ExecutorError('INVALID_RESULT')

    @classmethod
    def from_dict(cls, value):
        # Validate before dataclass defaults can hide omitted wire fields.
        validate_contract(value, RESULT_VALIDATOR, 'INVALID_RESULT', {'usage': 'INVALID_USAGE'})
        return cls(**value)

    def to_dict(self):
        return dataclasses.asdict(self)


class Git:
    def __init__(self, cwd, command=subprocess.run, *, env=None, git_dir=None):
        self.cwd = Path(cwd); self.command = command; self.env = env
        self.git_dir = git_dir; self.filter_flags = []

    def run(self, *args, input=None, check=True):
        try:
            pinned = ['--git-dir=' + str(self.git_dir), '--work-tree=' + str(self.cwd)] if self.git_dir else []
            result = self.command(['git', *GIT_FLAGS, *pinned, *self.filter_flags, '-C', str(self.cwd), *args], input=input,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=600, check=False,
                                  **({'env': self.env} if self.env is not None else {}))
        except (OSError, subprocess.SubprocessError):
            raise ExecutorError('GIT_FAILED') from None
        if check and result.returncode:
            raise ExecutorError('GIT_FAILED')
        return result

    def disable_filters(self):
        response = self.run('config', '--name-only', '--get-regexp', r'^filter\..*\.(clean|smudge|process|required)$', check=False)
        if response.returncode not in (0, 1):
            raise ExecutorError('GIT_FAILED')
        for key in response.stdout.decode().splitlines():
            self.filter_flags += ['-c', key + ('=false' if key.endswith('.required') else '=')]


def correct_origin(repo, remote, settings):
    repositories = settings['trusted_repositories']
    if repo not in repositories or not isinstance(remote, str):
        return False
    remote = remote.strip()
    match = re.fullmatch(r'git@([^:]+):(.+)', remote)
    if match:
        host, name = match.groups()
    else:
        parsed = urlparse(remote)
        if parsed.scheme not in ('https', 'ssh'):
            return False
        host, name = parsed.hostname, parsed.path.lstrip('/')
    return host in settings['git_hosts'] and name.lower().removesuffix('.git') == repositories[repo].lower()


def verify_trust(task: TaskSpec, git: Git, *, fresh=False, require_head=False, require_clean=False, settings=None):
    settings = validate_executor_settings(settings) if settings is not None else load_executor_settings()
    if task.repo not in settings['trusted_repositories']:
        raise ExecutorError('UNTRUSTED_REF')
    if not correct_origin(task.repo, git.run('remote', 'get-url', 'origin').stdout.decode().strip(), settings):
        raise ExecutorError('UNTRUSTED_REF', 'Foreign repository origin')
    if fresh:
        git.run('fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main', task.base_sha)
    if git.run('merge-base', '--is-ancestor', task.base_sha, 'origin/main', check=False).returncode:
        raise ExecutorError('UNTRUSTED_REF', 'Only ancestors of freshly fetched origin/main are trusted')
    if require_head and git.run('rev-parse', 'HEAD').stdout.decode().strip() != task.base_sha:
        raise ExecutorError('BASE_MISMATCH')
    if require_clean and git.run('status', '--porcelain', '--untracked-files=normal').stdout.strip():
        raise ExecutorError('DIRTY_WORKTREE')


TELEMETRY_FLAGS = ('CLAUDE_CODE_ENABLE_TELEMETRY', 'CLAUDE_CODE_ENHANCED_TELEMETRY_BETA')
OTLP_ENDPOINTS = ('OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
                  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT')
OTLP_PROTOCOLS = ('OTEL_EXPORTER_OTLP_PROTOCOL', 'OTEL_EXPORTER_OTLP_TRACES_PROTOCOL',
                  'OTEL_EXPORTER_OTLP_METRICS_PROTOCOL', 'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL')
OTLP_EXPORTERS = ('OTEL_TRACES_EXPORTER', 'OTEL_METRICS_EXPORTER', 'OTEL_LOGS_EXPORTER')


def local_telemetry_environment(source):
    # No headers, resource attributes, proxies, file exporters or OTEL_LOG_* flags.
    if not source.get('OTEL_EXPORTER_OTLP_ENDPOINT'):
        return {}
    for key in OTLP_ENDPOINTS:
        if key not in source:
            continue
        try:
            url = urlparse(source[key])
            if (url.scheme not in {'http', 'https'} or url.hostname not in {'127.0.0.1', '::1', 'localhost'}
                    or url.username or url.password or url.query or url.fragment or not url.port):
                return {}
        except (ValueError, TypeError):
            return {}
    rules = {**{key: {'1', '0', 'true', 'false'} for key in TELEMETRY_FLAGS},
             **{key: {'http/protobuf', 'http/json'} for key in OTLP_PROTOCOLS},
             **{key: {'otlp', 'none'} for key in OTLP_EXPORTERS}}
    if any(key in source and source[key] not in values for key, values in rules.items()):
        return {}
    return {key: source[key] for key in (*OTLP_ENDPOINTS, *rules) if key in source}


def scrub_environment(source, *, home=None, cloud=False, traceparent=None):
    home = home or source.get('HOME')
    if not home or not Path(home).is_absolute():
        raise ExecutorError('INVALID_HOME')
    user = source.get('USER') or source.get('LOGNAME')
    if not user:
        raise ExecutorError('INVALID_USER')
    env = {key: source[key] for key in ('LANG', 'TERM', 'TMPDIR') if source.get(key)}
    env.update(HOME=home, USER=user, LOGNAME=source.get('LOGNAME') or user,
               PATH=os.pathsep.join([str(Path(home) / '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']),
               AWS_CONFIG_FILE='/dev/null', AWS_SHARED_CREDENTIALS_FILE='/dev/null', KUBECONFIG='/dev/null',
               GIT_CONFIG_COUNT='2', GIT_CONFIG_KEY_0='credential.helper', GIT_CONFIG_VALUE_0='',
               GIT_CONFIG_KEY_1='remote.origin.pushurl', GIT_CONFIG_VALUE_1='no_push',
               ENABLE_CLAUDEAI_MCP_SERVERS='false', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1')
    if cloud:
        for key in ('AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
                    'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
                    'AWS_EC2_METADATA_SERVICE_ENDPOINT', 'AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE', 'AWS_EC2_METADATA_DISABLED'):
            if source.get(key): env[key] = source[key]
        region = source.get('AWS_REGION')
        if not isinstance(region, str) or not re.fullmatch(r'[a-z]{2}(?:-[a-z]+)+-[0-9]+', region):
            raise ExecutorError('CLOUD_REGION_REQUIRED')
        env.update(DISABLE_ADOT_OBSERVABILITY='true', CLAUDE_CODE_USE_BEDROCK='1', AWS_REGION=region, AWS_DEFAULT_REGION=region,
                   ANTHROPIC_MODEL=CLOUD_MODEL, ANTHROPIC_DEFAULT_HAIKU_MODEL=CLOUD_MODEL,
                   ANTHROPIC_SMALL_FAST_MODEL=CLOUD_MODEL)
    else:
        env.update(local_telemetry_environment(source))
        if valid_traceparent(traceparent):
            env['TRACEPARENT'] = traceparent
    env.setdefault('LANG', 'en_US.UTF-8'); env.setdefault('TERM', 'dumb'); env.setdefault('TMPDIR', '/tmp')
    return env


def harness_argv(task, env, *, cloud=True):
    if not cloud:
        raise ExecutorError('CLOUD_RUNNER_ONLY')
    return ['/usr/bin/env', '-i', *(f'{key}={value}' for key, value in sorted(env.items())),
            'claude', '-p', '--model', CLOUD_MODEL, '--restricted', '--strict-mcp-config',
            '--tools', 'Read,Edit,Write,Glob,Grep', '--output-format', 'stream-json', '--verbose',
            '--permission-mode', 'acceptEdits', '--permission-prompts', 'none', '--no-session-persistence']


def clean_report(text):
    text = re.sub(r'\x1b\][^\x07]*(?:\x07|\x1b\\)', '', text)
    text = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', text)
    return re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', '', text)


def guard_argv(parent_fd, timeout_s, argv):
    return [sys.executable, str(Path(__file__).resolve()), '--guard', str(parent_fd), str(timeout_s), *argv]


def guard_harness(parent_fd, timeout_s, argv):
    # The private pipe closes even on runner SIGKILL; the deadline is independent.
    # Keep the watchdog outside the child group so it can check for survivors.
    stopping = False
    def stop(*_):
        nonlocal stopping
        stopping = True
    signal.signal(signal.SIGTERM, stop); signal.signal(signal.SIGHUP, stop)
    child = subprocess.Popen(argv, close_fds=True, start_new_session=True)
    deadline = time.monotonic() + timeout_s
    while not stopping and time.monotonic() < deadline:
        if child.poll() is not None:
            return child.returncode
        ready, _, _ = select.select([parent_fd], [], [], min(0.1, max(0, deadline - time.monotonic())))
        if ready and not os.read(parent_fd, 1):
            break
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    try:
        os.killpg(child.pid, signal.SIGTERM)
    except ProcessLookupError:
        return child.wait()
    grace_deadline = time.monotonic() + 2
    while True:
        child.poll()  # Reap the leader before checking for remaining group members.
        try:
            os.killpg(child.pid, 0)
        except ProcessLookupError:
            return child.wait()
        if time.monotonic() >= grace_deadline:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            return child.wait()
        time.sleep(0.05)


class Runner:
    def __init__(self, cwd, out, *, command=subprocess.run, popen=subprocess.Popen,
                 environ=None, monotonic=time.monotonic, killpg=os.killpg, stdout=None, cloud=True, settings=None):
        if not cloud:
            raise ExecutorError('CLOUD_RUNNER_ONLY')
        self.cloud = True; self.settings = settings
        self.cwd = Path(cwd).resolve(); self.out = Path(out).resolve()
        self.git = Git(self.cwd, command); self.popen = popen
        self.environ = os.environ if environ is None else environ
        self.monotonic = monotonic; self.killpg = killpg; self.stdout = stdout or sys.stdout
        self.cancelled = threading.Event(); self.process = None

    def stop_group(self):
        process = self.process
        if process is None or process.poll() is not None:
            return
        try:
            self.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            try:
                self.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait(timeout=5)

    def cancel(self, *_):
        first = not self.cancelled.is_set()
        self.cancelled.set()
        if first:
            self.stop_group()

    def gitfile(self):
        path = self.cwd / '.git'
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > 4096:
            raise ExecutorError('GIT_FILE_CHANGED')
        return (info.st_dev, info.st_ino, path.read_bytes())

    def run(self, task: TaskSpec):
        if self.out == self.cwd or self.out.is_relative_to(self.cwd):
            raise ExecutorError('OUTPUT_IN_WORKTREE')
        self.out.mkdir(parents=True, exist_ok=True, mode=0o700)
        if (self.out / 'result.json').exists():
            raise ExecutorError('RUN_ALREADY_FINISHED')
        started = iso_now(); status = 'failed'; error_code = None; exit_code = 1
        report = ''; tail = ''; usage = {'input_tokens': 0, 'output_tokens': 0, 'cache_read_tokens': 0, 'cost_usd': 0.0}
        retry_after = None; rate_limited = False; head = task.base_sha; patch = b''
        guard_write = None
        try:
            if task.harness != 'claude':
                raise ExecutorError('HARNESS_NOT_SUPPORTED', 'Headless cloud runner supports claude only')
            env = scrub_environment(self.environ, cloud=True)
            original_gitfile = self.gitfile()
            match = re.fullmatch(rb'gitdir: ([^\r\n]+)\n?', original_gitfile[2])
            if not match:
                raise ExecutorError('GIT_FILE_CHANGED')
            git_dir = (self.cwd / os.fsdecode(match[1])).resolve()
            if git_dir.is_relative_to(self.cwd) or not git_dir.is_dir():
                raise ExecutorError('GIT_FILE_CHANGED')
            self.git = Git(self.cwd, self.git.command, env=env, git_dir=git_dir)
            self.git.disable_filters()
            if task.timeout_s > 3300: raise ExecutorError('CLOUD_TIMEOUT_CAP')
            if task.model != 'claude-sonnet-5-5': raise ExecutorError('CLOUD_MODEL_REQUIRED')
            if self.git.run('rev-parse', 'HEAD').stdout.decode().strip() != task.base_sha:
                raise ExecutorError('BASE_MISMATCH')
            if self.git.run('status', '--porcelain', '--untracked-files=normal').stdout.strip():
                raise ExecutorError('DIRTY_WORKTREE')
            if self.cancelled.is_set():
                status = 'cancelled'
            else:
                brief = self.out / 'brief.md'; private_write(brief, task.brief.encode())
                events = self.out / 'events.jsonl'; private_write(events, b'')
                with brief.open('rb') as stdin, events.open('ab') as log:
                    guard_read, guard_write = os.pipe()
                    try:
                        self.process = self.popen(guard_argv(guard_read, task.timeout_s, harness_argv(task, env)),
                                                  cwd=self.cwd, env=env, pass_fds=(guard_read,),
                                                  stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                                  start_new_session=True)
                    finally:
                        os.close(guard_read)
                    received = queue.Queue(maxsize=2)
                    def read_events():
                        try:
                            while line := self.process.stdout.readline(MAX_EVENTS + 1):
                                received.put(line)
                        finally:
                            received.put(None)
                    threading.Thread(target=read_events, daemon=True).start()
                    deadline = self.monotonic() + task.timeout_s; done = False
                    while not done:
                        if self.cancelled.is_set():
                            status = 'cancelled'; self.stop_group(); break
                        if self.monotonic() >= deadline:
                            status = 'timed_out'; self.stop_group(); break
                        try:
                            line = received.get(timeout=0.1)
                        except queue.Empty:
                            continue
                        if line is None:
                            done = True; continue
                        if len(line) > MAX_EVENTS:
                            raise ExecutorError('EVENT_TOO_LARGE')
                        if log.tell() + len(line) > MAX_EVENTS:
                            log.seek(0); log.truncate()
                        log.write(line); log.flush()
                        tail = (tail + line.decode('utf-8', 'replace'))[-8192:]
                        self.stdout.write(line.decode('utf-8', 'replace')); self.stdout.flush()
                        try:
                            event = json.loads(line)
                        except (ValueError, UnicodeDecodeError):
                            continue
                        if not isinstance(event, dict):
                            continue
                        if event.get('type') == 'system' and event.get('subtype') == 'api_retry' and ('rate_limit' in str(event.get('error', '')) or event.get('status') == 429):
                            rate_limited = True
                            value = event.get('retry_after_s')
                            if type(value) in (int, float) and math.isfinite(value) and value >= 0:
                                retry_after = value
                        if event.get('type') == 'result':
                            report = event.get('result') if isinstance(event.get('result'), str) else ''
                            raw = event.get('usage') if isinstance(event.get('usage'), dict) else {}
                            for key, source in [('input_tokens', 'input_tokens'), ('output_tokens', 'output_tokens'), ('cache_read_tokens', 'cache_read_input_tokens')]:
                                value = raw.get(source, 0)
                                if type(value) is int and value >= 0:
                                    usage[key] = value
                            value = event.get('total_cost_usd', 0)
                            if type(value) in (int, float) and math.isfinite(value) and value >= 0:
                                usage['cost_usd'] = value
                            if event.get('is_error'):
                                error_code = 'HARNESS_FAILED'
                    if status not in ('cancelled', 'timed_out'):
                        remaining = max(0, deadline - self.monotonic())
                        try:
                            exit_code = self.process.wait(timeout=remaining)
                        except subprocess.TimeoutExpired:
                            status = 'timed_out'; self.stop_group()
                        else:
                            status = 'succeeded' if exit_code == 0 and error_code is None else 'rate_limited' if rate_limited else 'failed'
                            if status != 'succeeded' and error_code is None:
                                error_code = 'RATE_LIMITED' if rate_limited else 'HARNESS_FAILED'
                    exit_code = self.process.returncode if self.process.returncode is not None else -1
                if self.gitfile() != original_gitfile:
                    raise ExecutorError('GIT_FILE_CHANGED')
                self.git.disable_filters()
                if self.git.run('status', '--porcelain', '--untracked-files=normal').stdout.strip():
                    self.git.run('add', '--all')
                    author = (self.settings or {}).get('git_author_name') or self.environ.get('EXECUTOR_GIT_AUTHOR_NAME')
                    email = (self.settings or {}).get('git_author_email') or self.environ.get('EXECUTOR_GIT_AUTHOR_EMAIL')
                    if not author or not email: raise ExecutorError('GIT_AUTHOR_CONFIG_REQUIRED')
                    self.git.run('-c', 'user.name=' + author, '-c', 'user.email=' + email, '-c', 'commit.gpgsign=false',
                                 'commit', '--no-verify', '-m', f'executor: {task.run_id}')
                head = self.git.run('rev-parse', 'HEAD').stdout.decode().strip()
                if not hex_value(head, 40):
                    head = task.base_sha
                    raise ExecutorError('INVALID_HEAD')
                patch = self.git.run('format-patch', '--binary', '--no-ext-diff', '--no-textconv', '--stdout', f'{task.base_sha}..HEAD').stdout
                if len(patch) > MAX_PATCH:
                    raise ExecutorError('PATCH_TOO_LARGE')
        except ExecutorError as error:
            self.stop_group(); status = 'failed'; error_code = error.code; patch = b''
        except (OSError, subprocess.SubprocessError, ValueError, TypeError):
            self.stop_group(); status = 'failed'; error_code = 'RUNNER_FAILED'; patch = b''
        finally:
            if guard_write is not None:
                os.close(guard_write)
        report_data = clean_report(report or f'Run {status}. Error: {error_code or "none"}.\n{tail}').encode()
        if len(report_data) > MAX_REPORT:
            report_data = report_data[:MAX_REPORT].decode('utf-8', 'ignore').encode()
        private_write(self.out / 'report.md', report_data)
        private_write(self.out / 'changes.patch', patch)
        result = RunResult(task.run_id, status, exit_code, task.base_sha, head,
                           hashlib.sha256(patch).hexdigest(), len(patch), usage=usage, error_code=error_code,
                           retry_after_s=retry_after, started_at=started, finished_at=iso_now())
        atomic_json(self.out / 'result.json', result.to_dict())
        return result


def main():
    if len(sys.argv) > 1 and sys.argv[1] == '--guard':
        return guard_harness(int(sys.argv[2]), float(sys.argv[3]), sys.argv[4:])
    parser = argparse.ArgumentParser()
    parser.add_argument('--sha256', action='store_true')
    parser.add_argument('--task', type=Path); parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    if args.sha256:
        print(hashlib.sha256(Path(__file__).read_bytes()).hexdigest()); return 0
    if args.task is None or args.out is None:
        parser.error('--task and --out are required')
    raw = args.task.read_bytes()
    if len(raw) > 8 * MAX_BRIEF:
        raise ExecutorError('INVALID_TASK')
    task = TaskSpec.from_dict(json.loads(raw))
    runner = Runner(Path.cwd(), args.out)
    signal.signal(signal.SIGHUP, runner.cancel); signal.signal(signal.SIGTERM, runner.cancel)
    return 0 if runner.run(task).status == 'succeeded' else 1


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except ExecutorError as error:
        print(f'{error.code}: {error}', file=sys.stderr); raise SystemExit(1)
