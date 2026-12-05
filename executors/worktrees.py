"""Operator-selected worktree layouts; no repository hooks or bootstrap scripts."""
from __future__ import annotations

import dataclasses
import inspect
import json
from pathlib import PurePosixPath
import re
import uuid

from .exec_runner import ExecutorError


def absolute_path(value):
    if (not isinstance(value, str) or not value.startswith('/') or value.endswith('/')
            or any(char in value for char in '\0\n\r~') or '..' in PurePosixPath(value).parts):
        raise ExecutorError('INVALID_REMOTE_PATH')
    return str(PurePosixPath(value))


def validate_wt_bin(value):
    if value is None or value == '':
        return None
    try:
        return absolute_path(value)
    except ExecutorError:
        raise ExecutorError('INVALID_WT_BINARY') from None


@dataclasses.dataclass(frozen=True)
class WorktreePolicy:
    mode: str = 'git'
    copy_includes: bool = False

    def __post_init__(self):
        if self.mode not in ('git', 'claude-dir', 'wt') or type(self.copy_includes) is not bool:
            raise ExecutorError('INVALID_WORKTREE_POLICY')
        if self.copy_includes and self.mode != 'claude-dir':
            raise ExecutorError('INVALID_WORKTREE_POLICY')

    @classmethod
    def from_value(cls, value=None):
        if isinstance(value, cls):
            return value
        if value is None:
            return cls()
        if not isinstance(value, dict) or set(value) - {'mode', 'copy_includes'}:
            raise ExecutorError('INVALID_WORKTREE_POLICY')
        return cls(**value)


def checked_worktree_path(anchor, relative_root, path, expected=None):
    """Self-contained so this exact implementation can also run on the target."""
    from pathlib import Path, PurePosixPath
    if (not isinstance(path, str) or not path.startswith('/') or any(char in path for char in '\0\n\r~')
            or '..' in PurePosixPath(path).parts):
        raise ValueError('Unsafe worktree path')
    base = Path(anchor).resolve()
    root = base / relative_root
    candidate = Path(path)
    resolved = candidate.resolve()
    if resolved == root or not resolved.is_relative_to(root):
        raise ValueError('Worktree escapes its configured root')
    lexical_root = Path(anchor) / relative_root
    current = candidate
    while current not in (root, lexical_root) and current != current.parent:
        if current.is_symlink():
            raise ValueError('Symlink in worktree path')
        current = current.parent
    if root.is_symlink() or lexical_root.is_symlink():
        raise ValueError('Symlink in worktree root')
    if expected is not None and resolved != Path(expected).resolve():
        raise ValueError('Worktree differs from its configured layout')
    return str(resolved)


def copy_worktree_includes(repo, worktree, names):
    """Copy only bounded literal includes; reject links, escapes and overwrites."""
    import os
    import subprocess
    from pathlib import Path, PurePosixPath
    source_root = Path(repo).resolve(strict=True)
    target_root = Path(worktree).resolve(strict=True)
    if target_root != Path(worktree):
        raise ValueError('Worktree target must remain canonical')
    pairs = []
    seen = set()
    total = 0
    for name in names:
        if (not isinstance(name, str) or not name or PurePosixPath(name).is_absolute()
                or any(char in name for char in '\0\n\r~*?[]!') or '..' in PurePosixPath(name).parts
                or any(part.lower() in ('.git', '.exec') for part in PurePosixPath(name).parts)
                or str(PurePosixPath(name)) == '.'):
            raise ValueError('Unsafe include name')
        source = source_root / name
        if source.is_symlink() or not source.exists():
            raise ValueError('Missing or linked include')
        paths = [source]
        if source.is_dir():
            paths = []
            for directory, directories, files in os.walk(source, followlinks=False):
                if any((Path(directory) / entry).is_symlink() for entry in directories):
                    raise ValueError('Linked include directory')
                paths.extend(Path(directory) / entry for entry in files)
                if len(paths) > 256:
                    raise ValueError('Too many include files')
        for path in paths:
            relative = path.relative_to(source_root)
            if any(part.lower() in ('.git', '.exec') for part in relative.parts):
                raise ValueError('Reserved include path')
            target = target_root / relative
            for root, child in ((source_root, path), (target_root, target)):
                current = child
                while current != root:
                    if current.is_symlink():
                        raise ValueError('Linked include component')
                    current = current.parent
                if not child.resolve().is_relative_to(root):
                    raise ValueError('Escaping include')
            if not path.is_file() or target.exists():
                raise ValueError('Include is not a regular new file')
            if relative in seen:
                continue
            seen.add(relative)
            try:
                ignored = subprocess.run(['git', '--no-pager', '-c', 'core.hooksPath=/dev/null',
                    '-c', 'core.fsmonitor=', '-c', 'diff.external=', '-c', 'core.attributesFile=/dev/null',
                    '-C', str(target_root), 'check-ignore', '-q', '--', relative.as_posix()],
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False, timeout=15)
            except (OSError, subprocess.SubprocessError):
                raise ValueError('Cannot verify include ignore status') from None
            if ignored.returncode != 0:
                raise ValueError('Include is not gitignored in the worktree')
            total += path.stat().st_size
            pairs.append((path, target))
            if total > 5 * 1024 * 1024 or len(pairs) > 256:
                raise ValueError('Include limit exceeded')
    copied = 0
    for source, target in pairs:
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        # Exclusive creation refuses an existing file or symlink at the leaf.
        descriptor = os.open(source, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(descriptor, 'rb') as incoming, target.open('xb') as outgoing:
            os.chmod(target, 0o700 if source.stat().st_mode & 0o100 else 0o600)
            while True:
                chunk = incoming.read(min(65536, 5 * 1024 * 1024 - copied + 1))
                if not chunk:
                    break
                copied += len(chunk)
                if copied > 5 * 1024 * 1024:
                    raise ValueError('Include grew beyond the byte limit')
                outgoing.write(chunk)


def remote_helper(function):
    # Only checked-in executor code is sent; paths/data travel as a JSON argument.
    return (inspect.getsource(function) + '\nimport json, sys\n'
            + 'print(json.dumps(' + function.__name__ + '(*json.loads(sys.argv[1]))))\n')


class WorktreeManager:
    def __init__(self, transport):
        self.transport = transport

    @staticmethod
    def branch(branch):
        if not isinstance(branch, str) or not branch.startswith('exec/'):
            raise ExecutorError('REFUSE_NON_EXEC_BRANCH')
        try:
            if str(uuid.UUID(branch[5:])) != branch[5:]:
                raise ValueError()
        except (ValueError, TypeError, AttributeError):
            raise ExecutorError('REFUSE_NON_EXEC_BRANCH') from None
        return branch

    def path(self, repo_name, branch, repo, home, policy):
        self.branch(branch)
        repo = absolute_path(repo); home = absolute_path(home)
        if policy.mode == 'wt':
            if validate_wt_bin(self.transport.settings.get('wt_bin')) is None:
                raise ExecutorError('WT_BINARY_REQUIRED')
            return None
        path = (PurePosixPath(repo) / '.claude/worktrees' / branch.replace('/', '-') if policy.mode == 'claude-dir'
                else PurePosixPath(home) / '.worktrees' / repo_name / branch)
        return absolute_path(str(path))

    def checked_path(self, path, repo, home, policy, *, expected=None):
        anchor, relative = (repo, '.claude/worktrees') if policy.mode == 'claude-dir' else (home, '.worktrees')
        response = self.transport.exec('python3', '-I', '-c', remote_helper(checked_worktree_path),
            json.dumps([anchor, relative, path, expected]), cwd=repo, check=False)
        try:
            if response.returncode:
                raise ValueError()
            return absolute_path(json.loads(response.stdout))
        except (ExecutorError, ValueError, TypeError, UnicodeDecodeError):
            raise ExecutorError('UNSAFE_WORKTREE_PATH') from None

    def create(self, task, repo, home, policy):
        if task.repo is None or task.base_sha is None or task.branch is None:
            raise ExecutorError('WORKTREE_REQUIRED')
        planned = self.path(task.repo, task.branch, repo, home, policy)
        if policy.mode == 'wt':
            binary = validate_wt_bin(self.transport.settings.get('wt_bin'))
            # Child Git processes keep the same hook/fsmonitor restrictions.
            config = ['core.hooksPath=/dev/null', 'core.fsmonitor=', 'diff.external=', 'core.attributesFile=/dev/null']
            env = ['/usr/bin/env', '-u', 'GIT_DIR', '-u', 'GIT_WORK_TREE', '-u', 'GIT_INDEX_FILE',
                   '-u', 'GIT_COMMON_DIR', '-u', 'GIT_OBJECT_DIRECTORY', '-u', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
                   '-u', 'GIT_NAMESPACE', '-u', 'GIT_CONFIG', '-u', 'GIT_CONFIG_PARAMETERS', f'GIT_CONFIG_COUNT={len(config)}']
            for i, entry in enumerate(config):
                key, value = entry.split('=', 1)
                env += [f'GIT_CONFIG_KEY_{i}={key}', f'GIT_CONFIG_VALUE_{i}={value}']
            # Persist only at the mutation boundary; failed trust checks create nothing.
            self.transport.store.update(task.run_id, worktree_unverified=True)
            response = self.transport.exec(*env, binary, 'new', task.branch, '--base', task.base_sha,
                                           '--cwd', repo, cwd=repo, check=False)
            if response.returncode:
                raise ExecutorError('WT_FAILED')
            try:
                candidate = response.stdout.decode('utf-8').strip()
            except UnicodeDecodeError:
                raise ExecutorError('UNSAFE_WORKTREE_PATH') from None
            path = self.checked_path(candidate, repo, home, policy)
            head = self.transport.remote_git(path, 'rev-parse', 'HEAD').stdout.decode().strip()
            branch = self.transport.remote_git(path, 'branch', '--show-current').stdout.decode().strip()
            if head != task.base_sha or branch != task.branch:
                raise ExecutorError('WT_WORKTREE_MISMATCH')
            self.check_repository(repo, path)
            return path
        if policy.mode == 'claude-dir':
            ignored = self.transport.remote_git(repo, 'check-ignore', '-q', '--', '.claude/worktrees/', check=False)
            if ignored.returncode == 1:
                raise ExecutorError('WORKTREE_ROOT_NOT_IGNORED')
            if ignored.returncode:
                raise ExecutorError('GIT_FAILED')
        path = self.checked_path(planned, repo, home, policy, expected=planned)
        self.transport.remote_git(repo, 'worktree', 'add', '-b', task.branch, path, task.base_sha)
        return path

    def check_repository(self, repo, worktree):
        top = self.transport.remote_git(worktree, 'rev-parse', '--show-toplevel').stdout.decode().strip()
        source_common = self.transport.remote_git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout.decode().strip()
        target_common = self.transport.remote_git(worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout.decode().strip()
        if top != worktree or not source_common or source_common != target_common:
            raise ExecutorError('WT_WORKTREE_MISMATCH')

    def ensure_exclude(self, worktree):
        exclude = self.transport.remote_git(worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude').stdout.decode().strip()
        absolute_path(exclude)
        response = self.transport.hc('file', 'read', *self.transport.on_args, exclude, check=False)
        if response.returncode not in (0, 3):
            raise ExecutorError('HC_FAILED')
        existing = response.stdout.decode('utf-8', 'replace') if response.returncode == 0 else ''
        if any(line.strip() in ('/.exec/', '.exec/') for line in existing.splitlines()):
            return
        prefix = existing if not existing or existing.endswith('\n') else existing + '\n'
        self.transport.hc('file', 'write', *self.transport.on_args, exclude, input=(prefix + '/.exec/\n').encode())

    def copy_includes(self, task, repo, worktree, policy):
        if not policy.copy_includes:
            return
        if task.base_sha is None:
            raise ExecutorError('WORKTREE_REQUIRED')
        response = self.transport.remote_git(repo, 'show', task.base_sha + ':.worktreeinclude', check=False)
        if response.returncode or len(response.stdout) > 65536:
            raise ExecutorError('WORKTREE_INCLUDE_INVALID')
        try:
            names = [line.strip() for line in response.stdout.decode('utf-8').splitlines()
                     if line.strip() and not line.lstrip().startswith('#')]
        except UnicodeDecodeError:
            raise ExecutorError('WORKTREE_INCLUDE_INVALID') from None
        response = self.transport.exec('python3', '-I', '-c', remote_helper(copy_worktree_includes),
            json.dumps([repo, worktree, names]), cwd=repo, check=False)
        if response.returncode:
            raise ExecutorError('UNSAFE_WORKTREE_INCLUDE')

    def check_cleanup(self, state):
        branch = self.branch(state['task'].get('branch'))
        worktree = state.get('worktree')
        if not worktree:
            raise ExecutorError('GIT_FAILED', 'Missing worktree path')
        policy = WorktreePolicy(state.get('worktree_mode', 'git'))
        home = self.transport.resolve_home()
        planned = self.path(state['task']['repo'], branch, state['repo_path'], home, policy) if policy.mode != 'wt' else None
        self.checked_path(worktree, state['repo_path'], home, policy, expected=planned)
        dirty = self.transport.remote_git(worktree, 'status', '--porcelain', '--untracked-files=normal', check=False)
        if dirty.returncode:
            raise ExecutorError('GIT_FAILED', dirty.stderr.decode('utf-8', 'replace').strip())
        if dirty.stdout.strip():
            raise ExecutorError('DIRTY_WORKTREE', 'Worktree has uncommitted changes:\n' + dirty.stdout.decode('utf-8', 'replace').strip())
        current = self.transport.remote_git(worktree, 'branch', '--show-current').stdout.decode().strip()
        if current != branch:
            raise ExecutorError('WORKTREE_BRANCH_MISMATCH')
        if policy.mode == 'wt':
            self.check_repository(state['repo_path'], worktree)

    def remove(self, repo, worktree, branch):
        self.branch(branch)
        response = self.transport.remote_git(repo, 'worktree', 'remove', worktree, check=False)
        if response.returncode:
            detail = response.stderr.decode('utf-8', 'replace').strip()
            code = 'DIRTY_WORKTREE' if 'modified or untracked' in detail.lower() or 'dirty' in detail.lower() else 'GIT_FAILED'
            raise ExecutorError(code, detail)
        self.transport.remote_git(repo, 'branch', '-D', branch)
