"""Scoped scratch directories for repository-free planning sessions."""
from __future__ import annotations

import base64
import json

from .exec_runner import ExecutorError, MAX_REPORT
from .worktrees import remote_helper


def checked_handoff_cwd(cwd, roots):
    from pathlib import Path, PurePosixPath
    if (not isinstance(cwd, str) or not cwd.startswith('/') or any(char in cwd for char in '\0\n\r~')
            or '..' in PurePosixPath(cwd).parts):
        raise ValueError('Invalid planning directory')
    candidate = Path(cwd)
    for root in roots:
        try:
            allowed = Path(root).resolve(strict=True)
            if not allowed.is_dir() or not (candidate.is_relative_to(Path(root)) or candidate.is_relative_to(allowed)):
                continue
            resolved = candidate.resolve(strict=True)
            if resolved.is_dir() and resolved != allowed and resolved.is_relative_to(allowed):
                return {'cwd': str(resolved), 'root': str(allowed)}
        except (OSError, RuntimeError):
            continue
    raise ValueError('Planning directory is outside the allowed roots')


def planner_run_directory(cwd, run_id, operation, root, expected_out, max_report):
    """Operate through directory FDs; links cannot redirect namespace cleanup."""
    import base64
    import os
    from pathlib import Path, PurePosixPath
    import stat
    import uuid
    if (str(uuid.UUID(run_id)) != run_id or operation not in ('prepare', 'check', 'remove', 'report')
            or type(max_report) is not int or max_report <= 0):
        raise ValueError('Invalid planner operation')
    project = Path(cwd)
    allowed = Path(root)
    if (not project.is_absolute() or '..' in PurePosixPath(cwd).parts or project.resolve(strict=True) != project
            or not project.is_dir() or allowed.resolve(strict=True) != allowed
            or project == allowed or not project.is_relative_to(allowed)):
        raise ValueError('Unsafe planning directory')
    out = str(project / '.exec' / run_id)
    if expected_out is not None and expected_out != out:
        raise ValueError('Unexpected planner scratch path')
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    project_fd = os.open('/', flags)
    try:
        for part in project.parts[1:]:
            child = os.open(part, flags, dir_fd=project_fd)
            os.close(project_fd); project_fd = child
        if operation == 'prepare':
            try:
                os.mkdir('.exec', 0o700, dir_fd=project_fd)
            except FileExistsError:
                pass
        try:
            parent_fd = os.open('.exec', flags, dir_fd=project_fd)
        except FileNotFoundError:
            if operation == 'prepare':
                raise
            return {'out': out, 'exists': False}
        try:
            if operation == 'prepare':
                os.fchmod(parent_fd, 0o700)
                os.mkdir(run_id, 0o700, dir_fd=parent_fd)
            try:
                run_fd = os.open(run_id, flags, dir_fd=parent_fd)
            except FileNotFoundError:
                if operation == 'prepare':
                    raise
                return {'out': out, 'exists': False}
            try:
                if operation == 'prepare':
                    os.fchmod(run_fd, 0o700)
                if operation == 'report':
                    try:
                        info = os.stat('report.md', dir_fd=run_fd, follow_symlinks=False)
                        if not stat.S_ISREG(info.st_mode):
                            raise ValueError('Planner report is not a regular file')
                        descriptor = os.open('report.md', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=run_fd)
                    except FileNotFoundError:
                        return {'out': out, 'report_b64': None}
                    with os.fdopen(descriptor, 'rb') as report:
                        if not stat.S_ISREG(os.fstat(report.fileno()).st_mode):
                            raise ValueError('Planner report changed during collection')
                        data = report.read(max_report + 1)
                    if len(data) > max_report:
                        return {'out': out, 'too_large': True}
                    return {'out': out, 'report_b64': base64.b64encode(data).decode('ascii')}
                if operation == 'remove':
                    def empty(directory_fd):
                        for name in os.listdir(directory_fd):
                            info = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
                            if stat.S_ISDIR(info.st_mode):
                                nested = os.open(name, flags, dir_fd=directory_fd)
                                try:
                                    opened = os.fstat(nested)
                                    if (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino):
                                        raise ValueError('Planner directory changed during cleanup')
                                    empty(nested)
                                finally:
                                    os.close(nested)
                                os.rmdir(name, dir_fd=directory_fd)
                            else:
                                os.unlink(name, dir_fd=directory_fd)
                    empty(run_fd)
                    opened = os.fstat(run_fd)
                    current = os.stat(run_id, dir_fd=parent_fd, follow_symlinks=False)
                    if (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino):
                        raise ValueError('Planner scratch changed during cleanup')
                    os.rmdir(run_id, dir_fd=parent_fd)
            finally:
                os.close(run_fd)
        finally:
            os.close(parent_fd)
    finally:
        os.close(project_fd)
    return {'out': out, 'exists': operation != 'remove'}


class PlanningManager:
    def __init__(self, transport):
        self.transport = transport

    def call(self, function, args, *, cwd, error_code):
        response = self.transport.exec('python3', '-I', '-c', remote_helper(function), json.dumps(args),
                                       cwd=cwd, check=False)
        try:
            value = json.loads(response.stdout)
            if response.returncode or not isinstance(value, dict):
                raise ValueError()
            return value
        except (ValueError, TypeError, UnicodeDecodeError):
            raise ExecutorError(error_code) from None

    def validate(self, cwd):
        roots = self.transport.settings.get('allowed_handoff_roots', [])
        if not roots:
            raise ExecutorError('CWD_NOT_ALLOWED')
        value = self.call(checked_handoff_cwd, [cwd, roots], cwd=self.transport.resolve_home(), error_code='CWD_NOT_ALLOWED')
        if not isinstance(value.get('cwd'), str) or not isinstance(value.get('root'), str):
            raise ExecutorError('CWD_NOT_ALLOWED')
        return value

    def directory(self, state, run_id, operation):
        code = ('UNSAFE_REPORT_PATH' if operation == 'report' else
                'UNSAFE_PLANNER_PATH' if operation == 'prepare' else 'UNSAFE_CLEANUP_PATH')
        value = self.call(planner_run_directory, [state['cwd'], run_id, operation, state['handoff_root'], state['out'], MAX_REPORT],
                          cwd=state['cwd'], error_code=code)
        if value.get('out') != state['out']:
            raise ExecutorError(code)
        return value

    def read_report(self, state, run_id):
        value = self.directory(state, run_id, 'report')
        if value.get('too_large'):
            raise ExecutorError('ARTIFACT_TOO_LARGE')
        encoded = value.get('report_b64')
        if encoded is None:
            raise ExecutorError('REPORT_MISSING')
        try:
            if not isinstance(encoded, str) or len(encoded) > 4 * ((MAX_REPORT + 2) // 3):
                raise ValueError()
            data = base64.b64decode(encoded, validate=True)
            if len(data) > MAX_REPORT:
                raise ValueError()
            return data
        except ValueError:
            raise ExecutorError('INVALID_REPORT') from None
