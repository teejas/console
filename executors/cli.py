"""JSON command-line interface for managed executor resources."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import datetime
import json
import logging
import os
from pathlib import Path
import subprocess
import sys
import uuid

from . import __version__
from .cloud_protocol import CloudConfig
from .cloud_transport import CloudTransport
from .contract import RunState, StateStore, executor_event
from .exec_runner import (ExecutorError, Git, MAX_BRIEF, TERMINAL, TaskSpec, executor_config_path,
                          hex_value, load_executor_settings, read_private_json, validate_executor_settings)
from .transports import ExecutorRouter, HcTransport, prime_timeout, repositories_from_settings


class ArgumentError(Exception):
    pass


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ArgumentError(message)


def common_options(parser, *, child=False):
    default = argparse.SUPPRESS if child else None
    parser.add_argument('--config', type=Path, default=default, help='Private executor configuration')
    parser.add_argument('--human', action='store_true', default=argparse.SUPPRESS if child else False)


def build_parser():
    parser = Parser(prog='console-exec', description='Managed interactive and cloud executor sessions')
    common_options(parser)
    parser.add_argument('--version', action='version', version=__version__)
    sub = parser.add_subparsers(dest='command', required=True)
    start = sub.add_parser('start', help='Launch a managed session'); common_options(start, child=True)
    mode = start.add_mutually_exclusive_group(required=True)
    mode.add_argument('--repo'); mode.add_argument('--no-worktree', action='store_true')
    start.add_argument('--cwd'); start.add_argument('--base-sha')
    start.add_argument('--harness', required=True, choices=('claude', 'codex', 'opencode'))
    start.add_argument('--model'); start.add_argument('--agent'); start.add_argument('--target')
    brief = start.add_mutually_exclusive_group(required=True)
    brief.add_argument('--brief-file', type=Path); brief.add_argument('--brief')
    start.add_argument('--role'); start.add_argument('--task'); start.add_argument('--label', action='append', default=[])
    start.add_argument('--run-id'); start.add_argument('--timeout', type=int, default=3600)
    start.add_argument('--prime-timeout', type=float, default=30.0)
    start.add_argument('--no-prime', action='store_true'); start.add_argument('--fail-on-blocked', action='store_true')
    listing = sub.add_parser('ls', help='List persisted runs'); common_options(listing, child=True)
    listing.add_argument('--active', action='store_true'); listing.add_argument('--refresh', action='store_true')
    listing.add_argument('--state', action='append', choices=[value.value for value in RunState], default=[])
    listing.add_argument('--repo'); listing.add_argument('--target'); listing.add_argument('--label', action='append', default=[])
    for verb in ('status', 'send', 'mark-reported', 'collect', 'cleanup', 'cancel', 'stream'):
        command = sub.add_parser(verb); common_options(command, child=True); command.add_argument('ref')
        if verb == 'send':
            command.add_argument('text', nargs='?'); command.add_argument('--prime', action='store_true')
        if verb == 'mark-reported': command.add_argument('--message')
        if verb == 'cleanup': command.add_argument('--dismiss-failed', action='store_true')
    return parser


def parse_labels(values):
    result = {}
    for item in values:
        if '=' not in item:
            raise ArgumentError('Labels must be key=value')
        key, value = item.split('=', 1)
        if not key or not value or key in result:
            raise ArgumentError('Labels need a nonempty unique key and value')
        result[key] = value
    return result


class CloudStart:
    """Defer optional cloud configuration until routing actually selects it."""
    def __init__(self, factory):
        self.factory = factory
    def start(self, task):
        return self.factory().start(task)


class Application:
    def __init__(self, settings, *, command=subprocess.run, environ=None, state_root=None,
                 handoff_root=None, config_dir=None, hc_factory=None, cloud=None, factories=None):
        self.settings = validate_executor_settings(settings)
        self.environ = os.environ if environ is None else environ
        self.command = command
        self.store = StateStore(self.storage_path(state_root or self.settings.get('state_root') or Path.home() / '.local/state/executors/runs'))
        self.handoff = self.storage_path(handoff_root or self.settings.get('handoff_root') or Path.home() / 'handoff/executors')
        self.config_dir = Path(config_dir) if config_dir is not None else Path.cwd()
        self.repositories = repositories_from_settings(self.settings) if 'repository_paths' in self.settings else {}
        self.hc_factory = hc_factory; self.cloud_override = cloud; self.factories = factories or {}
        self.hc_cache = {}; self.cloud_cache = {}

    @staticmethod
    def storage_path(value):
        path = Path(value).expanduser()
        if not path.is_absolute():
            raise ExecutorError('EXECUTOR_CONFIG_INVALID', 'Storage paths must be absolute')
        return path

    @classmethod
    def from_args(cls, args):
        source = executor_config_path(args.config)
        return cls(load_executor_settings(source), config_dir=source.absolute().parent)

    def hc(self, target, *, launch=None):
        if target not in self.hc_cache:
            self.hc_cache[target] = (self.hc_factory(target) if self.hc_factory is not None else
                HcTransport(self.repositories, target=target, settings=self.settings, command=self.command,
                            environ=self.environ, state_root=self.store.root, handoff_root=self.handoff,
                            hc_bin=self.settings.get('hc_bin', 'hc')))
        transport = self.hc_cache[target]
        if launch is not None:
            transport.auto_prime = not launch.no_prime
            transport.prime_timeout_s = launch.prime_timeout
        return transport

    def cloud(self, run_id=None):
        if self.cloud_override is not None:
            return self.cloud_override
        if run_id not in self.cloud_cache:
            saved = self.store.root / run_id / 'cloud.json' if run_id is not None else None
            selected = saved if saved is not None and (saved.exists() or saved.is_symlink()) else self.settings.get('cloud_config_file')
            config = None
            if selected:
                path = Path(selected).expanduser()
                if not path.is_absolute(): path = self.config_dir / path
                config = CloudConfig.from_dict(read_private_json(path, prefix='CLOUD_CONFIG'))
            self.cloud_cache[run_id] = CloudTransport(config, command=self.command, state_root=self.store.root,
                handoff_root=self.handoff, repo_root=self.storage_path(self.settings['repo_root']) if self.settings.get('repo_root') else None)
        return self.cloud_cache[run_id]

    def transport(self, handle):
        if handle.transport in self.factories:
            return self.factories[handle.transport](handle)
        if handle.transport == 'hc': return self.hc(handle.target)
        if handle.transport == 'cloud': return self.cloud(handle.run_id)
        raise ExecutorError('UNSUPPORTED_TRANSPORT')

    def handle(self, ref):
        return self.store.handle(self.store.resolve_run_id(ref), settings=self.settings)

    def labels(self, state, handle):
        if isinstance(state.get('labels'), dict): return dict(state['labels'])
        task = state['task']
        labels = {'role': 'executor', 'task': handle.run_id, **task.get('labels', {})}
        if task.get('repo') is not None: labels['repo'] = task['repo']
        if task.get('branch') is not None: labels['branch'] = task['branch']
        if state.get('worktree'): labels['worktree'] = state['worktree']
        if state.get('cwd') and task.get('no_worktree'): labels['cwd'] = state['cwd']
        return labels

    def summary(self, handle, transport=None, *, inspect=False):
        state = self.store.read(handle.run_id); task = state['task']; out = state.get('out')
        target = self.store.handle(handle.run_id, settings=self.settings)
        report_exists = state.get('report_exists')
        if state.get('cleaned') or not state.get('out_created', bool(out)):
            report_exists = False
        elif inspect and transport is not None and callable(getattr(transport, 'report_exists', None)):
            try: report_exists = bool(transport.report_exists(out))
            except ExecutorError: report_exists = None
        elif target.transport == 'cloud' and out:
            report_exists = (Path(out) / 'report.md').is_file()
        elif report_exists is None and state['state'] == 'succeeded':
            report_exists = True
        if report_exists is None and (self.store.root / handle.run_id / 'report.md').is_file():
            report_exists = True
        blocked = None
        if state['state'] == 'blocked':
            if transport is not None and 'interactive' in transport.capabilities:
                blocked = transport.blocked_prompt(handle)
            else:
                blocked = {'terminal': state.get('terminal'), 'name': state.get('terminal_name') or state.get('name'),
                           'kind': state.get('blocked_kind'), 'screen': state.get('blocked_screen') or ''}
        return {'run_id': handle.run_id, 'state': state['state'], 'transport': target.transport, 'target': target.target,
                'terminal': state.get('terminal'), 'terminal_name': state.get('terminal_name') or state.get('name'),
                'repo': task.get('repo'), 'base_sha': task.get('base_sha'), 'branch': task.get('branch'),
                'worktree': state.get('worktree'), 'cwd': state.get('cwd'),
                'brief_path': out + '/brief.md' if out else None, 'report_path': out + '/report.md' if out else None,
                'handoff_dir': str(self.handoff / handle.run_id),
                'handoff_report_path': str(self.handoff / handle.run_id / 'report.md'),
                'report_exists': report_exists, 'primed': state.get('primed', True),
                'send_disabled': bool(state.get('send_disabled')), 'stale': bool(state.get('stale')),
                'stale_seconds': state.get('stale_seconds'), 'reported': bool(state.get('reported')),
                'collected': bool(state.get('collected')), 'cleaned': bool(state.get('cleaned')),
                'blocked': blocked, 'error_code': state.get('error_code'), 'error_detail': state.get('error_detail'),
                'labels': self.labels(state, target), 'started_at': state.get('started_at'),
                'routing_reason': state.get('routing_reason'), 'routing_detail': state.get('routing_detail')}

    def start(self, args):
        if args.no_worktree and (args.cwd is None or args.base_sha is not None):
            raise ArgumentError('--no-worktree requires --cwd and forbids --base-sha')
        if not args.no_worktree and args.cwd is not None:
            raise ArgumentError('--cwd requires --no-worktree')
        args.prime_timeout = prime_timeout(args.prime_timeout)
        defaults = self.settings.get('harness_defaults', {}).get(args.harness, {})
        model = args.model or defaults.get('model')
        if not model: raise ExecutorError('MODEL_REQUIRED')
        agent = args.agent or (defaults.get('agent') if args.harness == 'opencode' else None)
        labels = parse_labels(args.label)
        if args.role is not None: labels['role'] = args.role
        if args.task is not None: labels['task'] = args.task
        if args.brief_file is not None:
            with args.brief_file.open('rb') as stream: raw = stream.read(MAX_BRIEF + 1)
            if len(raw) > MAX_BRIEF: raise ExecutorError('BRIEF_TOO_LARGE')
            try: brief = raw.decode('utf-8')
            except UnicodeDecodeError: raise ExecutorError('INVALID_BRIEF_ENCODING') from None
            labels.setdefault('brief', str(args.brief_file.absolute()))
        else: brief = args.brief
        run_id = args.run_id or str(uuid.uuid4())
        value = {'run_id': run_id, 'harness': args.harness, 'model': model, 'brief': brief,
                 'timeout_s': args.timeout, 'labels': labels}
        if agent is not None: value['agent'] = agent
        if args.target is not None: value['target'] = args.target
        if args.no_worktree:
            value.update(no_worktree=True, cwd=args.cwd)
        else:
            base = args.base_sha
            if base is None:
                repository = self.repositories.get(args.repo)
                if repository is None: raise ExecutorError('REPOSITORY_PATH_MISSING')
                git = Git(repository.mini_path, self.command)
                git.run('fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main')
                base = git.run('rev-parse', 'origin/main').stdout.decode().strip()
            if not hex_value(base, 40): raise ExecutorError('INVALID_BASE_SHA')
            value.update(repo=args.repo, base_sha=base, branch='exec/' + run_id)
        task = TaskSpec.from_dict(value)
        router = ExecutorRouter(self.repositories, cloud=CloudStart(self.cloud), command=self.command,
            settings=self.settings, environ=self.environ, hc_factory=lambda target: self.hc(target, launch=args))
        handle = router.start(task)
        backend = self.transport(handle)
        result = self.summary(handle, backend)
        return result, 9 if args.fail_on_blocked and result['state'] == 'blocked' else 0

    def snapshot(self, *argv):
        try:
            response = self.command([self.settings.get('hc_bin', 'hc'), *argv], stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, check=False, timeout=45)
            if response.returncode: raise ValueError()
            value = json.loads(response.stdout)
            if not isinstance(value, dict): raise ValueError()
            return value
        except (OSError, subprocess.SubprocessError, ValueError):
            raise ExecutorError('HC_FAILED') from None

    def created(self, state):
        for field in ('created_at', 'started_at'):
            try:
                if isinstance(state.get(field), str): return datetime.datetime.fromisoformat(state[field]).timestamp()
            except ValueError: pass
        try:
            info = (self.store.root / state['task']['run_id']).stat()
            return getattr(info, 'st_birthtime', info.st_ctime)
        except OSError: return 0

    def listing(self, args):
        filters = parse_labels(args.label)
        records = []
        for state in self.store.list_runs():
            handle = self.store.handle(state['task']['run_id'], settings=self.settings)
            if args.repo is not None and state['task'].get('repo') != args.repo: continue
            if args.target is not None and handle.target != args.target: continue
            labels = self.labels(state, handle)
            if any(labels.get(key) != value for key, value in filters.items()): continue
            records.append((state, handle))
        terminals = machines = None
        if args.refresh and any(handle.transport == 'hc' and not state.get('cleaned') for state, handle in records):
            terminals = self.snapshot('ls', '--all', '--json')
            machines = self.snapshot('machine', 'ls', '--json')
        runs = []
        for original, handle in sorted(records, key=lambda item: (self.created(item[0]), item[1].run_id), reverse=True):
            backend = None
            if args.refresh and not original.get('cleaned'):
                backend = self.transport(handle)
                if handle.transport == 'hc': backend.status(handle, terminals_snapshot=terminals, machines_snapshot=machines)
                else: backend.status(handle)
            state = self.store.read(handle.run_id)
            if args.active and (state['state'] in TERMINAL or state.get('cleaned')): continue
            if args.state and state['state'] not in args.state: continue
            runs.append(self.summary(handle, backend, inspect=args.refresh))
        return {'runs': runs}, 0

    def stream(self, handle, backend):
        for event in backend.stream(handle):
            if not isinstance(event, dict):
                raise ExecutorError('INVALID_EVENT')
            if event.get('schema') == 'executor-event-v1':
                yield event
            else:
                yield executor_event(handle.run_id, handle.transport, event)

    @staticmethod
    def require(transport, capability):
        if capability not in transport.capabilities:
            raise ExecutorError('UNSUPPORTED_OPERATION', f'Transport does not support {capability}')

    def execute(self, args):
        if args.command == 'start': return self.start(args)
        if args.command == 'ls': return self.listing(args)
        handle = self.handle(args.ref); backend = self.transport(handle)
        if args.command == 'status':
            backend.status(handle)
            return self.summary(handle, backend, inspect=True), 0
        if args.command == 'stream': return self.stream(handle, backend), 0
        if args.command == 'send':
            self.require(backend, 'send')
            if args.prime:
                if args.text is not None: raise ArgumentError('send --prime does not accept steering text')
                backend.prime(handle)
                state = self.store.read(handle.run_id)
                if state['state'] == 'blocked': raise ExecutorError('RUN_BLOCKED')
                if not state.get('primed'): raise ExecutorError(state.get('prime_error') or 'NOT_PRIMED')
            else:
                if args.text is None: raise ArgumentError('send requires text or --prime')
                backend.send(handle, args.text)
            state = self.store.read(handle.run_id)
            return {'run_id': handle.run_id, 'terminal': state.get('terminal'), 'sent': True, 'primed': state.get('primed', True)}, 0
        if args.command == 'mark-reported':
            self.require(backend, 'interactive'); backend.mark_reported(handle, args.message)
            state = self.store.read(handle.run_id)
            return {'run_id': handle.run_id, 'reported': bool(state.get('reported')), 'state': state['state']}, 0
        if args.command == 'collect':
            result = backend.collect(handle).to_dict(); state = self.store.read(handle.run_id)
            return {**result, 'handoff_report_path': str(self.handoff / handle.run_id / 'report.md'),
                    'handoff_result_path': str(self.handoff / handle.run_id / 'result.json'),
                    'terminal': state.get('terminal'), 'worktree': state.get('worktree'), 'cwd': state.get('cwd'),
                    'branch': state['task'].get('branch')}, 0
        if args.command == 'cleanup': backend.cleanup(handle, dismiss_failed=args.dismiss_failed)
        if args.command == 'cancel': backend.cancel(handle)
        state = self.store.read(handle.run_id)
        if args.command == 'cleanup':
            return {'run_id': handle.run_id, 'cleaned': bool(state.get('cleaned')), 'terminal': state.get('terminal'),
                    'worktree': state.get('worktree'), 'cwd': state.get('cwd'), 'branch': state['task'].get('branch')}, 0
        return {'run_id': handle.run_id, 'state': state['state'], 'cancel_requested': bool(state.get('cancel_requested'))}, 0


class JsonLog(logging.Handler):
    def __init__(self, output):
        super().__init__(); self.output = output
    def emit(self, record):
        self.output.write(json.dumps({'log': {'level': record.levelname.lower(), 'message': record.getMessage()}}) + '\n')
        self.output.flush()


@contextmanager
def structured_logs(output):
    logger = logging.getLogger('executors')
    previous = logger.handlers[:], logger.level, logger.propagate
    logger.handlers = [JsonLog(output)]; logger.setLevel(logging.WARNING); logger.propagate = False
    try: yield
    finally: logger.handlers, logger.level, logger.propagate = previous


def human_output(value):
    if 'runs' in value:
        return '\n'.join(f"{run['run_id'][:8]}\t{run['state']}\t{run['target']}\t{run['terminal'] or '-'}" for run in value['runs']) or 'No runs.'
    return json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2)


def main(argv=None, *, application=None, stdout=None, stderr=None):
    output = sys.stdout if stdout is None else stdout
    errors = sys.stderr if stderr is None else stderr
    try:
        try: args = build_parser().parse_args(argv)
        except SystemExit as result: return int(result.code or 0)
        with structured_logs(errors):
            app = application if application is not None else Application.from_args(args)
            value, code = app.execute(args)
            if args.command == 'stream':
                for event in value:
                    output.write(json.dumps(event, ensure_ascii=False, allow_nan=False) + '\n'); output.flush()
            else:
                output.write((human_output(value) if args.human else json.dumps(value, ensure_ascii=False, allow_nan=False)) + '\n')
                output.flush()
            return code
    except ArgumentError as error:
        code, status, message = 'ARGUMENT_ERROR', 2, str(error)
    except ExecutorError as error:
        code, status, message = error.code, 9 if error.code == 'RUN_BLOCKED' else 1, str(error)
    except FileNotFoundError as error:
        code, status, message = 'FILE_NOT_FOUND', 1, str(error)
    except BrokenPipeError:
        return 0
    except (OSError, ValueError, TypeError) as error:
        code, status, message = 'IO_ERROR', 1, str(error)
    except KeyboardInterrupt:
        errors.write(json.dumps({'error': {'code': 'INTERRUPTED', 'message': 'Interrupted'}}) + '\n'); return 130
    errors.write(json.dumps({'error': {'code': code, 'message': message}}) + '\n'); errors.flush()
    return status
