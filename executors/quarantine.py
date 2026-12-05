"""Apply into an isolated Mini worktree, then inspect changed paths only."""
from __future__ import annotations

import dataclasses
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import tempfile

from .exec_runner import ExecutorError, Git, MAX_PATCH, RunResult

DENIED = {'.git', '.gitmodules', '.gitattributes', '.husky', '.envrc', '.mise.toml', 'mise.toml', '.mise', '.claude', '.codex'}


def changed_paths(data):
    fields = data.rstrip(b'\0').split(b'\0') if data else []
    if len(fields) % 2:
        raise ExecutorError('INVALID_DIFF')
    paths = []
    for status, raw in zip(fields[::2], fields[1::2]):
        if status not in (b'A', b'M', b'D', b'T', b'U', b'X', b'B'):
            raise ExecutorError('INVALID_DIFF')
        value = raw.decode('utf-8', 'surrogateescape')
        path = PurePosixPath(value)
        if path.is_absolute() or '..' in path.parts or not value:
            raise ExecutorError('INVALID_DIFF')
        paths.append(value)
    return paths


def tree_modes(data):
    tree = {}
    for record in data.split(b'\0'):
        if not record:
            continue
        try:
            header, path = record.split(b'\t', 1)
            mode, kind, sha = header.split(b' ')
        except ValueError:
            raise ExecutorError('INVALID_TREE') from None
        tree[path.decode('utf-8', 'surrogateescape')] = mode.decode('ascii')
    return tree


@dataclasses.dataclass(frozen=True)
class ApplyReview:
    worktree: Path
    head_sha: str
    warnings: tuple[str, ...]
    changed_paths: tuple[str, ...]
    diff_stat: str


class QuarantineApply:
    def __init__(self, repo_path, *, command=subprocess.run, scratch_root=None):
        self.repo = Path(repo_path); self.command = command; self.scratch_root = scratch_root
        self.git = Git(self.repo, command)

    def apply(self, result: RunResult, patch: bytes):
        result = RunResult.from_dict(result.to_dict())
        if result.status != 'succeeded':
            raise ExecutorError('FAILED_RUN')
        if len(patch) > MAX_PATCH or len(patch) != result.patch_bytes:
            raise ExecutorError('PATCH_SIZE_MISMATCH')
        if hashlib.sha256(patch).hexdigest() != result.patch_sha256:
            raise ExecutorError('PATCH_HASH_MISMATCH')
        assert result.base_sha is not None  # A validated non-null patch requires repository SHAs.
        self.git.run('cat-file', '-e', result.base_sha + '^{commit}')
        parent = Path(tempfile.mkdtemp(prefix='executor-quarantine-', dir=self.scratch_root))
        worktree = parent / 'worktree'; created = False
        try:
            self.git.run('worktree', 'add', '--detach', str(worktree), result.base_sha); created = True
            git = Git(worktree, self.command)
            if patch:
                git.run('am', '--no-3way', input=patch)
            paths = changed_paths(git.run('diff', '--name-status', '-z', '--no-renames', result.base_sha, 'HEAD').stdout)
            tree = tree_modes(git.run('ls-tree', '-r', '-z', 'HEAD').stdout)
            before = tree_modes(git.run('ls-tree', '-r', '-z', result.base_sha).stdout)
            warnings = []
            for value in paths:
                parts = PurePosixPath(value).parts
                folded = tuple(part.casefold() for part in parts)
                if any(part in DENIED for part in folded) or any(
                    part == '.config' and index + 1 < len(folded) and folded[index + 1].startswith('mise')
                    for index, part in enumerate(folded)):
                    raise ExecutorError('DENIED_PATH')
                if tree.get(value) in ('120000', '160000'):
                    raise ExecutorError('UNSAFE_TREE_MODE')
                if tree.get(value) == '100755' or (before.get(value) == '100755' and tree.get(value) != '100755'):
                    warnings.append('executable: ' + value)
                if len(parts) >= 2 and tuple(part.casefold() for part in parts[:2]) == ('.github', 'workflows'):
                    warnings.append('workflow: ' + value)
                if folded[-1] in {'.yarnrc.yml', '.npmrc', '.pnpmfile.cjs', '.pre-commit-config.yaml', 'lefthook.yml'} or folded[-2:] == ('.vscode', 'tasks.json'):
                    warnings.append('execution config: ' + value)
                if parts[-1].casefold() == 'package.json' and value in tree:
                    def scripts(ref):
                        response = git.run('show', f'{ref}:{value}', check=False)
                        if response.returncode:
                            return {}
                        try:
                            metadata = json.loads(response.stdout)
                            return metadata.get('scripts', {})
                        except (ValueError, AttributeError):
                            raise ExecutorError('INVALID_PACKAGE_JSON') from None
                    previous, current = scripts(result.base_sha), scripts('HEAD')
                    if not isinstance(previous, dict) or not isinstance(current, dict):
                        raise ExecutorError('INVALID_PACKAGE_JSON')
                    if any(previous.get(name) != current.get(name) for name in ('preinstall', 'install', 'postinstall', 'prepare')):
                        warnings.append('package lifecycle: ' + value)
            try:
                scan = self.command(['trufflehog', 'git', worktree.resolve().as_uri(), '--branch', 'HEAD',
                                     '--since-commit', result.base_sha, '--no-verification', '--no-update', '--fail', '--fail-on-scan-errors'],
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=600, check=False)
            except (OSError, subprocess.SubprocessError):
                raise ExecutorError('SECRET_SCAN_UNAVAILABLE') from None
            if scan.returncode:
                raise ExecutorError('SECRET_SCAN_FAILED')
            head = git.run('rev-parse', 'HEAD').stdout.decode().strip()
            diff_stat = git.run('diff', '--stat', result.base_sha, head).stdout.decode('utf-8', 'replace').strip()
            return ApplyReview(worktree, head, tuple(warnings), tuple(paths), diff_stat)
        except BaseException:
            if created:
                Git(worktree, self.command).run('am', '--abort', check=False)
                self.git.run('worktree', 'remove', '--force', str(worktree), check=False)
            shutil.rmtree(parent, ignore_errors=True)
            raise

    def cleanup(self, review):
        self.git.run('worktree', 'remove', '--force', str(review.worktree))
        shutil.rmtree(review.worktree.parent, ignore_errors=True)
