"""Local and named hc transports with injectable external calls for offline tests."""
from __future__ import annotations

import dataclasses
import fcntl
import hashlib
import logging
import math
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import time
import tomllib

from .cloud_transport import CloudTransport
from .contract import InteractiveTransport, RunHandle, RunState, StateStore, executor_event, infer_run_routing
from .exec_runner import (ExecutorError, GIT_FLAGS, Git, MAX_REPORT, RunResult, TaskSpec, TERMINAL,
                          atomic_json, clean_report, hex_value, iso_now, load_executor_settings,
                          local_telemetry_environment, private_write, valid_traceparent,
                          validate_executor_settings, validate_harness_bins, verify_trust)

from .worktrees import WorktreeManager, WorktreePolicy, validate_wt_bin
from .planning import PlanningManager


@dataclasses.dataclass(frozen=True)
class Repository:
    mini_path: Path
    laptop_path: str | None = None  # Relative to the target HOME, or absolute.
    machines: dict[str, str] = dataclasses.field(default_factory=dict)
    worktree: WorktreePolicy = dataclasses.field(default_factory=WorktreePolicy)

    def __post_init__(self):
        object.__setattr__(self, 'worktree', WorktreePolicy.from_value(self.worktree))

    def path_for(self, target, laptop_machine=None):
        if target in self.machines:
            return self.machines[target]
        if target == 'local':
            return str(self.mini_path)
        if target == laptop_machine and self.laptop_path:
            return self.laptop_path
        raise ExecutorError('REPOSITORY_PATH_MISSING', f'No repository path configured for {target}')


def repositories_from_settings(settings):
    paths = settings.get('repository_paths')
    if not isinstance(paths, dict):
        raise ExecutorError('REPOSITORY_PATHS_REQUIRED')
    try:
        validate_wt_bin(settings.get('wt_bin'))
        repositories = {}
        for name, value in paths.items():
            if not isinstance(value, dict) or not isinstance(value.get('mini_path'), str) or not value['mini_path']:
                raise ValueError()
            mini_path = Path(value['mini_path']).expanduser()
            machines = value.get('machines', {})
            laptop_path = value.get('laptop_path')
            if not isinstance(machines, dict) or any(not isinstance(key, str) or key == 'cloud'
                    or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', key) for key in machines):
                raise ValueError()
            absolute_remote('/', str(mini_path))
            for path in machines.values():
                absolute_remote('/', path)
            if laptop_path is not None:
                absolute_remote('/', laptop_path)
            repositories[name] = Repository(mini_path, laptop_path, dict(machines), WorktreePolicy.from_value(value.get('worktree')))
        return repositories
    except (ExecutorError, KeyError, TypeError, ValueError):
        raise ExecutorError('REPOSITORY_PATHS_INVALID') from None


def absolute_remote(home, value):
    if not isinstance(value, str) or not value or '~' in value or any(char in value for char in '\0\n\r'):
        raise ExecutorError('INVALID_REMOTE_PATH')
    path = PurePosixPath(value)
    if '~' in path.parts or '..' in path.parts or not value:
        raise ExecutorError('INVALID_REMOTE_PATH')
    return str(path if path.is_absolute() else PurePosixPath(home) / path)


TRUST_PROMPT_RE = re.compile(
    r'(?:is this a directory you trust'
    r'|do you trust (?:the )?(?:files|contents) in this (?:folder|directory)'
    r'|yes,\s*i trust this (?:folder|directory|workspace)'
    r'|quick safety check'
    r'|adding a new directory)',
    re.IGNORECASE,
)
DIALOG_PROMPT_RE = re.compile(
    r'(?:enter to confirm'
    r'|press enter to (?:confirm|continue)'
    r'|do you want to (?:proceed|allow|run|continue)'
    r'|yes,\s*(?:proceed|allow)'
    r'|no,\s*exit'
    r'|esc to cancel'
    r'|(?:\[y/n\]|\(y/n\))'
    r'|select an option'
    r'|choose an option)',
    re.IGNORECASE,
)


SPAWN_NOT_FOUND_RE = re.compile(
    r'(?:spawn_failed'
    r'|command not found'
    r'|executable file not found'
    r'|no such file or directory'
    r'|enoent)',
    re.IGNORECASE,
)


def detect_screen_prompt(screen: str) -> str | None:
    if not screen:
        return None
    if TRUST_PROMPT_RE.search(screen):
        return 'trust'
    if DIALOG_PROMPT_RE.search(screen):
        return 'dialog'
    return None


OPENCODE_DIALOG_RE = re.compile(r'(?im)^[ \t│┃║╭╮╰╯┌┐└┘─━⚠△◆◇]*Permission required[ \t│┃║─━]*$')
OPENCODE_QUESTION_RE = re.compile(r'(?im)^[ \t│┃║╭╮╰╯┌┐└┘─━]*Questions?(?:\s+\(?\d+/\d+\)?)?[ \t│┃║─━]*$')
OPENCODE_READY_FOOTER_RE = re.compile(r'ctrl\+p\s+commands', re.IGNORECASE)
OPENCODE_IDLE_PROMPT_RE = re.compile(r'(?im)^[ \t│┃║>❯›]*Ask anything(?:\.{3}|…)(?:[ \t].*)?$')
OPENCODE_OVERLAY_RE = re.compile(
    r'(?:\b(?:enter|esc)\s+(?:to\s+)?(?:confirm|accept|allow|approve|reject|cancel|select|submit|continue)\b'
    r'|^[ \t│┃║]*(?:continue|proceed|allow|approve|confirm)[^\n]*\?[ \t│┃║]*$'
    r'|^[ \t]*[╭┌┏][─━][^\n]*[╮┐┓][ \t]*$)',
    re.IGNORECASE | re.MULTILINE,
)
OPENCODE_BUSY_FOOTER_RE = re.compile(r'esc\s+interrupt|[⬝⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]', re.IGNORECASE)


def detect_opencode_dialog(screen: str) -> str | None:
    screen = clean_report(screen)
    if TRUST_PROMPT_RE.search(screen):
        return 'trust'
    if OPENCODE_DIALOG_RE.search(screen):
        return 'permission'
    if OPENCODE_QUESTION_RE.search(screen):
        return 'question'
    if OPENCODE_OVERLAY_RE.search(screen) or DIALOG_PROMPT_RE.search(screen):
        return 'dialog'
    return None


def opencode_ready(screen: str) -> bool:
    lines = clean_report(screen).splitlines()
    footer = '\n'.join(lines[-4:])
    composer = '\n'.join(lines[-8:])
    # A footer can remain visible behind a modal. Require an empty composer too.
    return bool(OPENCODE_READY_FOOTER_RE.search(footer) and OPENCODE_IDLE_PROMPT_RE.search(composer)
                and not OPENCODE_BUSY_FOOTER_RE.search(composer) and detect_opencode_dialog(screen) is None)


def opencode_body(screen: str) -> str:
    lines = clean_report(screen).splitlines()
    return '\n'.join(line for i, line in enumerate(lines)
                     if i < len(lines) - 4 or not (OPENCODE_READY_FOOTER_RE.search(line)
                                                  or OPENCODE_BUSY_FOOTER_RE.search(line))).strip()


def opencode_permission_rules(screen: str, agent: str) -> list[dict]:
    # Native agent list output is an agent heading followed by a JSON rule array.
    screen = clean_report(screen)
    headings = list(re.finditer(r'(?m)^([A-Za-z0-9][A-Za-z0-9_-]{0,63}) \((?:all|primary|subagent)\)\s*$', screen))
    if not headings:
        raise ExecutorError('OPENCODE_PERMISSIONS_UNAVAILABLE')
    matches = [i for i, match in enumerate(headings) if match.group(1) == agent]
    if not matches:
        raise ExecutorError('OPENCODE_AGENT_NOT_FOUND')
    if len(matches) != 1:
        raise ExecutorError('OPENCODE_PERMISSIONS_UNAVAILABLE')
    i = matches[0]
    text = screen[headings[i].end():headings[i + 1].start() if i + 1 < len(headings) else len(screen)].strip()
    try:
        rules = json.loads(text)
    except ValueError:
        raise ExecutorError('OPENCODE_PERMISSIONS_UNAVAILABLE') from None
    if not isinstance(rules, list) or any(not isinstance(rule, dict)
            or rule.get('action') not in ('ask', 'allow', 'deny')
            or not isinstance(rule.get('permission'), str) or not rule['permission']
            or not isinstance(rule.get('pattern'), str) or not rule['pattern'] for rule in rules):
        raise ExecutorError('OPENCODE_PERMISSIONS_UNAVAILABLE')
    return rules


def prime_timeout(value):
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ExecutorError('INVALID_PRIME_TIMEOUT')
    return float(value)


def terminal_turn(terminal: dict) -> int | None:
    turn = terminal.get('turn')
    if type(turn) is not int:
        status = terminal.get('status')
        turn = status.get('turn') if isinstance(status, dict) else None
    return turn if type(turn) is int else None


def screen_excerpt(text: str) -> str:
    # Retain recent prompt context without persisting unrelated terminal output.
    text = clean_report(text)
    excerpt = '\n'.join(line[:200] for line in text.splitlines()[-5:])
    return excerpt + ('\n' if excerpt and text.endswith(('\n', '\r')) else '')


def first_message(task: TaskSpec, run_dir: str, orch_address: str) -> str:
    brief_path = f'{run_dir}/brief.md'
    report_path = f'{run_dir}/report.md'
    if task.no_worktree:
        return (f'Read {brief_path} and complete the planning task in this directory. '
                f'Write your deliverable and summary to {report_path} and report back with: '
                f'hc send {orch_address} "exec {task.run_id[:8]} done: <summary>"')
    return (
        f'Read {brief_path} and complete the task in this worktree. '
        f'Never commit files under .exec/. '
        f'Commit your work on branch {task.branch} with no AI trailers; '
        f'never run git push or open a PR before the operator completes a walkthrough in the Herdr Changes panel. '
        f'Write your final summary to {report_path} and report back with: '
        f'hc send {orch_address} "exec {task.run_id[:8]} done: <summary>"'
    )


def interactive_harness_argv(task: TaskSpec, home: str, *, binary: str | None = None,
                             claude_additional_dirs: list[str] | None = None) -> list[str]:
    if task.harness not in ('claude', 'codex', 'opencode'):
        raise ExecutorError('HARNESS_NOT_SUPPORTED')
    bin_path = task.harness if binary is None or binary == task.harness else validate_harness_bins({task.harness: binary})[task.harness]
    if task.harness == 'claude':
        settings: dict = {'promptSuggestionEnabled': False}
        dirs = [absolute_remote(home, directory) for directory in (claude_additional_dirs or [])]
        if dirs:
            settings['permissions'] = {'additionalDirectories': dirs}
        return [bin_path, '--model', task.model, '--settings', json.dumps(settings, separators=(',', ':'))]
    if task.harness == 'codex':
        return [bin_path, '--no-daemon', '-m', task.model, '-c', 'features.computer_use=false', '-c', 'features.browser_use=false']
    agent = task.agent
    if not agent:
        raise ExecutorError('AGENT_REQUIRED')
    return [bin_path, '--agent', agent, '-m', task.model]


class HcTransport(InteractiveTransport):
    def __init__(self, repositories, *, target=None, orch_address=None, hc_bin='hc', settings=None,
                 state_root=None, handoff_root=None, command=subprocess.run, exec_timeout_s=600,
                 environ=None, sleep=time.sleep, harness_bins=None, auto_prime=True, prime_timeout_s=30.0,
                 monotonic=time.monotonic, wall_clock=time.time):
        if not 1 <= exec_timeout_s <= 600:
            raise ExecutorError('INVALID_EXEC_TIMEOUT')
        self.settings = validate_executor_settings(settings) if settings is not None else load_executor_settings()
        machine = target if target is not None else (self.settings.get('default_target') or self.settings.get('laptop_machine') or 'local')
        if not isinstance(machine, str) or machine == 'cloud' or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', machine):
            raise ExecutorError('INVALID_TARGET')
        env = os.environ if environ is None else environ
        self.environ = env
        if orch_address is None:
            orch_address = self.settings.get('orch_address')
            if orch_address is None:
                terminal = self.settings.get('orch_terminal') or env.get('HC_TERMINAL_ID') or 'orch'
                if machine == 'local':
                    orch_address = terminal
                elif self.settings.get('mini_machine'):
                    orch_address = f"{self.settings['mini_machine']}/{terminal}"
        address_pattern = r'[A-Za-z0-9_-]+' if machine == 'local' else r'[A-Za-z0-9_-]+/[A-Za-z0-9_-]+'
        if not isinstance(orch_address, str) or not re.fullmatch(address_pattern, orch_address):
            raise ExecutorError('ORCH_ADDRESS_REQUIRED')
        raw_bins = harness_bins if harness_bins is not None else self.settings.get('harness_bins')
        self.harness_bins = validate_harness_bins(raw_bins)
        self.repositories = repositories
        self.machine = machine
        self.target = machine
        self.on_args = [] if machine == 'local' else ['--on', machine]
        self.orch_address = orch_address
        self.hc_bin = hc_bin
        self.command = command
        self.exec_timeout_s = exec_timeout_s
        self.sleep = sleep
        if type(auto_prime) is not bool:
            raise ExecutorError('INVALID_AUTO_PRIME')
        self.auto_prime = auto_prime
        self.prime_timeout_s = prime_timeout(prime_timeout_s)
        self.monotonic = monotonic
        self.wall_clock = wall_clock
        stale_after = self.settings.get('stale_after_s', 900)
        if type(stale_after) not in (int, float) or not math.isfinite(stale_after) or stale_after < 0:
            raise ExecutorError('EXECUTOR_CONFIG_INVALID')
        self.stale_after_s = stale_after
        self.store = StateStore(state_root or Path.home() / '.local/state/executors/runs')
        self.handoff = Path(handoff_root or Path.home() / 'handoff/executors')
        self.home = None
        validate_wt_bin(self.settings.get('wt_bin'))
        self.worktrees = WorktreeManager(self)
        self.planning = PlanningManager(self)

    def harness_bin(self, harness: str) -> str:
        return self.harness_bins.get(harness, harness)

    @staticmethod
    def snapshot_rows(snapshot, key):
        rows = snapshot.get(key) if isinstance(snapshot, dict) else snapshot
        if not isinstance(rows, list):
            raise ExecutorError('INVALID_SNAPSHOT')
        return rows

    def scoped_terminals(self, rows):
        if self.machine == 'local':
            return [row for row in rows if row.get('address') and '/' not in row['address'] and not row.get('machine')]
        return [row for row in rows
                if row.get('address', '').startswith(self.machine + '/') or row.get('machine') == self.machine]

    def find_task_terminals(self, run_id: str, *, terminals_snapshot=None) -> list[dict]:
        if terminals_snapshot is not None:
            rows = self.scoped_terminals(self.snapshot_rows(terminals_snapshot, 'terminals'))
            # A null label set cannot prove identity or exclude duplicate matches.
            # Keep the server-side label lookup authoritative in that case.
            if all(isinstance(row.get('labels'), dict) for row in rows):
                matches = [row for row in rows if row['labels'].get('exec.run_id') == run_id]
                if matches:
                    return matches
                return [row for row in rows if row['labels'].get('task') == run_id
                        and 'exec.run_id' not in row['labels']]
        for key in ('exec.run_id', 'task'):
            listing = json.loads(self.hc('ls', '--all', '--json', '--label', f'{key}={run_id}').stdout)
            rows = self.scoped_terminals(self.snapshot_rows(listing, 'terminals'))
            if key == 'task':
                rows = [row for row in rows if not isinstance(row.get('labels'), dict)
                        or row['labels'].get('exec.run_id', run_id) == run_id]
            if rows:
                return rows
        return []

    def require_run_target(self, state):
        transport, target = infer_run_routing(state, self.settings, state_root=self.store.root)
        if transport != 'hc' or target != self.target:
            raise ExecutorError('RUN_TARGET_MISMATCH')

    def hc(self, *args, input=None, check=True, timeout=None):
        try:
            result = self.command([self.hc_bin, *map(str, args)], input=input, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, timeout=self.exec_timeout_s + 10 if timeout is None else timeout, check=False)
        except (OSError, subprocess.SubprocessError):
            raise ExecutorError('TRANSPORT_UNAVAILABLE') from None
        if check and result.returncode:
            raise ExecutorError('HC_FAILED')
        return result

    def exec(self, *argv, cwd=None, check=True):
        cwd = cwd or self.home
        args = ['exec', *self.on_args, '--timeout', str(self.exec_timeout_s)]
        if cwd:
            args += ['--cwd', cwd]
        return self.hc(*args, '--', *argv, check=check)

    def remote_git(self, cwd, *args, check=True):
        return self.exec('git', *GIT_FLAGS, '-C', cwd, *args, cwd=cwd, check=check)

    def connected(self, *, terminals_snapshot=None, machines_snapshot=None):
        if self.machine == 'local':
            if terminals_snapshot is not None:
                self.snapshot_rows(terminals_snapshot, 'terminals')
                return True
            return self.hc('ls', '--json', check=False).returncode == 0
        value = machines_snapshot if machines_snapshot is not None else json.loads(self.hc('machine', 'ls', '--json').stdout)
        return any(row.get('name') == self.machine and row.get('state') == 'connected'
                   for row in self.snapshot_rows(value, 'machines'))

    def resolve_home(self):
        if self.home is None:
            home = self.exec('printenv', 'HOME').stdout.decode().strip()
            if not home.startswith('/') or any(ch in home for ch in '\0\n\r~') or '..' in PurePosixPath(home).parts:
                raise ExecutorError('INVALID_REMOTE_HOME')
            self.home = str(PurePosixPath(home))
        return self.home

    def paths(self, task):
        home = self.resolve_home()
        repository = self.repositories[task.repo]
        repo = absolute_remote(home, repository.path_for(self.machine, self.settings.get('laptop_machine')))
        worktree = self.worktrees.path(task.repo, task.branch, repo, home, repository.worktree)
        return repo, worktree, worktree + '/.exec' if worktree is not None else None

    def ensure_worktree_exclude(self, worktree: str):
        self.worktrees.ensure_exclude(worktree)

    def verify_main_checkout_trusted(self, harness: str, main_checkout: str):
        if harness == 'opencode':
            return
        home = self.resolve_home()
        target = str(PurePosixPath(main_checkout))
        if harness == 'claude':
            config_path = absolute_remote(home, '.claude.json')
            response = self.hc('file', 'read', *self.on_args, config_path, check=False)
            if response.returncode == 3:
                raise ExecutorError(
                    'MAIN_CHECKOUT_UNTRUSTED',
                    f'Main checkout {target} is not trusted in Claude Code on {self.machine}. '
                    f'Open claude once in {target} and accept the trust dialog manually.',
                )
            if response.returncode:
                raise ExecutorError('HC_FAILED')
            try:
                data = json.loads(response.stdout.decode('utf-8'))
            except (ValueError, UnicodeDecodeError):
                data = None
            projects = data.get('projects') if isinstance(data, dict) else None
            trusted = isinstance(projects, dict) and any(
                isinstance(key, str) and str(PurePosixPath(key)) == target
                and isinstance(entry, dict) and entry.get('hasTrustDialogAccepted') is True
                for key, entry in projects.items()
            )
            if not trusted:
                raise ExecutorError(
                    'MAIN_CHECKOUT_UNTRUSTED',
                    f'Main checkout {target} is not trusted in Claude Code on {self.machine}. '
                    f'Open claude once in {target} and accept the trust dialog manually.',
                )
            return
        if harness == 'codex':
            config_path = absolute_remote(home, '.codex/config.toml')
            response = self.hc('file', 'read', *self.on_args, config_path, check=False)
            if response.returncode == 3:
                raise ExecutorError(
                    'MAIN_CHECKOUT_UNTRUSTED',
                    f'Main checkout {target} is not trusted in Codex on {self.machine}. '
                    f'Open codex once in {target} and accept trust manually.',
                )
            if response.returncode:
                raise ExecutorError('HC_FAILED')
            try:
                data = tomllib.loads(response.stdout.decode('utf-8'))
            except (tomllib.TOMLDecodeError, UnicodeDecodeError):
                data = None
            projects = data.get('projects') if isinstance(data, dict) else None
            trusted = isinstance(projects, dict) and any(
                isinstance(key, str) and str(PurePosixPath(key)) == target
                and isinstance(entry, dict) and entry.get('trust_level') == 'trusted'
                for key, entry in projects.items()
            )
            if not trusted:
                raise ExecutorError(
                    'MAIN_CHECKOUT_UNTRUSTED',
                    f'Main checkout {target} is not trusted in Codex on {self.machine}. '
                    f'Open codex once in {target} and accept trust manually.',
                )
            return
        raise ExecutorError('HARNESS_NOT_SUPPORTED')

    def reject_queued(self, task, error):
        try:
            self.store.update(task.run_id, 'failed', expected='queued', error_code=error.code)
        except ExecutorError as conflict:
            if conflict.code != 'STATE_CONFLICT':
                raise
        raise error

    def start(self, task, *, auto_prime=None, prime_timeout_s=None):
        task = TaskSpec.from_dict(task.to_dict())
        should_prime = self.auto_prime if auto_prime is None else auto_prime
        if type(should_prime) is not bool:
            raise ExecutorError('INVALID_AUTO_PRIME')
        timeout_s = self.prime_timeout_s if prime_timeout_s is None else prime_timeout(prime_timeout_s)
        planner = task.no_worktree
        if planner and task.target == 'cloud':
            raise ExecutorError('CLOUD_WORKTREE_REQUIRED')
        if task.target is not None and task.target != self.target:
            raise ExecutorError('RUN_TARGET_MISMATCH')
        repository = None
        if not planner:
            if task.repo not in self.repositories:
                raise ExecutorError('UNTRUSTED_REF')
            repository = self.repositories[task.repo]
            controller_path = repository.mini_path
            if self.machine == 'local':
                local_path = repository.path_for('local')
                controller_path = Path(local_path if PurePosixPath(local_path).is_absolute()
                                       else absolute_remote(self.resolve_home(), local_path))
            verify_trust(task, Git(controller_path, self.command), fresh=True, settings=self.settings)
        state = self.store.create(task, transport='hc', target=self.machine)
        self.require_run_target(state)
        if state['state'] != 'queued':
            return self.store.handle(task.run_id, settings=self.settings)
        if planner and not self.settings.get('allowed_handoff_roots'):
            self.reject_queued(task, ExecutorError('CWD_NOT_ALLOWED'))
        if not self.connected():
            return self.store.handle(task.run_id, settings=self.settings)
        if planner:
            try:
                approved = self.planning.validate(task.cwd)
            except ExecutorError as error:
                if error.code == 'CWD_NOT_ALLOWED':
                    self.reject_queued(task, error)
                raise
            cwd = approved['cwd']; handoff_root = approved['root']
            repo = worktree = None
            out = cwd + '/.exec/' + task.run_id
            mode = None
        else:
            assert repository is not None
            repo, worktree, out = self.paths(task)
            self.verify_main_checkout_trusted(task.harness, repo)
            cwd = worktree; handoff_root = None; mode = repository.worktree.mode
        name = 'exec-' + task.run_id[:8]
        binary = self.harness_bin(task.harness)
        # Persist before any remote mutation, including preparation. A drop must
        # be reconciled, never turned into a second launch.
        try:
            self.store.update(task.run_id, 'starting', expected='queued',
                              worktree=worktree, repo_path=repo, out=out, name=name, worktree_mode=mode,
                              cwd=cwd, handoff_root=handoff_root,
                              worktree_unverified=False,
                              harness_bin=binary, started_at=iso_now(), turn_advanced=False,
                              reported=False, worktree_created=False, out_created=False,
                              agent_status=None, primed=False, prime_error=None, send_disabled=False,
                              send_disabled_reason=None)
        except ExecutorError as error:
            if error.code == 'STATE_CONFLICT':
                return self.store.handle(task.run_id, settings=self.settings)
            raise
        try:
            if planner:
                self.planning.directory(self.store.read(task.run_id), task.run_id, 'prepare')
                self.store.update(task.run_id, out_created=True)
            else:
                assert repository is not None
                if self.machine != 'local':
                    self.remote_git(repo, 'fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main', task.base_sha)
                    remote = Git(repo)
                    remote.run = lambda *args, input=None, check=True: self.remote_git(repo, *args, check=check)
                    verify_trust(task, remote, settings=self.settings)
                worktree = self.worktrees.create(task, repo, self.resolve_home(), repository.worktree)
                cwd = worktree; out = worktree + '/.exec'
                self.store.update(task.run_id, worktree_created=True, worktree=worktree, out=out, cwd=cwd, worktree_unverified=False)
                self.ensure_worktree_exclude(worktree)
                self.worktrees.copy_includes(task, repo, worktree, repository.worktree)
                self.exec('mkdir', '-p', '-m', '0700', out)
                self.store.update(task.run_id, out_created=True)
            assert out is not None and cwd is not None
            brief_path = out + '/brief.md'
            self.hc('file', 'write', *self.on_args, brief_path, input=task.brief.encode('utf-8'))
            self.exec('chmod', '0600', brief_path)
            labels = {'role': 'executor', 'brief': brief_path, 'task': task.run_id, **task.labels,
                      'exec.run_id': task.run_id, 'exec.transport': 'hc', 'exec.target': self.target,
                      'executor': 'laptop' if self.target == self.settings.get('laptop_machine') else self.target}
            labels.update({'cwd': cwd} if planner else {'repo': task.repo, 'branch': task.branch, 'worktree': worktree})
            self.store.update(task.run_id, labels=labels)
            # Keep default --parent (orch) and omit --no-notify so the session is
            # visible under orch in Herdr and auto-notifies on blocked/error/exit.
            args = ['run', '--bg', '--json', *self.on_args, '--cwd', cwd,
                    '--name', name, '--outlive-parent']
            for key, value in labels.items():
                args += ['--label', f'{key}={value}']
            if self.store.read(task.run_id)['cancel_requested']:
                self.store.update(task.run_id, 'cancelled')
                return self.store.handle(task.run_id, settings=self.settings)
            if task.harness == 'opencode':
                disabled, reason = self.opencode_permissions(task, cwd)
                self.store.update(task.run_id, send_disabled=disabled, send_disabled_reason=reason)
            harness_cmd = interactive_harness_argv(task, self.resolve_home(), binary=binary,
                claude_additional_dirs=self.settings.get('claude_additional_dirs', []))
            telemetry_env = local_telemetry_environment(self.environ)
            if valid_traceparent(task.traceparent):
                telemetry_env['TRACEPARENT'] = task.traceparent
            if telemetry_env:
                harness_cmd = ['/usr/bin/env', *(f'{key}={value}' for key, value in sorted(telemetry_env.items())), *harness_cmd]
            run_resp = self.hc(*args, '--', *harness_cmd, check=False)
            combined = (run_resp.stderr + b'\n' + run_resp.stdout).decode('utf-8', 'replace').strip()
            if run_resp.returncode != 0:
                if SPAWN_NOT_FOUND_RE.search(combined) or (self.connected() and not self.find_task_terminals(task.run_id)):
                    detail = f"Harness binary '{binary}' could not be launched on {self.machine}: {combined or f'exit {run_resp.returncode}'}"
                    self.store.update(task.run_id, 'failed', outcome='harness_not_found',
                                      error_code='HARNESS_NOT_FOUND', error_detail=detail, terminal=None)
                    raise ExecutorError('HARNESS_NOT_FOUND', detail)
                raise ExecutorError('HC_FAILED')
            try:
                result = json.loads(run_resp.stdout)
                terminal = self.address(result['address'])
            except (ValueError, KeyError, TypeError, ExecutorError):
                if SPAWN_NOT_FOUND_RE.search(combined) or (self.connected() and not self.find_task_terminals(task.run_id)):
                    detail = f"Harness binary '{binary}' did not start a terminal on {self.machine}: {combined or 'missing terminal address'}"
                    self.store.update(task.run_id, 'failed', outcome='harness_not_found',
                                      error_code='HARNESS_NOT_FOUND', error_detail=detail, terminal=None)
                    raise ExecutorError('HARNESS_NOT_FOUND', detail)
                raise
            launch_turn = terminal_turn(result)
            self.store.update(task.run_id, 'running', terminal=terminal,
                              launch_turn=launch_turn if type(launch_turn) is int else 0)
        except ExecutorError as error:
            if error.code == 'HARNESS_NOT_FOUND':
                raise
            if error.code in {'UNTRUSTED_REF', 'DIRTY_WORKTREE', 'HARNESS_NOT_SUPPORTED',
                              'OPENCODE_ASK_PERMISSIONS', 'OPENCODE_PERMISSIONS_UNAVAILABLE', 'OPENCODE_AGENT_NOT_FOUND',
                              'UNSAFE_WORKTREE_PATH', 'WT_WORKTREE_MISMATCH', 'WORKTREE_INCLUDE_INVALID', 'UNSAFE_WORKTREE_INCLUDE',
                              'CWD_NOT_ALLOWED', 'UNSAFE_PLANNER_PATH', 'WORKTREE_ROOT_NOT_IGNORED'}:
                self.store.update(task.run_id, 'failed', error_code=error.code)
                raise
            self.store.update(task.run_id, 'outcome_unknown', **({'error_code': error.code} if error.code == 'WT_FAILED' else {}))
        except (ValueError, KeyError):
            self.store.update(task.run_id, 'outcome_unknown')
        handle = self.store.handle(task.run_id, settings=self.settings)
        if should_prime and self.store.read(task.run_id)['state'] == 'running':
            try:
                self.prime(handle, timeout_s=timeout_s)
            except ExecutorError as error:
                if error.code != 'CANCEL_REQUESTED':
                    raise
                self.store.update(task.run_id, prime_error='CANCEL_REQUESTED')
        return self.store.handle(task.run_id, settings=self.settings)

    def opencode_permissions(self, task, cwd):
        response = self.exec(self.harness_bin('opencode'), 'agent', 'list', cwd=cwd, check=False)
        rules = None
        if response.returncode == 0 and len(response.stdout) <= MAX_REPORT:
            try:
                rules = opencode_permission_rules(response.stdout.decode('utf-8', 'replace'), task.agent)
            except ExecutorError as error:
                if error.code == 'OPENCODE_AGENT_NOT_FOUND':
                    raise
        elif SPAWN_NOT_FOUND_RE.search(response.stderr.decode('utf-8', 'replace')):
            raise ExecutorError('HARNESS_NOT_FOUND')
        if rules is None:
            # Config files cannot prove the built-in effective policy has no asks.
            # A readable configured agent may start, but steering stays disabled.
            found = False
            for path in (absolute_remote(self.resolve_home(), '.config/opencode/opencode.json'), cwd + '/opencode.json'):
                config = self.hc('file', 'read', *self.on_args, path, check=False)
                if config.returncode == 3:
                    continue
                if config.returncode != 0 or len(config.stdout) > MAX_REPORT:
                    raise ExecutorError('OPENCODE_PERMISSIONS_UNAVAILABLE')
                try:
                    value = json.loads(config.stdout)
                except (ValueError, UnicodeDecodeError):
                    raise ExecutorError('OPENCODE_PERMISSIONS_UNAVAILABLE') from None
                if not isinstance(value, dict) or not isinstance(value.get('agent', {}), dict):
                    raise ExecutorError('OPENCODE_PERMISSIONS_UNAVAILABLE')
                agents = value.get('agent', {})
                if task.agent in agents:
                    if not isinstance(agents[task.agent], dict):
                        raise ExecutorError('OPENCODE_PERMISSIONS_UNAVAILABLE')
                    found = True
            if not found or self.settings.get('opencode_require_no_ask') is True:
                raise ExecutorError('OPENCODE_PERMISSIONS_UNAVAILABLE')
            return True, 'opencode_permissions_unverified'
        asks = any(rule['action'] == 'ask' for rule in rules)
        covers_default = any(rule['permission'] == '*' and rule['pattern'] == '*'
                             and rule['action'] in ('allow', 'deny') for rule in rules)
        if self.settings.get('opencode_require_no_ask') is True:
            if asks:
                raise ExecutorError('OPENCODE_ASK_PERMISSIONS')
            if not covers_default:
                raise ExecutorError('OPENCODE_PERMISSIONS_UNAVAILABLE')
        reason = 'opencode_ask_permissions' if asks else 'opencode_permissions_unverified' if not covers_default else None
        return reason is not None, reason

    def _send_text(self, terminal, text, *, idle=False, timeout=None):
        return self.hc('send', *(['--if', 'idle'] if idle else []), '--', terminal, text,
                       check=False, timeout=timeout)

    def prime(self, handle: RunHandle, *, timeout_s: float = 30.0) -> RunState:
        state = self.store.read(handle.run_id)
        self.require_run_target(state)
        # Legacy runs received their positional brief before this field existed.
        if state.get('primed', True):
            raise ExecutorError('ALREADY_PRIMED')
        if state['state'] in TERMINAL or state.get('cleaned'):
            raise ExecutorError('RUN_NOT_RUNNING')
        self.address(state['terminal'])
        timeout_s = prime_timeout(timeout_s)
        lock_path = self.store.root / handle.run_id / '.prime.lock'
        with lock_path.open('a') as lock:
            os.chmod(lock_path, 0o600)
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ExecutorError('PRIME_IN_PROGRESS') from None
            try:
                return self._prime_locked(handle, timeout_s)
            finally:
                fcntl.flock(lock.fileno(), fcntl.LOCK_UN)

    def _prime_locked(self, handle, timeout_s):
        state = self.store.read(handle.run_id)
        self.require_run_target(state)
        if state.get('primed', True):
            raise ExecutorError('ALREADY_PRIMED')
        if state['state'] in TERMINAL or state.get('cleaned'):
            raise ExecutorError('RUN_NOT_RUNNING')
        terminal = self.address(state['terminal'])
        deadline = self.monotonic() + timeout_s
        ready_since = None
        backoff = .5
        task = TaskSpec.from_dict(state['task'])
        def control(*args, check=True):
            return self.hc(*args, check=check, timeout=min(5.0, max(.05, deadline - self.monotonic())))
        while self.monotonic() < deadline:
            if self.store.read(handle.run_id)['cancel_requested']:
                raise ExecutorError('CANCEL_REQUESTED')
            try:
                info = json.loads(control('get', terminal, '--json').stdout)
                if not isinstance(info, dict):
                    raise ExecutorError('HC_FAILED')
                if info.get('state') == 'finished':
                    missing = info.get('exit_code') == 127 or SPAWN_NOT_FOUND_RE.search(str(info.get('error') or ''))
                    code = 'HARNESS_NOT_FOUND' if missing else 'HARNESS_FAILED'
                    self.store.update(handle.run_id, 'failed', primed=False, error_code=code,
                                      outcome='harness_not_found' if missing else None,
                                      error_detail=f"Harness binary '{state.get('harness_bin') or task.harness}' not found on {self.target}" if missing else None)
                    return RunState.FAILED
                if info.get('state') != 'live':
                    raise ExecutorError('HC_FAILED')
                status = info.get('status')
                if not isinstance(status, dict):
                    status = {}
                if status.get('state') == 'blocked':
                    try:
                        response = control('read', '--lines', '0', terminal, check=False)
                        screen = response.stdout.decode('utf-8', 'replace') if response.returncode == 0 else ''
                    except ExecutorError:
                        screen = ''
                    self.record_blocked(handle, terminal, info, screen=screen)
                    return RunState.BLOCKED
                screen = control('read', '--lines', '0', terminal).stdout.decode('utf-8', 'replace')
                if SPAWN_NOT_FOUND_RE.search(screen):
                    self.store.update(handle.run_id, 'failed', primed=False, error_code='HARNESS_NOT_FOUND',
                                      outcome='harness_not_found', error_detail=f"Harness binary '{state.get('harness_bin') or task.harness}' not found on {self.target}")
                    return RunState.FAILED
                kind = detect_opencode_dialog(screen) if task.harness == 'opencode' else detect_screen_prompt(screen)
                if kind is not None:
                    self.record_blocked(handle, terminal, info, screen=screen, kind=kind)
                    return RunState.BLOCKED
                ready = status.get('state') in ('idle', 'done')
                if task.harness == 'opencode':
                    if not opencode_ready(screen):
                        ready_since = None
                        ready = False
                    elif ready_since is None:
                        ready_since = self.monotonic()
                        ready = False
                    else:
                        ready = self.monotonic() - ready_since >= 1.0
                if ready and self.monotonic() < deadline:
                    if self.store.read(handle.run_id)['cancel_requested']:
                        raise ExecutorError('CANCEL_REQUESTED')
                    response = self._send_text(terminal, first_message(task, state['out'], self.orch_address),
                        idle=task.harness != 'opencode' and status.get('state') == 'idle',
                        timeout=min(5.0, max(.05, deadline - self.monotonic())))
                    if response.returncode == 9:
                        try:
                            blocked = control('read', '--lines', '0', terminal, check=False)
                            screen = blocked.stdout.decode('utf-8', 'replace') if blocked.returncode == 0 else ''
                        except ExecutorError:
                            screen = ''
                        self.record_blocked(handle, terminal, info, screen=screen)
                        return RunState.BLOCKED
                    if response.returncode == 0:
                        self.store.update(handle.run_id, 'running', primed=True, primed_at=iso_now(), prime_error=None,
                                          blocked_kind=None, blocked_screen=None)
                        return RunState.RUNNING
                    if response.returncode != 10:
                        self.store.update(handle.run_id, 'outcome_unknown', prime_error='PRIME_DELIVERY_UNKNOWN')
                        return RunState.OUTCOME_UNKNOWN
                    ready_since = None
            except ExecutorError as error:
                if error.code == 'CANCEL_REQUESTED':
                    raise
                self.store.update(handle.run_id, 'outcome_unknown', prime_error=error.code)
                return RunState.OUTCOME_UNKNOWN
            except (ValueError, KeyError, TypeError):
                self.store.update(handle.run_id, 'outcome_unknown', prime_error='HC_FAILED')
                return RunState.OUTCOME_UNKNOWN
            remaining = deadline - self.monotonic()
            if remaining <= 0:
                break
            self.sleep(min(backoff, remaining))
            backoff = min(2.0, backoff * 2)
        self.store.update(handle.run_id, 'running', primed=False, prime_error='PRIME_TIMEOUT', blocked_kind=None, blocked_screen=None)
        return RunState.RUNNING

    def opencode_status(self, handle, state, address, terminal):
        screen = self.hc('read', '--lines', '0', address).stdout.decode('utf-8', 'replace')
        if not state.get('primed', True) and SPAWN_NOT_FOUND_RE.search(screen):
            self.store.update(handle.run_id, 'failed', error_code='HARNESS_NOT_FOUND')
            return RunState.FAILED
        kind = detect_opencode_dialog(screen)
        if kind is not None:
            self.record_blocked(handle, address, terminal, screen=screen, kind=kind)
            return RunState.BLOCKED
        now = self.wall_clock()
        digest = hashlib.sha256(opencode_body(screen).encode('utf-8')).hexdigest()
        changed_at = state.get('last_screen_changed_at')
        if (digest != state.get('last_screen_hash') or type(changed_at) not in (int, float)
                or not math.isfinite(changed_at)):
            changed_at = now
        elapsed = max(0.0, now - changed_at)
        metadata = {'last_screen_hash': digest, 'last_screen_changed_at': changed_at,
                    'stale': elapsed >= self.stale_after_s, 'stale_seconds': elapsed,
                    'terminal': address, 'terminal_name': terminal.get('name') or state.get('name'),
                    'blocked_kind': None, 'blocked_screen': None}
        if state.get('primed', True) and state.get('reported') and self.report_exists(state['out']):
            self.store.update(handle.run_id, 'succeeded', **metadata)
            return RunState.SUCCEEDED
        self.store.update(handle.run_id, 'running', **metadata)
        return RunState.RUNNING

    def address(self, address):
        pattern = r't[0-9a-z]+' if self.machine == 'local' else r'(?:' + re.escape(self.machine) + r'/)?t[0-9a-z]+'
        if not isinstance(address, str) or not re.fullmatch(pattern, address):
            raise ExecutorError('INVALID_TERMINAL')
        return address if self.machine == 'local' or '/' in address else f'{self.machine}/{address}'

    def report_exists(self, out: str) -> bool:
        response = self.hc('file', 'read', *self.on_args, out + '/report.md', '--limit', '1', check=False)
        if response.returncode == 0:
            return True
        if response.returncode == 3:
            return False
        raise ExecutorError('HC_FAILED')

    def read_report(self, path: str) -> bytes:
        response = self.hc('file', 'read', *self.on_args, path, check=False)
        if response.returncode == 3:
            raise ExecutorError('REPORT_MISSING')
        if response.returncode:
            raise ExecutorError('HC_FAILED')
        if len(response.stdout) > MAX_REPORT:
            raise ExecutorError('ARTIFACT_TOO_LARGE')
        return response.stdout

    def attach_target(self, handle: RunHandle) -> dict | None:
        state = self.store.read(handle.run_id)
        self.require_run_target(state)
        if not state.get('terminal') or state.get('cleaned'):
            return None
        return {'kind': 'hc', 'address': self.address(state['terminal'])}

    def record_blocked(self, handle, terminal, info, *, screen=None, kind=None):
        if screen is None:
            try:
                response = self.hc('read', '--lines', '0', terminal, check=False)
                screen = response.stdout.decode('utf-8', 'replace') if response.returncode == 0 else ''
            except ExecutorError:
                screen = ''
        state = self.store.read(handle.run_id)
        self.require_run_target(state)
        status = info.get('status')
        if not isinstance(status, dict):
            status = {}
        self.store.update(handle.run_id, 'blocked' if state['state'] not in TERMINAL else None,
                          terminal=terminal, terminal_name=info.get('name') or state.get('name'),
                          agent_status='blocked', blocked_kind=kind or status.get('kind') or status.get('blocked_kind')
                          or detect_screen_prompt(screen), blocked_screen=screen_excerpt(screen))

    def send(self, handle: RunHandle, text: str) -> None:
        state = self.store.read(handle.run_id)
        self.require_run_target(state)
        if state['state'] == 'blocked':
            raise ExecutorError('RUN_BLOCKED')
        if not state.get('primed', True):
            raise ExecutorError('NOT_PRIMED')
        if state.get('send_disabled'):
            raise ExecutorError('SEND_DISABLED', state.get('send_disabled_reason') or '')
        if state['task']['harness'] not in ('claude', 'codex', 'opencode'):
            raise ExecutorError('HARNESS_NOT_SUPPORTED')
        if not isinstance(text, str) or not text.strip():
            raise ExecutorError('INVALID_MESSAGE')
        if state.get('cleaned'):
            raise ExecutorError('RUN_NOT_RUNNING')
        terminal = self.address(state['terminal'])
        try:
            info = json.loads(self.hc('get', terminal, '--json').stdout)
        except (ValueError, TypeError):
            raise ExecutorError('HC_FAILED') from None
        if not isinstance(info, dict):
            raise ExecutorError('HC_FAILED')
        if info.get('state') != 'live':
            raise ExecutorError('RUN_NOT_RUNNING')
        status = info.get('status')
        if not isinstance(status, dict):
            status = {}
        status_state = status.get('state')
        if status_state == 'blocked':
            self.record_blocked(handle, terminal, info)
            raise ExecutorError('RUN_BLOCKED')
        if status_state not in ('idle', 'done', None):
            raise ExecutorError('SESSION_NOT_IDLE')
        # Trust/startup prompts may precede the first OSC status update.
        screen = self.hc('read', '--lines', '0', terminal).stdout.decode('utf-8', 'replace')
        kind = detect_opencode_dialog(screen) if state['task']['harness'] == 'opencode' else detect_screen_prompt(screen)
        if kind is not None:
            self.record_blocked(handle, terminal, info, screen=screen, kind=kind)
            raise ExecutorError('RUN_BLOCKED')
        non_osc = state['task']['harness'] == 'opencode'
        if (non_osc and not opencode_ready(screen)) or (not non_osc and status_state is None):
            raise ExecutorError('SESSION_NOT_IDLE')
        response = self._send_text(terminal, text, idle=not non_osc and status_state == 'idle')
        if response.returncode == 9:
            self.record_blocked(handle, terminal, info)
            raise ExecutorError('RUN_BLOCKED')
        if response.returncode == 10:
            raise ExecutorError('SESSION_NOT_IDLE')
        if response.returncode:
            raise ExecutorError('HC_FAILED')

    def mark_reported(self, handle: RunHandle, message: str | None = None):
        state = self.store.read(handle.run_id)
        self.require_run_target(state)
        self.store.update(handle.run_id, reported=True, turn_advanced=True, report_message=message)

    def blocked_prompt(self, handle: RunHandle):
        state = self.store.read(handle.run_id)
        self.require_run_target(state)
        if state['state'] != 'blocked':
            return None
        return {
            'terminal': state['terminal'],
            'name': state.get('terminal_name') or state.get('name'),
            'kind': state.get('blocked_kind'),
            'screen': screen_excerpt(state.get('blocked_screen') or ''),
        }

    def status(self, handle, *, terminals_snapshot=None, machines_snapshot=None):
        state = self.store.read(handle.run_id)
        self.require_run_target(state)
        if state['state'] in TERMINAL or state['state'] == 'queued':
            return RunState(state['state'])
        try:
            if not self.connected(terminals_snapshot=terminals_snapshot, machines_snapshot=machines_snapshot):
                self.store.update(handle.run_id, 'outcome_unknown')
                return RunState.OUTCOME_UNKNOWN
            matches = self.find_task_terminals(handle.run_id, terminals_snapshot=terminals_snapshot)
            if len(matches) != 1:
                self.store.update(handle.run_id, 'outcome_unknown')
                return RunState.OUTCOME_UNKNOWN
            address = self.address(matches[0]['address'])
            terminal = json.loads(self.hc('get', address, '--json').stdout)
            term_state = terminal.get('state')
            term_name = terminal.get('name') or state.get('name')
            binary = state.get('harness_bin') or state['task']['harness']
            if term_state == 'live':
                agent_status = terminal.get('status') if isinstance(terminal.get('status'), dict) else {}
                status_state = agent_status.get('state')
                if status_state == 'blocked':
                    # Non-scrolling read; orch surfaces this to the operator and never answers prompts.
                    screen = clean_report(self.hc('read', '--lines', '0', address).stdout.decode('utf-8', 'replace'))
                    kind = agent_status.get('kind') or agent_status.get('blocked_kind')
                    self.store.update(handle.run_id, 'blocked', terminal=address, terminal_name=term_name,
                                      agent_status='blocked', blocked_kind=kind, blocked_screen=screen_excerpt(screen))
                    return RunState.BLOCKED
                if state['task']['harness'] == 'opencode':
                    return self.opencode_status(handle, state, address, terminal)
                if status_state == 'working':
                    self.store.update(handle.run_id, 'running', terminal=address, terminal_name=term_name,
                                      agent_status='working', turn_advanced=True,
                                      blocked_kind=None, blocked_screen=None, agent_error=False)
                    return RunState.RUNNING
                turn = terminal_turn(terminal)
                advanced = bool(
                    status_state == 'done'
                    or state.get('turn_advanced')
                    or state.get('reported')
                    or (type(turn) is int and turn > state.get('launch_turn', 0))
                )
                if status_state is None or not advanced:
                    # Pre-first-turn launch errors (command not found) or modal dialogs
                    # (trust/directory prompts) can appear while hc get reports status
                    # null or idle at turn 0; inspect screen non-scrolling.
                    screen = clean_report(self.hc('read', '--lines', '0', address).stdout.decode('utf-8', 'replace'))
                    if status_state in (None, 'error') and not advanced and SPAWN_NOT_FOUND_RE.search(screen):
                        detail = f"Harness binary '{binary}' not found on {self.machine}"
                        self.store.update(handle.run_id, 'failed', terminal=address, terminal_name=term_name,
                                          agent_status=status_state, outcome='harness_not_found',
                                          error_code='HARNESS_NOT_FOUND', error_detail=detail,
                                          blocked_kind=None, blocked_screen=None)
                        return RunState.FAILED
                    prompt_kind = detect_screen_prompt(screen)
                    if prompt_kind is not None:
                        self.store.update(handle.run_id, 'blocked', terminal=address, terminal_name=term_name,
                                          agent_status=status_state, blocked_kind=prompt_kind, blocked_screen=screen_excerpt(screen))
                        return RunState.BLOCKED
                if status_state in ('done', 'idle'):
                    if advanced and state.get('primed', True) and self.report_exists(state['out']):
                        self.store.update(handle.run_id, 'succeeded', terminal=address, terminal_name=term_name,
                                          agent_status=status_state, turn_advanced=True,
                                          blocked_kind=None, blocked_screen=None, error_code=None)
                        return RunState.SUCCEEDED
                    self.store.update(handle.run_id, 'running', terminal=address, terminal_name=term_name,
                                      agent_status=status_state, turn_advanced=advanced,
                                      blocked_kind=None, blocked_screen=None)
                    return RunState.RUNNING
                if status_state == 'error':
                    screen = clean_report(self.hc('read', '--lines', '0', address).stdout.decode('utf-8', 'replace'))
                    self.store.update(handle.run_id, 'running', terminal=address, terminal_name=term_name,
                                      agent_status='error', blocked_kind=None, blocked_screen=None,
                                      agent_error=True, last_screen=screen_excerpt(screen))
                    return RunState.RUNNING
                if state.get('reported') and state.get('primed', True) and self.report_exists(state['out']):
                    self.store.update(handle.run_id, 'succeeded', terminal=address, terminal_name=term_name,
                                      agent_status=status_state, blocked_kind=None, blocked_screen=None, error_code=None)
                    return RunState.SUCCEEDED
                self.store.update(handle.run_id, 'running', terminal=address, terminal_name=term_name,
                                  agent_status=status_state, blocked_kind=None, blocked_screen=None)
                return RunState.RUNNING
            if term_state != 'finished':
                self.store.update(handle.run_id, 'outcome_unknown')
                return RunState.OUTCOME_UNKNOWN
            exit_code = terminal.get('exit_code')
            outcome = None
            error_detail = None
            if state['cancel_requested']:
                final, error_code = 'cancelled', None
            elif exit_code == 0 and self.report_exists(state['out']):
                final, error_code = 'succeeded', None
            else:
                final = 'failed'
                if exit_code == 0:
                    error_code = 'REPORT_MISSING'
                else:
                    screen_resp = self.hc('read', '--lines', '0', address, check=False)
                    screen = clean_report(screen_resp.stdout.decode('utf-8', 'replace')) if screen_resp.returncode == 0 else ''
                    err_text = str(terminal.get('error', ''))
                    if exit_code == 127 or SPAWN_NOT_FOUND_RE.search(screen) or SPAWN_NOT_FOUND_RE.search(err_text):
                        error_code = 'HARNESS_NOT_FOUND'
                        outcome = 'harness_not_found'
                        error_detail = f"Harness binary '{binary}' not found on {self.machine}"
                    else:
                        error_code = 'HARNESS_FAILED'
            self.store.update(handle.run_id, final, terminal=address, terminal_name=term_name,
                              agent_status=None, exit_code=exit_code, error_code=error_code,
                              outcome=outcome, error_detail=error_detail,
                              blocked_kind=None, blocked_screen=None)
            return RunState(final)
        except (ExecutorError, ValueError, KeyError, TypeError):
            self.store.update(handle.run_id, 'outcome_unknown')
            return RunState.OUTCOME_UNKNOWN

    def stream(self, handle):
        for event in self._stream_events(handle):
            yield executor_event(handle.run_id, 'hc', event)

    def _stream_events(self, handle):
        previous = None
        previous_blocked = None
        backoff = 5.0
        prev_wait_nonzero = False
        while True:
            state = self.status(handle)
            if state == RunState.OUTCOME_UNKNOWN or state.value in TERMINAL or state == RunState.QUEUED:
                stored = self.store.read(handle.run_id)
                event = {'type': 'state', 'run_id': handle.run_id, 'state': state.value}
                if stored.get('outcome'):
                    event['outcome'] = stored['outcome']
                if stored.get('error_detail'):
                    event['error_detail'] = stored['error_detail']
                yield event
                return
            stored = self.store.read(handle.run_id)
            terminal = stored['terminal']
            agent_status = stored.get('agent_status')
            try:
                if state == RunState.BLOCKED:
                    prev_wait_nonzero = False
                    event = {
                        'type': 'blocked',
                        'run_id': handle.run_id,
                        'terminal': terminal,
                        'name': stored.get('terminal_name') or stored.get('name'),
                        'kind': stored.get('blocked_kind'),
                        'screen': screen_excerpt(stored.get('blocked_screen') or ''),
                    }
                    if event != previous_blocked:
                        yield event
                        previous_blocked = event
                    self.sleep(backoff)
                    backoff = min(backoff * 2, 30.0)
                    continue
                previous_blocked = None
                text = clean_report(self.hc('read', '--lines', '0', terminal).stdout.decode('utf-8', 'replace'))
                if text != previous:
                    yield {'type': 'snapshot', 'run_id': handle.run_id, 'text': text}
                    previous = text
                if agent_status == 'working':
                    # hc wait returns the program's exit code (9 = blocked, 11 = finished,
                    # 124 = timeout, or non-zero program exit); never check=True.
                    wait_resp = self.hc('wait', '--json', '--timeout', '30', terminal, check=False)
                    if wait_resp.returncode in (0, 9, 3, 11, 124):
                        backoff = 5.0
                        prev_wait_nonzero = False
                    else:
                        if prev_wait_nonzero:
                            self.sleep(backoff)
                            backoff = min(backoff * 2, 30.0)
                        prev_wait_nonzero = True
                else:
                    # Session is idle/done/error/unknown; back off instead of polling hc wait.
                    prev_wait_nonzero = False
                    self.sleep(backoff)
                    backoff = min(backoff * 2, 30.0)
            except ExecutorError:
                self.store.update(handle.run_id, 'outcome_unknown')
                yield {'type': 'state', 'run_id': handle.run_id, 'state': 'outcome_unknown'}
                return

    def cancel(self, handle):
        state = self.store.read(handle.run_id)
        self.require_run_target(state)
        if state['state'] in TERMINAL:
            return
        if state['state'] == 'queued':
            self.store.update(handle.run_id, 'cancelled', cancel_requested=True)
            return
        self.store.update(handle.run_id, cancel_requested=True)
        current = self.status(handle)
        if current in (RunState.RUNNING, RunState.BLOCKED):
            self.hc('kill', self.address(self.store.handle(handle.run_id, settings=self.settings).terminal))
        elif current.value not in TERMINAL:
            self.store.update(handle.run_id, 'outcome_unknown')

    def collect(self, handle):
        if self.status(handle).value not in TERMINAL:
            raise ExecutorError('RUN_NOT_FINISHED')
        state = self.store.read(handle.run_id)
        self.require_run_target(state)
        task = state['task']
        planner = task.get('no_worktree') is True
        base_sha = task.get('base_sha')
        if planner:
            if not state.get('out_created'):
                raise ExecutorError('REPORT_MISSING')
            raw_report = self.planning.read_report(state, handle.run_id)
            head_sha = diff_stat = None
        else:
            worktree = state['worktree']
            raw_report = self.read_report(state['out'] + '/report.md')
            head_sha = self.remote_git(worktree, 'rev-parse', 'HEAD').stdout.decode().strip()
            if not hex_value(head_sha, 40):
                raise ExecutorError('INVALID_HEAD')
            diff_stat = self.remote_git(worktree, 'diff', '--stat', f'{base_sha}..HEAD').stdout.decode('utf-8', 'replace').strip()
        cleaned = clean_report(raw_report.decode('utf-8', 'replace'))
        result = RunResult(
            run_id=handle.run_id,
            status=state['state'],
            exit_code=state.get('exit_code'),
            base_sha=base_sha,
            head_sha=head_sha,
            patch_sha256=None,
            patch_bytes=None,
            report_path='report.md',
            patch_path=None,
            usage=None,
            error_code=state.get('error_code'),
            retry_after_s=None,
            started_at=state.get('started_at') or iso_now(),
            finished_at=iso_now(),
            diff_stat=diff_stat,
        )
        # Keep terminal, worktree, and branch open for walkthrough in the Herdr Changes panel.
        for directory in (self.store.root / handle.run_id, self.handoff / handle.run_id):
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
            private_write(directory / 'report.md', cleaned.encode('utf-8'))
            atomic_json(directory / 'result.json', result.to_dict())
        self.store.update(handle.run_id, collected=True, head_sha=head_sha, diff_stat=diff_stat)
        return result

    def cleanup(self, handle, *, dismiss_failed=False):
        self.store.read(handle.run_id)  # Validate the UUID before building a local path.
        lock_path = self.store.root / handle.run_id / '.prime.lock'
        try:
            lock = lock_path.open('r+')
        except FileNotFoundError:
            return self._cleanup_run(handle, dismiss_failed=dismiss_failed)
        with lock:
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ExecutorError('PRIME_IN_PROGRESS') from None
            try:
                self._cleanup_run(handle, dismiss_failed=dismiss_failed)
                lock_path.unlink(missing_ok=True)
            finally:
                fcntl.flock(lock.fileno(), fcntl.LOCK_UN)

    def _cleanup_run(self, handle, *, dismiss_failed=False):
        state = self.store.read(handle.run_id)
        self.require_run_target(state)
        no_terminal_unknown = state['state'] == 'outcome_unknown' and not state.get('terminal')
        if state['state'] not in TERMINAL and not no_terminal_unknown:
            raise ExecutorError('RUN_NOT_FINISHED')
        if state['state'] != 'succeeded' and not dismiss_failed:
            raise ExecutorError('KEEP_FAILED_WORKTREE')
        if state['state'] == 'succeeded' and not state['collected']:
            raise ExecutorError('COLLECT_FIRST')
        if state.get('cleaned'):
            return
        worktree_created = state.get('worktree_created', bool(state.get('worktree')))
        branch = state['task'].get('branch')
        if state.get('worktree_unverified'):
            raise ExecutorError('WORKTREE_UNVERIFIED')
        planner = state['task'].get('no_worktree') is True
        if planner and state.get('out_created'):
            self.planning.directory(state, handle.run_id, 'check')
        elif worktree_created:
            self.worktrees.check_cleanup(state)
        terminal = state.get('terminal')
        if not terminal and no_terminal_unknown:
            # If a launch drop actually created a terminal, kill/rm it before
            # removing the worktree; if none exists, proceed cleanly.
            matches = self.find_task_terminals(handle.run_id)
            if len(matches) > 1:
                raise ExecutorError('AMBIGUOUS_TERMINAL')
            if len(matches) == 1:
                terminal = self.address(matches[0]['address'])
        if terminal:
            terminal = self.address(terminal)
            info_resp = self.hc('get', terminal, '--json', check=False)
            if info_resp.returncode == 0:
                info = json.loads(info_resp.stdout)
                if info.get('state') == 'live':
                    kill_resp = self.hc('kill', terminal, check=False)
                    if kill_resp.returncode not in (0, 3, 11):
                        raise ExecutorError('HC_FAILED')
                    confirm = self.hc('get', terminal, '--json', check=False)
                    if confirm.returncode == 0 and json.loads(confirm.stdout).get('state') == 'live':
                        self.hc('wait', '--json', '--timeout', '30', terminal, check=False)
                        confirm = self.hc('get', terminal, '--json', check=False)
                        if confirm.returncode == 0 and json.loads(confirm.stdout).get('state') == 'live':
                            raise ExecutorError('TERMINAL_STILL_LIVE')
                    elif confirm.returncode not in (0, 3):
                        raise ExecutorError('HC_FAILED')
            elif info_resp.returncode != 3:
                raise ExecutorError('HC_FAILED')
            if self.hc('rm', terminal, check=False).returncode not in (0, 3):
                raise ExecutorError('HC_FAILED')
        if planner and state.get('out_created'):
            self.planning.directory(state, handle.run_id, 'remove')
        elif worktree_created:
            self.worktrees.remove(state['repo_path'], state['worktree'], branch)
        self.store.update(handle.run_id, cleaned=True)


class LaptopTransport(HcTransport):
    """Backward-compatible named laptop transport, independent of default_target."""
    def __init__(self, repositories, *, machine=None, settings=None, **kwargs):
        settings = validate_executor_settings(settings) if settings is not None else load_executor_settings()
        target = machine if machine is not None else settings.get('laptop_machine')
        if not isinstance(target, str) or target in ('local', 'cloud') or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', target):
            raise ExecutorError('LAPTOP_MACHINE_REQUIRED')
        super().__init__(repositories, target=target, settings=settings, **kwargs)


class ExecutorRouter:
    def __init__(self, repositories, laptop=None, cloud=None, command=subprocess.run, settings=None, *, environ=None,
                 hc_factory=None):
        self.settings = validate_executor_settings(settings) if settings is not None else load_executor_settings()
        self.repositories = repositories
        self.laptop = laptop
        self.cloud = cloud or CloudTransport()
        self.command = command
        self.environ = os.environ if environ is None else environ
        self.hc_factory = hc_factory
        self.hc_transports = {}
        if laptop is not None:
            target = laptop.target if isinstance(laptop, HcTransport) else (self.settings.get('laptop_machine') or 'local')
            self.hc_transports[target] = laptop

    def hc_transport(self, target):
        if not isinstance(target, str) or target == 'cloud' or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', target):
            raise ExecutorError('INVALID_TARGET')
        if target not in self.hc_transports:
            if self.hc_factory is not None:
                transport = self.hc_factory(target)
            else:
                options = {'command': self.command, 'environ': self.environ}
                if isinstance(self.laptop, HcTransport):
                    options = {'state_root': self.laptop.store.root, 'handoff_root': self.laptop.handoff,
                               'hc_bin': self.laptop.hc_bin, 'exec_timeout_s': self.laptop.exec_timeout_s,
                               'sleep': self.laptop.sleep, 'harness_bins': self.laptop.harness_bins,
                               'command': self.laptop.command, 'environ': self.laptop.environ,
                               'auto_prime': self.laptop.auto_prime, 'prime_timeout_s': self.laptop.prime_timeout_s,
                               'monotonic': self.laptop.monotonic, 'wall_clock': self.laptop.wall_clock}
                transport = HcTransport(self.repositories, target=target, settings=self.settings, **options)
            self.hc_transports[target] = transport
        return self.hc_transports[target]

    def start(self, task):
        task = TaskSpec.from_dict(task.to_dict())
        # Valid env TRACEPARENT takes precedence over caller-supplied traceparent and correlation_id.
        parent = self.environ.get('TRACEPARENT')
        if valid_traceparent(parent):
            task = dataclasses.replace(task, traceparent=parent, correlation_id=parent.split('-')[1])
        if task.no_worktree:
            target = task.target or self.settings.get('default_target') or self.settings.get('laptop_machine') or 'local'
            if target == 'cloud':
                raise ExecutorError('CLOUD_WORKTREE_REQUIRED')
            return self.hc_transport(target).start(task)
        if task.target == 'cloud':
            return self.cloud.start(task)
        try:
            if task.repo not in self.repositories:
                raise ExecutorError('UNTRUSTED_REF')
            verify_trust(task, Git(self.repositories[task.repo].mini_path, self.command),
                         fresh=True, require_clean=True, settings=self.settings)
        except ExecutorError as error:
            if error.code not in {'UNTRUSTED_REF', 'DIRTY_WORKTREE'} or task.target is not None:
                raise
            detail = ('Trusted controller checkout has uncommitted changes; automatic routing selected cloud.'
                      if error.code == 'DIRTY_WORKTREE' else 'The reference failed the local trust check; automatic routing selected cloud.')
            if error.code == 'DIRTY_WORKTREE':
                logging.getLogger(__name__).warning('Run %s routed to cloud: DIRTY_WORKTREE. %s', task.run_id, detail)
            handle = self.cloud.start(task)
            if isinstance(self.cloud, CloudTransport):
                self.cloud.store.update(handle.run_id, routing_reason=error.code, routing_detail=detail)
            return handle
        target = task.target or self.settings.get('default_target') or self.settings.get('laptop_machine') or 'local'
        if target == 'cloud':
            return self.cloud.start(task)
        return self.hc_transport(target).start(task)
