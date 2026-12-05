import json
import fcntl
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

from executors.contract import ExecutorTransport, InteractiveTransport, RunState, StateStore, infer_run_routing
from executors.exec_runner import ExecutorError, MAX_REPORT, atomic_json
from executors.transports import (ExecutorRouter, HcTransport, LaptopTransport, Repository,
                                  absolute_remote, first_message, interactive_harness_argv, repositories_from_settings,
                                  detect_opencode_dialog, opencode_ready, opencode_permission_rules)
from helpers import assert_executor_event, BASE, HEAD, FakeGit, SETTINGS, completed, task

LAPTOP_HOME = '/Users/laptop-owner'
MAIN_CHECKOUT = f'{LAPTOP_HOME}/personal/console/main'
OPENCODE_IDLE = '┃ Ask anything…\nBuild agent\nctrl+p commands\n'.encode()


def claude_trusted(path=MAIN_CHECKOUT, accepted=True):
    return json.dumps({'projects': {path: {'hasTrustDialogAccepted': accepted}}}).encode()


def codex_trusted(path=MAIN_CHECKOUT, level='trusted'):
    return f'[projects."{path}"]\ntrust_level = "{level}"\n'.encode()


class FakeHC:
    def __init__(self, machine='laptop-fixture'):
        self.git = FakeGit()
        self.machine = machine
        self.main_checkout = MAIN_CHECKOUT
        self.worktree_status_code = 0
        self.worktree_branches = {}
        self.wt_heads = {}
        self.wt_path = None
        self.wt_head = BASE
        self.wt_branch = None
        self.wt_code = 0
        self.wt_stdout = None
        self.include_text = b'config/local.env\n'
        self.copy_code = 0
        self.ignore_code = 0
        self.wt_toplevel = None
        self.wt_common_dir = None
        self.disk_root = None
        self.calls = []
        self.online = True
        self.remote_home = LAPTOP_HOME + '\n'
        self.files = {
            f'{LAPTOP_HOME}/.claude.json': claude_trusted(),
            f'{LAPTOP_HOME}/.codex/config.toml': codex_trusted(),
        }
        self.rows = []
        self.terminal_info = {}
        self.screen = b'working...\n'
        self.drop_run = False
        self.before_run = None
        self.remote_dirty = False
        self.worktree_dirty = False
        self.worktree_remove_dirty = False
        self.remote_ancestor = True
        self.remote_origin = None
        self.remote_head = HEAD
        self.remote_diff_stat = b' smoke.txt | 1 +\n 1 file changed, 1 insertion(+)\n'
        self.on_brief_write = None
        self.stay_live_after_kill = False
        self.wait_handler = None
        self.run_handler = None
        self.label_rows = None
        self.send_handler = None
        self.agent_list_code = 0
        self.agent_list_text = None
        self.opencode_agents = {'managed': [
            {'permission': '*', 'pattern': '*', 'action': 'allow'},
            {'permission': 'doom_loop', 'pattern': '*', 'action': 'ask'}]}

    def __call__(self, argv, **kwargs):
        if argv[0] == 'git':
            return self.git(argv, **kwargs)
        self.calls.append((argv, kwargs))
        args = argv[1:]
        if args[:3] == ['machine', 'ls', '--json']:
            state = 'connected' if self.online else 'unreachable'
            return completed(argv, stdout=json.dumps({'machines': [{'name': self.machine, 'state': state}]}).encode())
        if args[0] == 'exec':
            assert '--timeout' in args
            command = args[args.index('--') + 1:]
            if command == ['printenv', 'HOME']:
                return completed(argv, stdout=self.remote_home.encode())
            if command[:3] == ['python3', '-I', '-c']:
                if command[3].startswith('def checked_worktree_path('):
                    from executors.worktrees import checked_worktree_path
                    try:
                        path = checked_worktree_path(*json.loads(command[4]))
                        return completed(argv, stdout=json.dumps(path).encode())
                    except (ValueError, OSError):
                        return completed(argv, 1)
                if command[3].startswith('def copy_worktree_includes('):
                    return completed(argv, self.copy_code)
                if command[3].startswith('def checked_handoff_cwd(') or command[3].startswith('def planner_run_directory('):
                    from executors.planning import checked_handoff_cwd, planner_run_directory
                    function = checked_handoff_cwd if command[3].startswith('def checked_handoff_cwd(') else planner_run_directory
                    try:
                        value = function(*json.loads(command[4]))
                        return completed(argv, stdout=json.dumps(value).encode())
                    except (OSError, ValueError, RuntimeError):
                        return completed(argv, 1)

            if command and command[0] == '/usr/bin/env' and 'new' in command:
                branch = command[command.index('new') + 1]
                path = self.wt_path or self.remote_home.strip() + '/.worktrees/console/exec-' + branch[5:]
                self.worktree_branches[path] = self.wt_branch or branch
                self.wt_heads[path] = self.wt_head
                output = self.wt_stdout if self.wt_stdout is not None else (path + '\n').encode()
                return completed(argv, self.wt_code, output)

            if command[-2:] == ['agent', 'list']:
                text = self.agent_list_text
                if text is None:
                    text = ''.join(name + ' (primary)\n' + json.dumps(rules, indent=2) + '\n'
                                   for name, rules in self.opencode_agents.items())
                return completed(argv, self.agent_list_code, text.encode(), b'agent list unavailable' if self.agent_list_code else b'')
            if command[0] == 'git':
                cwd = args[args.index('--cwd') + 1] if '--cwd' in args else ''
                if 'worktree' in command and 'add' in command:
                    index = command.index('-b')
                    self.worktree_branches[command[index + 2]] = command[index + 1]
                if 'check-ignore' in command:
                    return completed(argv, self.ignore_code)
                if '--show-toplevel' in command:
                    return completed(argv, stdout=((self.wt_toplevel if cwd in self.wt_heads and self.wt_toplevel else cwd) + '\n').encode())
                if '--git-common-dir' in command:
                    common = self.wt_common_dir if cwd in self.wt_heads and self.wt_common_dir else self.main_checkout + '/.git'
                    return completed(argv, stdout=(common + '\n').encode())
                if command[-2:] == ['branch', '--show-current']:
                    return completed(argv, stdout=(self.worktree_branches.get(cwd, '') + '\n').encode())
                if 'show' in command and command[-1].endswith(':.worktreeinclude'):
                    return completed(argv, 0 if self.include_text is not None else 128, self.include_text or b'')
                if 'merge-base' in command:
                    return completed(argv, 0 if self.remote_ancestor else 1)
                if 'status' in command:
                    cwd = args[args.index('--cwd') + 1] if '--cwd' in args else ''
                    is_worktree = '/.worktrees/' in cwd or '/.claude/worktrees/' in cwd or cwd in self.worktree_branches
                    if is_worktree and self.worktree_status_code:
                        return completed(argv, self.worktree_status_code, stderr=b'fatal: cannot inspect worktree\n')
                    dirty = self.worktree_dirty if is_worktree else self.remote_dirty
                    return completed(argv, stdout=b' M uncommitted.py\n' if dirty else b'')
                if 'worktree' in command and 'remove' in command and self.worktree_remove_dirty:
                    return completed(argv, 128, stderr=b"fatal: worktree contains modified or untracked files, use --force to delete it\n")
                if command[-3:] == ['remote', 'get-url', 'origin']:
                    return completed(argv, stdout=self.remote_origin or self.git.origin)
                if 'rev-parse' in command and 'info/exclude' in command:
                    return completed(argv, stdout=f'{self.main_checkout}/.git/info/exclude\n'.encode())
                if 'rev-parse' in command:
                    return completed(argv, stdout=(self.wt_heads.get(cwd, self.remote_head) + '\n').encode())
                if 'diff' in command and '--stat' in command:
                    return completed(argv, stdout=self.remote_diff_stat)
                return completed(argv)
            return completed(argv)
        if args[:2] == ['file', 'read']:
            path = next(part for i, part in enumerate(args[2:], 2)
                        if not part.startswith('-') and args[i - 1] not in ('--on', '--cwd', '--offset', '--limit'))
            value = self.files.get(path)
            if value is None and self.disk_root is not None:
                disk = Path(path)
                if disk.resolve().is_relative_to(self.disk_root) and disk.is_file():
                    value = disk.read_bytes()
            if value is None:
                return completed(argv, 3, stderr=b'{"error":{"kind":"not_found"}}')
            return completed(argv, 0, value)
        if args[:2] == ['file', 'write']:
            path = args[-1]
            self.files[path] = kwargs['input']
            if self.disk_root is not None and Path(path).resolve().is_relative_to(self.disk_root):
                Path(path).write_bytes(kwargs['input']); Path(path).chmod(0o600)
            if path.endswith('/brief.md') and self.on_brief_write:
                self.on_brief_write()
            return completed(argv)
        if args[0] == 'run':
            if self.before_run:
                self.before_run()
            if self.drop_run:
                raise subprocess.TimeoutExpired('hc', 10)
            if self.run_handler:
                return self.run_handler(argv)
            machine = args[args.index('--on') + 1] if '--on' in args else None
            address = f'{machine}/t42' if machine else 't42'
            labels = dict(args[i + 1].split('=', 1) for i, arg in enumerate(args) if arg == '--label')
            harness = args[args.index('--') + 1:]
            row = {'address': address, 'name': args[args.index('--name') + 1], 'state': 'live',
                   'status': None if '--agent' in harness else {'state': 'idle'}, 'turn': 0, 'labels': labels}
            self.rows = [row]; self.terminal_info[address] = dict(row)
            return completed(argv, stdout=b'{"address":"t42"}')
        if args[0] == 'ls':
            if '--all' not in args and not self.online:
                return completed(argv, 1)
            rows = self.rows
            if '--label' in args:
                selector = args[args.index('--label') + 1]
                if self.label_rows is not None:
                    rows = self.label_rows.get(selector, [])
                else:
                    key, value = selector.split('=', 1)
                    rows = [row for row in rows if not isinstance(row.get('labels'), dict)
                            or row['labels'].get(key) == value]
            return completed(argv, stdout=json.dumps({'terminals': rows}).encode())
        if args[0] == 'get':
            address = args[1]
            info = self.terminal_info.get(address)
            if info is None and self.rows:
                info = next((row for row in self.rows if row.get('address') == address), None)
            if info is None:
                return completed(argv, 3, stderr=b'{"error":{"kind":"not_found"}}')
            return completed(argv, stdout=json.dumps(info).encode())
        if args[0] == 'read':
            return completed(argv, stdout=self.screen)
        if args[0] == 'wait':
            if self.wait_handler:
                return self.wait_handler(argv)
            return completed(argv, stdout=b'{}')
        if args[0] == 'send':
            return self.send_handler(argv) if self.send_handler else completed(argv)
        if args[0] == 'kill':
            address = args[1]
            if not self.stay_live_after_kill:
                if address in self.terminal_info:
                    self.terminal_info[address] = {**self.terminal_info[address], 'state': 'finished', 'exit_code': 143}
                for row in self.rows:
                    if row.get('address') == address:
                        row['state'] = 'finished'
                        row['exit_code'] = 143
            return completed(argv)
        if args[0] == 'rm':
            address = args[1]
            self.terminal_info.pop(address, None)
            self.rows = [row for row in self.rows if row.get('address') != address]
            return completed(argv)
        return completed(argv, stdout=b'{}')


class TransportTests(unittest.TestCase):
    def test_router_derives_both_ids_from_bash_parent_for_laptop_and_cloud(self):
        parent = '00-' + 'a' * 32 + '-' + 'b' * 16 + '-01'
        caller_parent = '00-' + 'c' * 32 + '-' + 'd' * 16 + '-01'
        laptop = Mock(); cloud = Mock()
        spec = task(traceparent=caller_parent, correlation_id='v-stale-1')
        router = ExecutorRouter({'console': Repository(Path('/fake/console'), 'fake/console')},
                                laptop, cloud, command=FakeGit(), settings=SETTINGS, environ={'TRACEPARENT': parent})
        router.start(spec)
        sent = laptop.start.call_args.args[0]
        self.assertEqual(sent.traceparent, parent); self.assertEqual(sent.correlation_id, 'a' * 32)
        cloud_spec = task(repo='foreign/fork', traceparent=caller_parent, correlation_id='v-stale-2')
        router.start(cloud_spec)
        sent = cloud.start.call_args.args[0]
        self.assertEqual(sent.traceparent, parent); self.assertEqual(sent.correlation_id, 'a' * 32)
        for env in ({}, {'TRACEPARENT': ''}, {'TRACEPARENT': 'invalid'}, {'TRACEPARENT': parent + '\n'},
                    {'TRACEPARENT': parent.replace('a' * 32, '0' * 32)}):
            router.environ = env; router.start(spec)
            self.assertEqual(laptop.start.call_args.args[0], spec)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.fake = FakeHC()
        self.sleeps = []
        self.repos = {'console': Repository(Path('/fake/mini/console'), 'personal/console/main')}
        self.transport = LaptopTransport(
            self.repos, settings=SETTINGS, command=self.fake,
            state_root=self.root / 'runs', handoff_root=self.root / 'handoff',
            sleep=self.sleeps.append, environ={},
        )

    def set_terminal(self, spec, *, state='live', agent_state='working', kind=None, turn=None,
                     exit_code=None, labels=True):
        stored = self.transport.store.read(spec.run_id)
        status = {'state': agent_state} if agent_state is not None else None
        if status is not None and kind is not None:
            status['kind'] = kind
        row = {
            'address': 'laptop-fixture/t42',
            'name': stored.get('name', 'exec-' + spec.run_id[:8]),
            'state': state,
            'exit_code': exit_code,
            'status': status,
        }
        if turn is not None:
            row['turn'] = turn
        if labels is True:
            row['labels'] = {
                'task': spec.run_id, 'role': 'executor', 'executor': 'laptop',
                'repo': spec.repo, 'branch': spec.branch, 'worktree': stored['worktree'],
            }
        elif labels is None:
            row['labels'] = None
        self.fake.rows = [row]
        self.fake.terminal_info['laptop-fixture/t42'] = dict(row)
        return row

    def test_interactive_launch_preserves_trace_and_only_forwards_local_telemetry(self):
        parent = '00-' + 'a' * 32 + '-' + 'b' * 16 + '-01'
        caller_parent = '00-' + 'c' * 32 + '-' + 'd' * 16 + '-01'
        self.transport.environ = {
            'TRACEPARENT': caller_parent,
            'CLAUDE_CODE_ENABLE_TELEMETRY': '1',
            'OTEL_EXPORTER_OTLP_ENDPOINT': 'http://127.0.0.1:4318',
            'OTEL_EXPORTER_OTLP_PROTOCOL': 'http/protobuf',
            'OTEL_TRACES_EXPORTER': 'otlp',
            'OTEL_LOG_USER_PROMPTS': '1',
            'OTEL_EXPORTER_OTLP_HEADERS': 'Authorization=Bearer fake',
            'OTEL_RESOURCE_ATTRIBUTES': 'user.email=private@example.invalid',
            'HTTPS_PROXY': 'http://example.invalid',
            'GH_TOKEN': 'obviously-fake',
        }
        router = ExecutorRouter(self.repos, self.transport, command=self.fake,
                                settings=SETTINGS, environ={'TRACEPARENT': parent})
        for harness, model in [('claude', 'claude-sonnet-5-5'), ('codex', 'gpt-5.3-codex')]:
            with self.subTest(harness=harness):
                spec = task(harness=harness, model=model, traceparent=caller_parent,
                            correlation_id='caller-trace')
                handle = router.start(spec)
                stored = self.transport.store.read(handle.run_id)['task']
                self.assertEqual(stored['traceparent'], parent)
                self.assertEqual(stored['correlation_id'], 'a' * 32)
                argv = [argv for argv, _ in self.fake.calls if argv[1] == 'run'][-1]
                command = argv[argv.index('--') + 1:]
                self.assertEqual(command[0], '/usr/bin/env')
                self.assertNotIn('-i', command)
                if harness == 'codex':
                    harness_index = command.index('codex')
                    self.assertEqual(command[harness_index:harness_index + 8], [
                        'codex', '--no-daemon', '-m', model, '-c', 'features.computer_use=false',
                        '-c', 'features.browser_use=false',
                    ])
                forwarded = dict(part.split('=', 1) for part in command[1:command.index(harness)])
                self.assertEqual(forwarded, {
                    'TRACEPARENT': parent,
                    'CLAUDE_CODE_ENABLE_TELEMETRY': '1',
                    'OTEL_EXPORTER_OTLP_ENDPOINT': 'http://127.0.0.1:4318',
                    'OTEL_EXPORTER_OTLP_PROTOCOL': 'http/protobuf',
                    'OTEL_TRACES_EXPORTER': 'otlp',
                })

    def test_interactive_launch_rejects_remote_otlp_and_ignores_ambient_parent(self):
        parent = '00-' + 'a' * 32 + '-' + 'b' * 16 + '-01'
        self.transport.environ = {
            'TRACEPARENT': parent,
            'CLAUDE_CODE_ENABLE_TELEMETRY': '1',
            'OTEL_EXPORTER_OTLP_ENDPOINT': 'https://example.invalid:4318',
        }
        for task_parent in (None, parent):
            with self.subTest(task_parent=task_parent):
                spec = task() if task_parent is None else task(traceparent=task_parent)
                self.transport.start(spec)
                argv = [argv for argv, _ in self.fake.calls if argv[1] == 'run'][-1]
                command = argv[argv.index('--') + 1:]
                if task_parent is None:
                    self.assertEqual(command[0], 'claude')
                else:
                    self.assertEqual(command[:3], ['/usr/bin/env', 'TRACEPARENT=' + parent, 'claude'])
                self.assertFalse(any(part.startswith(('OTEL_', 'CLAUDE_CODE_ENABLE_TELEMETRY=')) for part in command))

    def test_start_resolves_home_once_uses_absolute_paths_and_launches_interactive_claude_and_codex(self):
        seen = []
        specs = [task(), task(harness='codex', model='gpt-5.3-codex')]
        for spec in specs:
            self.fake.before_run = lambda s=spec: seen.append(self.transport.store.read(s.run_id)['state'])
            handle = self.transport.start(spec)
            self.assertEqual(handle.terminal, 'laptop-fixture/t42')
            self.assertEqual(self.transport.store.read(spec.run_id)['state'], 'running')
        self.assertEqual(seen, ['starting', 'starting'])
        calls = [argv for argv, _ in self.fake.calls]
        self.assertEqual(sum(argv[-2:] == ['printenv', 'HOME'] for argv in calls), 1)
        fetches = [argv for argv in calls if '+refs/heads/main:refs/remotes/origin/main' in argv]
        self.assertEqual(len(fetches), 2)
        self.assertTrue(all(BASE in argv and '--timeout' in argv and 'core.hooksPath=/dev/null' in argv for argv in fetches))
        for argv in calls:
            source_index = argv.index('-c') + 1 if 'python3' in argv and '-c' in argv else -1
            self.assertFalse(any('~' in part for i, part in enumerate(argv) if i != source_index), argv)
            for flag in ('--cwd', '--add-dir'):
                if flag in argv:
                    value = argv[argv.index(flag) + 1]
                    self.assertTrue(value == LAPTOP_HOME or value.startswith(LAPTOP_HOME + '/'), value)
        launches = [argv for argv in calls if argv[1] == 'run']
        self.assertEqual(len(launches), 2)
        forbidden = {'--no-notify', '--add-dir', '--restricted', '--strict-mcp-config', '--disallowedTools',
                     '--permission-mode', '--permission-prompts', '--trust-workspace',
                     'CLAUDE_CODE_SANDBOXED', '-p', '-s', '--sandbox', 'env', '/usr/bin/env', 'exec-runner'}
        for spec, launch in zip(specs, launches):
            self.assertIn('--bg', launch)
            self.assertIn('--outlive-parent', launch)
            self.assertIn('--name', launch)
            self.assertEqual(launch[launch.index('--name') + 1], 'exec-' + spec.run_id[:8])
            self.assertTrue(any(part.startswith('worktree=' + LAPTOP_HOME + '/') for part in launch))
            self.assertFalse(forbidden.intersection(launch), launch)
            cmd = launch[launch.index('--') + 1:]
            run_dir = f'{LAPTOP_HOME}/.worktrees/{spec.repo}/{spec.branch}/.exec'
            if spec.harness == 'claude':
                self.assertEqual(cmd[:4], ['claude', '--model', spec.model, '--settings'])
                self.assertEqual(json.loads(cmd[4]), {'promptSuggestionEnabled': False})
                self.assertEqual(len(cmd), 5)
            else:
                self.assertEqual(cmd, ['codex', '--no-daemon', '-m', spec.model, '-c', 'features.computer_use=false',
                                       '-c', 'features.browser_use=false'])
            prime_send = next(argv for argv in calls if argv[1] == 'send' and spec.run_id[:8] in argv[-1])
            prompt = prime_send[-1]
            self.assertIn(f'{run_dir}/brief.md', prompt)
            self.assertIn(f'{run_dir}/report.md', prompt)
            self.assertIn('.exec/', prompt)
            self.assertIn('hc send mini-fixture/orch', prompt)
            self.assertIn(spec.branch, prompt)
            self.assertIn('Herdr Changes panel', prompt)
            self.assertNotIn('lazygit', prompt.lower())
            self.assertNotIn('~', prompt)
        writes = [argv[-1] for argv in calls if argv[1:3] == ['file', 'write']]
        brief_writes = [path for path in writes if path.endswith('/.exec/brief.md')]
        exclude_writes = [path for path in writes if path.endswith('/info/exclude')]
        self.assertEqual(len(brief_writes), 2)
        self.assertEqual(len(exclude_writes), 1)  # Idempotent across runs on same repo.
        self.assertIn(b'/.exec/\n', self.fake.files[f'{MAIN_CHECKOUT}/.git/info/exclude'])
        self.assertFalse(any(path.endswith(('.claude.json', 'config.toml', 'exec-runner', 'task.json')) for path in writes))

    def test_invalid_remote_home_is_rejected_and_not_cached(self):
        for bad in ('relative/path\n', '/Users/owner/../escape\n', '~/home\n', '\n'):
            with self.subTest(bad=bad):
                self.fake.remote_home = bad
                with self.assertRaisesRegex(ExecutorError, 'INVALID_REMOTE_HOME'):
                    self.transport.resolve_home()
                self.assertIsNone(self.transport.home)
        with self.assertRaises(ExecutorError):
            absolute_remote('/Users/x', '~/.worktrees')

    def test_read_only_trust_check_claude_and_codex_missing_untrusted_malformed_and_zero_writes(self):
        cases = [
            ('claude', 'claude-sonnet-4-5-20250929', f'{LAPTOP_HOME}/.claude.json', None),
            ('claude', 'claude-sonnet-4-5-20250929', f'{LAPTOP_HOME}/.claude.json', claude_trusted(accepted=False)),
            ('claude', 'claude-sonnet-4-5-20250929', f'{LAPTOP_HOME}/.claude.json', claude_trusted(path='/other/repo')),
            ('claude', 'claude-sonnet-4-5-20250929', f'{LAPTOP_HOME}/.claude.json', b'{bad json'),
            ('codex', 'gpt-5.3-codex', f'{LAPTOP_HOME}/.codex/config.toml', None),
            ('codex', 'gpt-5.3-codex', f'{LAPTOP_HOME}/.codex/config.toml', codex_trusted(level='untrusted')),
            ('codex', 'gpt-5.3-codex', f'{LAPTOP_HOME}/.codex/config.toml', codex_trusted(path='/other/repo')),
            ('codex', 'gpt-5.3-codex', f'{LAPTOP_HOME}/.codex/config.toml', b'[broken toml'),
        ]
        for harness, model, config_path, content in cases:
            with self.subTest(harness=harness, content=content):
                fake = FakeHC()
                if content is None:
                    fake.files.pop(config_path, None)
                else:
                    fake.files[config_path] = content
                transport = LaptopTransport(self.repos, settings=SETTINGS, command=fake,
                                            state_root=self.root / f'trust-{harness}-{len(fake.calls)}')
                with self.assertRaises(ExecutorError) as ctx:
                    transport.start(task(harness=harness, model=model))
                self.assertEqual(ctx.exception.code, 'MAIN_CHECKOUT_UNTRUSTED')
                self.assertIn(MAIN_CHECKOUT, str(ctx.exception))
                self.assertFalse(any(argv[1:3] == ['file', 'write'] for argv, _ in fake.calls))
                self.assertFalse(any(argv[1] == 'run' for argv, _ in fake.calls))
                self.assertFalse(any('worktree' in argv for argv, _ in fake.calls))

    def test_blocked_surfaces_non_scrolling_screen_never_sends_force_and_resumes_when_cleared(self):
        spec = task()
        handle = self.transport.start(spec)
        self.fake.calls.clear()
        self.fake.screen = b'Allow command?\x1b[33m [y/n]\n'
        self.set_terminal(spec, state='live', agent_state='blocked', kind='permission')
        self.assertEqual(self.transport.status(handle), RunState.BLOCKED)
        prompt = self.transport.blocked_prompt(handle)
        self.assertEqual(prompt['terminal'], 'laptop-fixture/t42')
        self.assertEqual(prompt['name'], 'exec-' + spec.run_id[:8])
        self.assertEqual(prompt['kind'], 'permission')
        self.assertEqual(prompt['screen'], 'Allow command? [y/n]\n')
        stream = self.transport.stream(handle)
        event = next(stream)
        self.assertEqual(event['type'], 'blocked')
        self.assertEqual(event['name'], 'exec-' + spec.run_id[:8])
        self.assertEqual(event['kind'], 'permission')
        self.assertEqual(event['screen'], 'Allow command? [y/n]\n')
        stream.close()
        reads = [argv for argv, _ in self.fake.calls if argv[1] == 'read']
        self.assertTrue(reads and all(argv[2:4] == ['--lines', '0'] for argv in reads))
        self.assertFalse(any(argv[1] in ('send', 'keys') or '--force' in argv for argv, _ in self.fake.calls))
        # Operator clears the prompt in Herdr -> returns to running.
        self.set_terminal(spec, state='live', agent_state='working')
        self.assertEqual(self.transport.status(handle), RunState.RUNNING)
        self.assertIsNone(self.transport.blocked_prompt(handle))

    def test_blocked_state_prompt_and_stream_retain_only_bounded_screen_excerpt(self):
        # Detection uses the full visible screen, even if the prompt is outside
        # the retained excerpt. State and blocked events retain recent lines only.
        screen = ('Earlier output: do you want to proceed? [y/n]\n'
                  + 'omitted context\n' * 6
                  + '\n'.join('\x1b[33m' + str(i) * 250 + '\x1b[0m' for i in range(5)) + '\n')
        expected = '\n'.join(str(i) * 200 for i in range(5)) + '\n'
        for agent_state in ('blocked', None):
            with self.subTest(agent_state=agent_state):
                spec = task()
                handle = self.transport.start(spec)
                self.fake.screen = screen.encode()
                self.set_terminal(spec, agent_state=agent_state, kind='permission')
                self.assertEqual(self.transport.status(handle), RunState.BLOCKED)
                stored = self.transport.store.read(spec.run_id)
                self.assertEqual(stored['blocked_screen'], expected)
                self.assertEqual(self.transport.blocked_prompt(handle)['screen'], expected)
                stream = self.transport.stream(handle)
                self.assertEqual(next(stream)['screen'], expected)
                stream.close()
                self.assertNotIn('Earlier output', json.dumps(stored))
                self.assertEqual(len(expected.splitlines()), 5)
                self.assertTrue(all(len(line) <= 200 for line in expected.splitlines()))

    def test_idle_completion_uses_top_level_turn_with_nested_fallback(self):
        for nested in (False, True):
            with self.subTest(nested=nested):
                spec = task()
                # Real hc output carries turn beside status. Retain support for
                # older nested-turn fixtures, and prefer top-level on conflict.
                launch = {'address': 't42', 'state': 'live', 'status': {'state': 'idle'}}
                if nested:
                    launch['status']['turn'] = 3
                else:
                    launch['turn'] = 3
                    launch['status']['turn'] = 99
                self.fake.terminal_info['laptop-fixture/t42'] = {**launch, 'address': 'laptop-fixture/t42'}
                self.fake.run_handler = lambda argv: completed(argv, stdout=json.dumps(launch).encode())
                handle = self.transport.start(spec)
                stored = self.transport.store.read(spec.run_id)
                self.assertEqual(stored['launch_turn'], 3)
                self.fake.files[stored['out'] + '/report.md'] = b'Done\n'
                for turn, expected_state in [(3, RunState.RUNNING), (4, RunState.SUCCEEDED)]:
                    self.set_terminal(spec, agent_state='idle', turn=turn)
                    for row in (self.fake.rows[0], self.fake.terminal_info[handle.terminal]):
                        if nested:
                            row['status']['turn'] = row.pop('turn')
                        else:
                            row['status']['turn'] = 99 if turn == 3 else 0
                    self.assertEqual(self.transport.status(handle), expected_state)

    def test_done_idle_and_report_md_detection_steering_and_child_report(self):
        spec = task()
        handle = self.transport.start(spec)
        stored = self.transport.store.read(spec.run_id)
        report_path = stored['out'] + '/report.md'
        # Startup idle before turn advancement does not complete.
        self.set_terminal(spec, state='live', agent_state='idle', turn=0)
        self.assertEqual(self.transport.status(handle), RunState.RUNNING)
        # Working advances the turn; idle without report.md still running.
        self.set_terminal(spec, state='live', agent_state='working', turn=1)
        self.assertEqual(self.transport.status(handle), RunState.RUNNING)
        self.set_terminal(spec, state='live', agent_state='idle', turn=1)
        self.assertEqual(self.transport.status(handle), RunState.RUNNING)
        # If operator steers back to working even with report.md present, keep waiting.
        self.fake.files[report_path] = b'Summary\x1b[31m clean\n'
        self.set_terminal(spec, state='live', agent_state='working', turn=2)
        self.assertEqual(self.transport.status(handle), RunState.RUNNING)
        # Once idle/done after turn advancement with report.md present -> succeeded.
        self.set_terminal(spec, state='live', agent_state='done', turn=2)
        self.assertEqual(self.transport.status(handle), RunState.SUCCEEDED)
        # Terminal state remains final even if laptop later disconnects.
        self.fake.online = False
        self.assertEqual(self.transport.status(handle), RunState.SUCCEEDED)

        # Child hc send report (mark_reported) + idle + report.md also completes cleanly.
        self.fake.online = True
        spec2 = task()
        handle2 = self.transport.start(spec2)
        stored2 = self.transport.store.read(spec2.run_id)
        self.fake.files[stored2['out'] + '/report.md'] = b'Done via hc send\n'
        self.transport.mark_reported(handle2, 'exec done')
        self.set_terminal(spec2, state='live', agent_state='idle')
        self.assertEqual(self.transport.status(handle2), RunState.SUCCEEDED)

    def test_offline_queued_and_cancel_does_not_launch_or_contact_remote_exec(self):
        self.fake.online = False
        spec = task()
        handle = self.transport.start(spec)
        self.assertEqual(self.transport.status(handle), RunState.QUEUED)
        self.transport.cancel(handle)
        self.assertEqual(self.transport.status(handle), RunState.CANCELLED)
        self.assertFalse(any(argv[1] in ('exec', 'run', 'kill') for argv, _ in self.fake.calls))

    def test_sleep_outcome_unknown_and_wake_reconcile_without_relaunch(self):
        self.fake.drop_run = True
        spec = task()
        handle = self.transport.start(spec)
        self.assertEqual(self.transport.store.read(spec.run_id)['state'], 'outcome_unknown')
        before = sum(argv[1] == 'run' for argv, _ in self.fake.calls)
        self.transport.start(spec)
        self.assertEqual(sum(argv[1] == 'run' for argv, _ in self.fake.calls), before)
        # Wake into running.
        self.set_terminal(spec, state='live', agent_state='working')
        self.assertEqual(self.transport.status(handle), RunState.RUNNING)
        # Mid-run sleep -> outcome_unknown.
        self.fake.online = False
        self.assertEqual(self.transport.status(handle), RunState.OUTCOME_UNKNOWN)
        # Wake into blocked.
        self.fake.online = True
        self.set_terminal(spec, state='live', agent_state='blocked', kind='question')
        self.assertEqual(self.transport.status(handle), RunState.BLOCKED)
        # Sleep again, wake with missing terminal -> stays outcome_unknown.
        self.fake.rows = []
        self.fake.terminal_info.clear()
        self.assertEqual(self.transport.status(handle), RunState.OUTCOME_UNKNOWN)

    def test_collect_mirrors_report_records_head_and_diff_stat_and_keeps_worktree_open(self):
        spec = task()
        handle = self.transport.start(spec)
        state = self.transport.store.read(spec.run_id)
        self.fake.files[state['out'] + '/report.md'] = b'Report\x1b[31m clean\n'
        self.set_terminal(spec, state='live', agent_state='done', turn=1)
        self.assertEqual(self.transport.status(handle), RunState.SUCCEEDED)
        res = self.transport.collect(handle)
        self.assertEqual(res.status, 'succeeded')
        self.assertEqual(res.head_sha, HEAD)
        self.assertIsNone(res.patch_sha256)
        self.assertIsNone(res.patch_bytes)
        self.assertIsNone(res.patch_path)
        self.assertIsNone(res.usage)
        self.assertIn('1 file changed', res.diff_stat)
        self.assertEqual((self.root / 'handoff' / spec.run_id / 'report.md').read_text(), 'Report clean\n')
        self.assertFalse((self.root / 'handoff' / spec.run_id / 'changes.patch').exists())
        saved_result = json.loads((self.root / 'handoff' / spec.run_id / 'result.json').read_text())
        self.assertIsNone(saved_result['patch_sha256'])
        self.assertIsNone(saved_result['usage'])
        # collect() never kills/rms terminal, removes worktree, or deletes branch.
        self.assertFalse(any(argv[1] in ('kill', 'rm') for argv, _ in self.fake.calls))
        self.assertFalse(any('remove' in argv or '-D' in argv for argv, _ in self.fake.calls))
        # Oversized report is rejected.
        self.fake.files[state['out'] + '/report.md'] = b'x' * (MAX_REPORT + 1)
        with self.assertRaisesRegex(ExecutorError, 'ARTIFACT_TOO_LARGE'):
            self.transport.collect(handle)

    def test_cleanup_order_kills_live_session_rms_removes_worktree_deletes_exec_branch_and_refuses_non_exec(self):
        spec = task()
        handle = self.transport.start(spec)
        state = self.transport.store.read(spec.run_id)
        self.fake.files[state['out'] + '/report.md'] = b'All done\n'
        self.set_terminal(spec, state='live', agent_state='done', turn=1)
        self.assertEqual(self.transport.status(handle), RunState.SUCCEEDED)
        with self.assertRaisesRegex(ExecutorError, 'COLLECT_FIRST'):
            self.transport.cleanup(handle)
        self.transport.collect(handle)
        start_idx = len(self.fake.calls)
        self.transport.cleanup(handle)
        self.assertTrue(self.transport.store.read(spec.run_id)['cleaned'])
        cleanup_calls = [argv for argv, _ in self.fake.calls[start_idx:]]
        # Verify strict order: get(live) -> kill -> get(finished) -> rm -> worktree remove (no --force) -> branch -D exec/* -> rm -rf out
        actions = []
        for argv in cleanup_calls:
            if argv[1] in ('get', 'kill', 'rm'):
                actions.append(argv[1])
            elif argv[1] == 'exec' and 'worktree' in argv and 'remove' in argv:
                self.assertIn('core.hooksPath=/dev/null', argv)
                self.assertNotIn('--force', argv)
                actions.append('worktree-remove')
            elif argv[1] == 'exec' and 'branch' in argv and '-D' in argv:
                self.assertIn('core.hooksPath=/dev/null', argv)
                self.assertEqual(argv[-1], spec.branch)
                actions.append('branch-delete')
        self.assertEqual(actions, ['get', 'kill', 'get', 'rm', 'worktree-remove', 'branch-delete'])

        # Refuses dirty worktree without --force or killing/removing anything.
        spec_dirty = task()
        handle_dirty = self.transport.start(spec_dirty)
        self.transport.store.update(spec_dirty.run_id, 'succeeded', collected=True)
        self.set_terminal(spec_dirty, state='live', agent_state='done', turn=1)
        self.fake.worktree_dirty = True
        before_dirty = len(self.fake.calls)
        with self.assertRaises(ExecutorError) as dirty_ctx:
            self.transport.cleanup(handle_dirty)
        self.assertEqual(dirty_ctx.exception.code, 'DIRTY_WORKTREE')
        self.assertIn('uncommitted.py', str(dirty_ctx.exception))
        dirty_calls = [argv for argv, _ in self.fake.calls[before_dirty:]]
        self.assertFalse(any(argv[1] in ('kill', 'rm') or '--force' in argv or 'remove' in argv or '-D' in argv for argv in dirty_calls))
        # Also catches git worktree remove failing due to dirty worktree if dirtied after status check.
        self.fake.worktree_dirty = False
        self.fake.worktree_remove_dirty = True
        with self.assertRaises(ExecutorError) as dirty_rm_ctx:
            self.transport.cleanup(handle_dirty)
        self.assertEqual(dirty_rm_ctx.exception.code, 'DIRTY_WORKTREE')
        self.fake.worktree_remove_dirty = False

        # Run failed before worktree add cleans up without remote_git checks.
        fake_pre = FakeHC()
        fake_pre.remote_ancestor = False
        transport_pre = LaptopTransport(self.repos, settings=SETTINGS, command=fake_pre,
                                        state_root=self.root / 'pre-wt', handoff_root=self.root / 'handoff-pre',
                                        sleep=self.sleeps.append)
        spec_pre = task()
        with self.assertRaises(ExecutorError):
            transport_pre.start(spec_pre)
        handle_pre = transport_pre.store.handle(spec_pre.run_id)
        before_pre = len(fake_pre.calls)
        transport_pre.cleanup(handle_pre, dismiss_failed=True)
        self.assertTrue(transport_pre.store.read(spec_pre.run_id)['cleaned'])
        self.assertFalse(any('git' in argv for argv, _ in fake_pre.calls[before_pre:]))

        # Refuses non-exec/* branch without mutating anything.
        spec2 = task()
        handle2 = self.transport.start(spec2)
        stored2 = self.transport.store.read(spec2.run_id)
        stored2['task']['branch'] = 'main'
        self.transport.store.update(spec2.run_id, 'succeeded', task=stored2['task'], collected=True)
        before = len(self.fake.calls)
        with self.assertRaisesRegex(ExecutorError, 'REFUSE_NON_EXEC_BRANCH'):
            self.transport.cleanup(handle2)
        self.assertEqual(len(self.fake.calls), before)

        # Refuses hc rm if terminal stays live after kill.
        spec3 = task()
        handle3 = self.transport.start(spec3)
        self.transport.store.update(spec3.run_id, 'succeeded', collected=True)
        self.set_terminal(spec3, state='live', agent_state='done', turn=1)
        self.fake.stay_live_after_kill = True
        before3 = len(self.fake.calls)
        with self.assertRaisesRegex(ExecutorError, 'TERMINAL_STILL_LIVE'):
            self.transport.cleanup(handle3)
        self.assertFalse(any(argv[1] == 'rm' for argv, _ in self.fake.calls[before3:]))

    def test_stream_wait_exit_9_surfaces_blocked_and_nonzero_exit_maps_to_failed(self):
        # Exit 9 from hc wait transitions stream cleanly to 'blocked' event (not outcome_unknown).
        spec = task()
        handle = self.transport.start(spec)
        self.set_terminal(spec, state='live', agent_state='working')
        def wait_blocks(argv):
            self.fake.screen = b'Approve tool? [y/n]\n'
            self.set_terminal(spec, state='live', agent_state='blocked', kind='permission')
            return completed(argv, 9, stderr=b'{"error":{"kind":"blocked"}}')
        self.fake.wait_handler = wait_blocks
        stream = self.transport.stream(handle)
        first = next(stream)
        self.assertEqual(first['type'], 'snapshot')
        second = next(stream)
        self.assertEqual(second['type'], 'blocked')
        self.assertEqual(second['kind'], 'permission')
        self.assertIn('Approve tool?', second['screen'])
        stream.close()
        self.assertEqual(self.transport.store.read(spec.run_id)['state'], 'blocked')

        # Non-zero exit code (e.g. 1) from hc wait maps to terminal 'failed' (not outcome_unknown).
        spec2 = task()
        handle2 = self.transport.start(spec2)
        self.set_terminal(spec2, state='live', agent_state='working')
        def wait_crashes(argv):
            self.set_terminal(spec2, state='finished', agent_state=None, exit_code=1)
            return completed(argv, 1)
        self.fake.wait_handler = wait_crashes
        events = list(self.transport.stream(handle2))
        assert_executor_event(self, events[-1], {'type': 'state', 'run_id': spec2.run_id, 'state': 'failed'}, spec2.run_id, 'hc')
        self.assertEqual(self.transport.store.read(spec2.run_id)['state'], 'failed')

    def test_stream_only_calls_hc_wait_while_working_and_backs_off_when_idle_done_or_blocked(self):
        spec = task()
        handle = self.transport.start(spec)
        stored = self.transport.store.read(spec.run_id)
        # Idle without report.md -> no hc wait, exponential backoff 5 -> 10 -> 20 -> 30.
        self.set_terminal(spec, state='live', agent_state='idle', turn=0)
        self.sleeps.clear()
        calls = 0
        def sleep_and_finish(seconds):
            nonlocal calls
            self.sleeps.append(seconds)
            calls += 1
            if calls == 4:
                self.fake.files[stored['out'] + '/report.md'] = b'done\n'
                self.set_terminal(spec, state='live', agent_state='done', turn=1)
        self.transport.sleep = sleep_and_finish
        before_waits = sum(argv[1] == 'wait' for argv, _ in self.fake.calls)
        events = list(self.transport.stream(handle))
        self.assertEqual(events[-1]['state'], 'succeeded')
        self.assertEqual(self.sleeps, [5.0, 10.0, 20.0, 30.0])
        self.assertEqual(sum(argv[1] == 'wait' for argv, _ in self.fake.calls), before_waits)

        # Blocked also backs off without calling hc wait.
        spec2 = task()
        handle2 = self.transport.start(spec2)
        self.set_terminal(spec2, state='live', agent_state='blocked', kind='question')
        self.sleeps.clear()
        b_calls = 0
        def sleep_blocked(seconds):
            nonlocal b_calls
            self.sleeps.append(seconds)
            b_calls += 1
            if b_calls == 2:
                self.set_terminal(spec2, state='finished', agent_state=None, exit_code=1)
        self.transport.sleep = sleep_blocked
        before_waits2 = sum(argv[1] == 'wait' for argv, _ in self.fake.calls)
        events2 = list(self.transport.stream(handle2))
        self.assertEqual(events2[0]['type'], 'blocked')
        self.assertEqual(events2[-1]['state'], 'failed')
        self.assertEqual(self.sleeps, [5.0, 10.0])
        self.assertEqual(sum(argv[1] == 'wait' for argv, _ in self.fake.calls), before_waits2)

    def test_failed_worktree_kept_until_dismissed_and_cancel_kills_running_or_blocked(self):
        spec = task()
        handle = self.transport.start(spec)
        self.set_terminal(spec, state='live', agent_state='blocked', kind='permission')
        self.transport.cancel(handle)
        self.assertTrue(any(argv[1:] == ['kill', 'laptop-fixture/t42'] for argv, _ in self.fake.calls))
        self.assertEqual(self.transport.status(handle), RunState.CANCELLED)
        with self.assertRaisesRegex(ExecutorError, 'KEEP_FAILED_WORKTREE'):
            self.transport.cleanup(handle)
        self.transport.cleanup(handle, dismiss_failed=True)
        self.assertTrue(self.transport.store.read(spec.run_id)['cleaned'])

    def test_finished_process_without_report_is_failed_not_succeeded(self):
        spec = task()
        handle = self.transport.start(spec)
        self.set_terminal(spec, state='finished', agent_state=None, exit_code=0)
        self.assertEqual(self.transport.status(handle), RunState.FAILED)
        self.assertEqual(self.transport.store.read(spec.run_id)['error_code'], 'REPORT_MISSING')
        with self.assertRaisesRegex(ExecutorError, 'REPORT_MISSING'):
            self.transport.collect(handle)

    def test_laptop_double_checks_remote_trust_and_never_launches_bad_checkout(self):
        for attribute, value in [('remote_ancestor', False), ('remote_origin', b'git@github.com:fork/repo.git')]:
            with self.subTest(attribute=attribute):
                fake = FakeHC()
                setattr(fake, attribute, value)
                transport = LaptopTransport(self.repos, settings=SETTINGS, command=fake,
                                            state_root=self.root / attribute)
                with self.assertRaises(ExecutorError):
                    transport.start(task())
                self.assertFalse(any(argv[1] == 'run' for argv, _ in fake.calls))

    def test_router_derives_trust_and_parks_untrusted_without_laptop_fallback(self):
        laptop = Mock()
        router = ExecutorRouter(self.repos, laptop, command=self.fake, settings=SETTINGS, environ={})
        spec = task()
        router.start(spec)
        laptop.start.assert_called_once_with(spec)
        for foreign in (True, False):
            laptop.reset_mock()
            self.fake.git.ancestor = not foreign
            value = spec if foreign else task(repo='foreign/fork')
            with self.assertRaisesRegex(ExecutorError, 'CLOUD_NOT_CONFIGURED'):
                router.start(value)
            laptop.start.assert_not_called()
        self.fake.git.ancestor = True
        self.fake.git.dirty = True
        with self.assertRaisesRegex(ExecutorError, 'CLOUD_NOT_CONFIGURED'):
            router.start(spec)
        laptop.start.assert_not_called()

    def test_stream_drop_persists_outcome_unknown(self):
        spec = task()
        handle = self.transport.start(spec)
        self.set_terminal(spec, state='live', agent_state='working')
        stream = self.transport.stream(handle)
        self.assertEqual(next(stream)['type'], 'snapshot')
        original = self.transport.hc
        def unavailable(*args, **kwargs):
            if args[0] == 'wait':
                raise ExecutorError('TRANSPORT_UNAVAILABLE')
            return original(*args, **kwargs)
        self.transport.hc = unavailable
        self.assertEqual(next(stream)['state'], 'outcome_unknown')
        self.assertEqual(self.transport.store.read(spec.run_id)['state'], 'outcome_unknown')

    def test_remote_rows_with_null_or_missing_labels_reconcile_stream_collect_and_cancel(self):
        for labels in (None, False):
            with self.subTest(labels=labels):
                spec = task()
                handle = self.transport.start(spec)
                state = self.transport.store.read(spec.run_id)
                self.set_terminal(spec, state='live', agent_state='working', labels=labels)
                self.assertEqual(self.transport.status(handle), RunState.RUNNING)
                stream = self.transport.stream(handle)
                self.assertEqual(next(stream)['type'], 'snapshot')
                stream.close()
                self.fake.files[state['out'] + '/report.md'] = b'ok\n'
                self.set_terminal(spec, state='finished', agent_state=None, exit_code=0, labels=labels)
                self.assertEqual(self.transport.collect(handle).status, 'succeeded')

    def test_dirty_main_checkouts_do_not_block_fresh_clean_exec_worktree(self):
        self.fake.git.dirty = True
        self.fake.remote_dirty = True
        handle = self.transport.start(task())
        self.assertEqual(self.transport.store.read(handle.run_id)['state'], 'running')
        self.assertFalse(any('status' in argv for argv, _ in self.fake.git.calls))
        self.assertFalse(any('status' in argv for argv, _ in self.fake.calls))

    def test_cancel_during_preparation_is_checked_again_before_launch(self):
        spec = task()
        self.fake.on_brief_write = lambda: self.transport.store.update(spec.run_id, cancel_requested=True)
        handle = self.transport.start(spec)
        self.assertEqual(self.transport.status(handle), RunState.CANCELLED)
        self.assertFalse(any(argv[1] == 'run' for argv, _ in self.fake.calls))

    def test_orch_address_required_and_cross_machine(self):
        bad_settings = {k: v for k, v in SETTINGS.items() if k not in ('mini_machine', 'orch_terminal')}
        with self.assertRaisesRegex(ExecutorError, 'ORCH_ADDRESS_REQUIRED'):
            LaptopTransport(self.repos, settings=bad_settings, command=self.fake)
        with self.assertRaisesRegex(ExecutorError, 'ORCH_ADDRESS_REQUIRED'):
            LaptopTransport(self.repos, orch_address='orch', settings=bad_settings, command=self.fake)
        # Explicit orch_address works.
        transport = LaptopTransport(self.repos, orch_address='mini-fixture/t7', settings=bad_settings, command=self.fake)
        spec = task()
        cmd = interactive_harness_argv(spec, '/Users/x')
        self.assertNotIn('--add-dir', cmd)
        self.assertIn('hc send mini-fixture/t7', first_message(spec, '/Users/x/wt/.exec', transport.orch_address))

    def test_status_null_or_pre_turn_idle_with_dialog_surfaces_blocked_and_never_answers(self):
        # Pre-first-turn trust dialog while hc get reports status: null.
        spec = task()
        handle = self.transport.start(spec)
        self.fake.calls.clear()
        self.fake.screen = b'Adding a new directory\nIs this a directory you trust?\n1. Yes, proceed\n2. No, exit\n'
        self.set_terminal(spec, state='live', agent_state=None)
        self.assertEqual(self.transport.status(handle), RunState.BLOCKED)
        prompt = self.transport.blocked_prompt(handle)
        self.assertEqual(prompt['kind'], 'trust')
        self.assertIn('Is this a directory you trust?', prompt['screen'])
        stream = self.transport.stream(handle)
        event = next(stream)
        self.assertEqual(event['type'], 'blocked')
        self.assertEqual(event['kind'], 'trust')
        self.assertEqual(event['name'], 'exec-' + spec.run_id[:8])
        stream.close()
        self.assertFalse(any(argv[1] in ('send', 'keys') or '--force' in argv for argv, _ in self.fake.calls))

        # Pre-first-turn idle (turn 0) with a confirmation dialog also emits blocked.
        spec2 = task()
        handle2 = self.transport.start(spec2)
        self.fake.screen = b'Do you want to proceed? [y/n]\nEnter to confirm\n'
        self.set_terminal(spec2, state='live', agent_state='idle', turn=0)
        self.assertEqual(self.transport.status(handle2), RunState.BLOCKED)
        self.assertEqual(self.transport.blocked_prompt(handle2)['kind'], 'dialog')

        # status: null with normal startup banner stays running (no false positive),
        # backs off without hc wait, then surfaces blocked if a dialog appears next.
        spec3 = task()
        handle3 = self.transport.start(spec3)
        self.fake.screen = b'Claude Code v2.1\n> \n'
        self.set_terminal(spec3, state='live', agent_state=None)
        self.sleeps.clear()
        def show_dialog_on_sleep(seconds):
            self.sleeps.append(seconds)
            self.fake.screen = b'Quick safety check\nDo you trust the files in this folder?\n'
        self.transport.sleep = show_dialog_on_sleep
        before_waits = sum(argv[1] == 'wait' for argv, _ in self.fake.calls)
        stream3 = self.transport.stream(handle3)
        first = next(stream3)
        self.assertEqual(first['type'], 'snapshot')
        second = next(stream3)
        self.assertEqual(second['type'], 'blocked')
        self.assertEqual(second['kind'], 'trust')
        stream3.close()
        self.assertEqual(self.sleeps, [5.0])
        self.assertEqual(sum(argv[1] == 'wait' for argv, _ in self.fake.calls), before_waits)
        # Operator clears the dialog -> resumes running.
        self.fake.screen = b'working...\n'
        self.set_terminal(spec3, state='live', agent_state='working', turn=1)
        self.assertEqual(self.transport.status(handle3), RunState.RUNNING)
        self.assertIsNone(self.transport.blocked_prompt(handle3))

    def test_info_exclude_preserves_existing_lines_and_keeps_real_git_worktree_clean(self):
        # Preserves existing info/exclude lines when appending /.exec/.
        exclude_path = f'{MAIN_CHECKOUT}/.git/info/exclude'
        self.fake.files[exclude_path] = b'*.tmp'
        self.transport.start(task())
        self.assertEqual(self.fake.files[exclude_path], b'*.tmp\n/.exec/\n')

        # Real local git verification: /.exec/ in info/exclude hides brief/report
        # from git status and lets `git worktree remove` (without --force) succeed.
        from executors.exec_runner import Git
        repo = self.root / 'real-repo'
        repo.mkdir()
        git = Git(repo)
        git.run('init')
        (repo / 'README.md').write_text('hello\n')
        git.run('add', '--all')
        git.run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                '-c', 'commit.gpgsign=false', 'commit', '-m', 'base')
        wt = self.root / 'real-wt'
        git.run('worktree', 'add', '-b', 'exec/test-clean', str(wt))
        exclude = Path(Git(wt).run('rev-parse', '--path-format=absolute', '--git-path', 'info/exclude').stdout.decode().strip())
        exclude.parent.mkdir(parents=True, exist_ok=True)
        exclude.write_text('/.exec/\n')
        exec_dir = wt / '.exec'
        exec_dir.mkdir(mode=0o700)
        (exec_dir / 'brief.md').write_text('brief\n')
        (exec_dir / 'report.md').write_text('report\n')
        self.assertEqual(Git(wt).run('status', '--porcelain', '--untracked-files=normal').stdout, b'')
        git.run('worktree', 'remove', str(wt))
        self.assertFalse(wt.exists())

    def test_harness_bins_config_uses_absolute_laptop_paths_and_defaults_to_bare_names(self):
        custom_settings = {
            **SETTINGS,
            'harness_bins': {
                'claude': '/opt/local/bin/claude',
                'codex': '/Users/laptop-owner/.nvm/versions/node/v22.0.0/bin/codex',
            },
        }
        transport = LaptopTransport(
            self.repos, settings=custom_settings, command=self.fake,
            state_root=self.root / 'custom-bins', handoff_root=self.root / 'handoff-custom',
            sleep=self.sleeps.append, environ={},
        )
        transport.start(task())
        transport.start(task(harness='codex', model='gpt-5.3-codex'))
        launches = [argv[argv.index('--') + 1:] for argv, _ in self.fake.calls if argv[1] == 'run']
        self.assertEqual(launches[0][0], '/opt/local/bin/claude')
        self.assertEqual(launches[1], [
            '/Users/laptop-owner/.nvm/versions/node/v22.0.0/bin/codex', '--no-daemon', '-m', 'gpt-5.3-codex',
            '-c', 'features.computer_use=false', '-c', 'features.browser_use=false',
        ])
        with self.assertRaisesRegex(ExecutorError, 'EXECUTOR_CONFIG_INVALID'):
            LaptopTransport(self.repos, settings=SETTINGS, harness_bins={'codex': '~/.nvm/bin/codex'}, command=self.fake)

    def test_harness_not_found_on_hc_run_failure_missing_terminal_or_screen_error(self):
        # (a) hc run fails with spawn_failed -> HARNESS_NOT_FOUND naming binary (not outcome_unknown).
        spec = task(harness='codex', model='gpt-5.3-codex')
        self.fake.run_handler = lambda argv: completed(
            argv, 1, stderr=b'{"error":{"kind":"spawn_failed","message":"No such file or directory"}}',
        )
        with self.assertRaises(ExecutorError) as ctx:
            self.transport.start(spec)
        self.assertEqual(ctx.exception.code, 'HARNESS_NOT_FOUND')
        self.assertIn('codex', str(ctx.exception))
        stored = self.transport.store.read(spec.run_id)
        self.assertEqual(stored['state'], 'failed')
        self.assertEqual(stored['outcome'], 'harness_not_found')
        self.assertEqual(stored['error_code'], 'HARNESS_NOT_FOUND')
        self.assertIsNone(stored['terminal'])
        self.assertIn('codex', stored['error_detail'])

        # (b) hc run returns 0 without a terminal address and terminal never appears -> HARNESS_NOT_FOUND.
        spec2 = task(harness='codex', model='gpt-5.3-codex')
        self.fake.run_handler = lambda argv: completed(argv, 0, stdout=b'{}')
        self.fake.rows = []
        with self.assertRaises(ExecutorError) as ctx2:
            self.transport.start(spec2)
        self.assertEqual(ctx2.exception.code, 'HARNESS_NOT_FOUND')
        self.assertEqual(self.transport.store.read(spec2.run_id)['outcome'], 'harness_not_found')

        # (c) Live terminal with status null showing "command not found" -> failed with harness_not_found.
        self.fake.run_handler = None
        spec3 = task(harness='codex', model='gpt-5.3-codex')
        handle3 = self.transport.start(spec3)
        self.fake.screen = b'zsh: command not found: codex\n'
        self.set_terminal(spec3, state='live', agent_state=None)
        events3 = list(self.transport.stream(handle3))
        self.assertEqual(events3[-1]['state'], 'failed')
        self.assertEqual(events3[-1]['outcome'], 'harness_not_found')
        self.assertIn('codex', events3[-1]['error_detail'])
        self.assertEqual(self.transport.store.read(spec3.run_id)['error_code'], 'HARNESS_NOT_FOUND')

        # (d) Finished terminal with exit code 127 -> failed with harness_not_found.
        self.fake.screen = b'Ready\n'
        spec4 = task(harness='codex', model='gpt-5.3-codex')
        handle4 = self.transport.start(spec4)
        self.fake.screen = b'exec: codex: not found\n'
        self.set_terminal(spec4, state='finished', agent_state=None, exit_code=127)
        self.assertEqual(self.transport.status(handle4), RunState.FAILED)
        stored4 = self.transport.store.read(spec4.run_id)
        self.assertEqual(stored4['outcome'], 'harness_not_found')
        self.assertEqual(stored4['error_code'], 'HARNESS_NOT_FOUND')
        self.assertIn('codex', stored4['error_detail'])

    def test_cleanup_handles_no_terminal_for_launch_failed_and_outcome_unknown_and_refuses_non_exec(self):
        # Launch-failed (terminal=None, worktree_created=True) cleans up worktree + exec/* branch.
        spec = task(harness='codex', model='gpt-5.3-codex')
        self.fake.run_handler = lambda argv: completed(argv, 1, stderr=b'spawn_failed')
        with self.assertRaises(ExecutorError):
            self.transport.start(spec)
        handle = self.transport.store.handle(spec.run_id)
        with self.assertRaisesRegex(ExecutorError, 'KEEP_FAILED_WORKTREE'):
            self.transport.cleanup(handle)
        before = len(self.fake.calls)
        self.transport.cleanup(handle, dismiss_failed=True)
        self.assertTrue(self.transport.store.read(spec.run_id)['cleaned'])
        cleanup_calls = [argv for argv, _ in self.fake.calls[before:]]
        self.assertFalse(any(argv[1] in ('kill', 'rm') for argv in cleanup_calls))
        self.assertTrue(any('worktree' in argv and 'remove' in argv and '--force' not in argv for argv in cleanup_calls))
        self.assertTrue(any('branch' in argv and '-D' in argv and argv[-1] == spec.branch for argv in cleanup_calls))

        # outcome_unknown with no terminal (e.g. drop during hc run) cleans up worktree + exec/* branch.
        self.fake.run_handler = None
        self.fake.drop_run = True
        self.fake.rows = []
        spec2 = task()
        handle2 = self.transport.start(spec2)
        self.fake.drop_run = False
        self.assertEqual(self.transport.store.read(spec2.run_id)['state'], 'outcome_unknown')
        self.assertIsNone(self.transport.store.read(spec2.run_id)['terminal'])
        with self.assertRaisesRegex(ExecutorError, 'KEEP_FAILED_WORKTREE'):
            self.transport.cleanup(handle2)
        before2 = len(self.fake.calls)
        self.transport.cleanup(handle2, dismiss_failed=True)
        self.assertTrue(self.transport.store.read(spec2.run_id)['cleaned'])
        cleanup_calls2 = [argv for argv, _ in self.fake.calls[before2:]]
        self.assertFalse(any(argv[1] in ('kill', 'rm') for argv in cleanup_calls2))
        self.assertTrue(any('worktree' in argv and 'remove' in argv and '--force' not in argv for argv in cleanup_calls2))
        self.assertTrue(any('branch' in argv and '-D' in argv and argv[-1] == spec2.branch for argv in cleanup_calls2))

        # Still refuses non-exec/* branch on outcome_unknown no-terminal cleanup.
        self.fake.drop_run = True
        spec3 = task()
        handle3 = self.transport.start(spec3)
        self.fake.drop_run = False
        stored3 = self.transport.store.read(spec3.run_id)
        stored3['task']['branch'] = 'main'
        self.transport.store.update(spec3.run_id, task=stored3['task'])
        before3 = len(self.fake.calls)
        with self.assertRaisesRegex(ExecutorError, 'REFUSE_NON_EXEC_BRANCH'):
            self.transport.cleanup(handle3, dismiss_failed=True)
        self.assertEqual(len(self.fake.calls), before3)


class HcTransportFixture:
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.settings = {**SETTINGS, 'default_target': 'local'}
        self.repos = {'console': Repository(Path('/srv/controller/console'), 'personal/console/main',
                      {'local': '/srv/local/console', 'workstation': 'projects/console'})}

    def transport(self, target='local', *, settings=None):
        fake = FakeHC(machine=target)
        repo = self.repos['console'].path_for(target, SETTINGS['laptop_machine'])
        repo = absolute_remote(LAPTOP_HOME, repo)
        fake.main_checkout = repo
        fake.files[f'{LAPTOP_HOME}/.claude.json'] = claude_trusted(repo)
        fake.files[f'{LAPTOP_HOME}/.codex/config.toml'] = codex_trusted(repo)
        transport = HcTransport(self.repos, target=target, settings=settings or self.settings, command=fake,
                                state_root=self.root / target / 'runs', handoff_root=self.root / target / 'handoff',
                                environ={}, sleep=lambda _: None)
        return transport, fake

    def terminal(self, transport, fake, spec, *, status=None, state='live'):
        address = transport.address('t42')
        row = {'address': address, 'name': 'exec-' + spec.run_id[:8], 'state': state,
               'exit_code': 0 if state == 'finished' else None,
               'status': {'state': status} if status else None, 'turn': 1, 'labels': None}
        fake.rows = [row]; fake.terminal_info[address] = dict(row)
        return address

class HcTransportTests(HcTransportFixture, unittest.TestCase):
    def test_local_launch_uses_core_home_bare_addresses_and_one_trust_fetch(self):
        transport, fake = self.transport()
        fake.remote_ancestor = False  # A second remote trust pass would reject this.
        spec = task(); handle = transport.start(spec)
        stored = transport.store.read(spec.run_id)
        self.assertEqual((handle.transport, handle.target, handle.terminal), ('hc', 'local', 't42'))
        self.assertEqual(stored['repo_path'], '/srv/local/console')
        self.assertTrue(stored['worktree'].startswith(LAPTOP_HOME + '/.worktrees/'))
        self.assertEqual(transport.orch_address, 'orch')
        self.assertEqual(len([argv for argv, _ in fake.git.calls if 'fetch' in argv]), 1)
        self.assertTrue(all(argv[argv.index('-C') + 1] == '/srv/local/console' for argv, _ in fake.git.calls))
        self.assertFalse(any('--on' in argv or argv[1] == 'machine' for argv, _ in fake.calls))
        self.assertFalse(any(argv[1] == 'exec' and 'fetch' in argv for argv, _ in fake.calls))
        self.assertIn(['hc', 'ls', '--json'], [argv for argv, _ in fake.calls])
        run = next(argv for argv, _ in fake.calls if argv[1] == 'run')
        self.assertIn('hc send orch', next(argv[-1] for argv, _ in fake.calls if argv[1] == 'send'))
        self.assertEqual(fake.files[stored['out'] + '/brief.md'], spec.brief.encode())
        self.assertIn(b'/.exec/', fake.files['/srv/local/console/.git/info/exclude'])
        self.assertTrue(any('chmod' in argv and '0600' in argv for argv, _ in fake.calls))
        self.assertEqual(transport.resolve_home(), LAPTOP_HOME)
        self.assertEqual(sum('printenv' in argv for argv, _ in fake.calls), 1)
        self.assertIsInstance(transport, ExecutorTransport)
        self.assertFalse(HcTransport.__abstractmethods__)

    def test_named_target_uses_machine_map_and_scopes_all_remote_calls(self):
        transport, fake = self.transport('workstation')
        spec = task(); handle = transport.start(spec)
        self.assertEqual((handle.target, handle.terminal), ('workstation', 'workstation/t42'))
        self.assertEqual(transport.store.read(spec.run_id)['repo_path'], LAPTOP_HOME + '/projects/console')
        self.assertEqual(transport.orch_address, 'mini-fixture/orch')
        commands = [argv for argv, _ in fake.calls]
        for argv in commands:
            if argv[1] in ('exec', 'file', 'run'):
                self.assertEqual(argv[argv.index('--on') + 1], 'workstation')
        self.assertTrue(any('fetch' in argv for argv in commands))
        self.terminal(transport, fake, spec, status='working')
        self.assertEqual(transport.status(handle), RunState.RUNNING)
        self.assertEqual(transport.address('t42'), 'workstation/t42')
        with self.assertRaisesRegex(ExecutorError, 'INVALID_TERMINAL'):
            transport.address('other/t42')

    def test_local_collection_and_cleanup_keep_reports_and_use_only_local_commands(self):
        transport, fake = self.transport(); spec = task(); handle = transport.start(spec)
        stored = transport.store.read(spec.run_id)
        self.terminal(transport, fake, spec, status='done')
        fake.files[stored['out'] + '/report.md'] = b'done locally\n'
        self.assertEqual(transport.status(handle), RunState.SUCCEEDED)
        result = transport.collect(handle)
        self.assertEqual(result.head_sha, HEAD)
        self.assertEqual((transport.handoff / spec.run_id / 'report.md').read_bytes(), b'done locally\n')
        transport.cleanup(handle)
        self.assertTrue(transport.store.read(spec.run_id)['cleaned'])
        commands = [argv for argv, _ in fake.calls]
        self.assertIn(['hc', 'kill', 't42'], commands)
        self.assertIn(['hc', 'rm', 't42'], commands)
        self.assertTrue(any('worktree' in argv and 'remove' in argv for argv in commands))
        self.assertFalse(any('--on' in argv for argv in commands))

    def test_target_defaults_orch_resolution_and_invalid_addresses(self):
        transport, _ = self.transport()
        for raw in ('workstation/t42', 'local/t42', '../t42', 't42\n', ''):
            with self.subTest(raw=raw), self.assertRaisesRegex(ExecutorError, 'INVALID_TERMINAL'):
                transport.address(raw)
        base = {'trusted_repositories': {}}
        self.assertEqual(HcTransport({}, settings=base, environ={}).target, 'local')
        self.assertEqual(HcTransport({}, settings=base, environ={}).orch_address, 'orch')
        self.assertEqual(HcTransport({}, settings=base, environ={'HC_TERMINAL_ID': 't7'}).orch_address, 't7')
        self.assertEqual(HcTransport({}, settings={**base, 'orch_terminal': 't8'}, environ={'HC_TERMINAL_ID': 't7'}).orch_address, 't8')
        self.assertEqual(HcTransport({}, settings=self.settings, environ={}).target, 'local')
        self.assertEqual(LaptopTransport({}, settings=self.settings, environ={}).target, SETTINGS['laptop_machine'])
        with self.assertRaisesRegex(ExecutorError, 'LAPTOP_MACHINE_REQUIRED'):
            LaptopTransport({}, settings=base)
        for target in ('cloud', 'bad/path', '', 'x' * 65, 3):
            with self.subTest(target=target), self.assertRaisesRegex(ExecutorError, 'INVALID_TARGET'):
                HcTransport({}, target=target, settings=base)
        for address in ('mini/orch', 'bad\n'):
            with self.assertRaisesRegex(ExecutorError, 'ORCH_ADDRESS_REQUIRED'):
                HcTransport({}, target='local', orch_address=address, settings=base)

    def test_listing_never_crosses_local_or_named_target_scope(self):
        local, fake = self.transport()
        rows = [{'address': 't42', 'machine': None, 'labels': None},
                {'address': 'workstation/t42', 'machine': None},
                {'address': 't43', 'machine': 'workstation'},
                {'address': 'other/t44'}, {'address': ''}]
        fake.rows = rows
        self.assertEqual(local.find_task_terminals(task().run_id), rows[:1])
        remote, fake = self.transport('workstation'); fake.rows = rows
        self.assertEqual(remote.find_task_terminals(task().run_id), rows[1:3])

    def test_offline_local_run_stays_queued_and_never_prepares_or_launches(self):
        transport, fake = self.transport(); fake.online = False
        handle = transport.start(task())
        self.assertEqual(transport.status(handle), RunState.QUEUED)
        self.assertEqual(handle.target, 'local')
        self.assertEqual([argv for argv, _ in fake.calls], [['hc', 'ls', '--json']])

    def test_untrusted_local_ref_fails_before_mutation(self):
        transport, fake = self.transport(); fake.git.ancestor = False
        with self.assertRaises(ExecutorError) as failure:
            transport.start(task())
        self.assertEqual(failure.exception.code, 'UNTRUSTED_REF')
        self.assertEqual(fake.calls, [])

    def test_failed_or_dirty_git_status_stops_before_terminal_and_worktree_mutation(self):
        for target in ('local', 'workstation'):
            for code, dirty, expected in ((128, False, 'GIT_FAILED'), (0, True, 'DIRTY_WORKTREE')):
                transport, fake = self.transport(target); spec = task(); handle = transport.start(spec)
                self.terminal(transport, fake, spec, status='done')
                transport.store.update(spec.run_id, 'succeeded', collected=True)
                fake.worktree_status_code = code; fake.worktree_dirty = dirty
                before = len(fake.calls)
                with self.subTest(target=target, code=code), self.assertRaises(ExecutorError) as failure:
                    transport.cleanup(handle)
                self.assertEqual(failure.exception.code, expected)
                commands = [argv for argv, _ in fake.calls[before:]]
                self.assertTrue(any('status' in argv for argv in commands))
                self.assertFalse(any(argv[1] in ('kill', 'rm') or 'remove' in argv or '-D' in argv for argv in commands))
                self.assertFalse(transport.store.read(spec.run_id).get('cleaned', False))
        transport, fake = self.transport(); handle = transport.start(task())
        transport.store.update(handle.run_id, 'succeeded', collected=True, worktree=None)
        before = len(fake.calls)
        with self.assertRaises(ExecutorError) as failure:
            transport.cleanup(handle)
        self.assertEqual(failure.exception.code, 'GIT_FAILED')
        self.assertEqual(len(fake.calls), before)

    def test_local_trust_and_permission_screens_are_read_only_for_both_harnesses(self):
        for harness, model in (('claude', 'claude-sonnet-5-5'), ('codex', 'gpt-5.4')):
            for screen, status in ((b'Is this a directory you trust?\n', None),
                                   (b'Allow this command? [y/n]\n', 'blocked')):
                transport, fake = self.transport()
                spec = task(harness=harness, model=model); handle = transport.start(spec)
                self.terminal(transport, fake, spec, status=status)
                fake.screen = screen; before = len(fake.calls)
                with self.subTest(harness=harness, status=status):
                    self.assertEqual(transport.status(handle), RunState.BLOCKED)
                    self.assertTrue(transport.blocked_prompt(handle)['screen'])
                commands = [argv for argv, _ in fake.calls[before:]]
                self.assertFalse(any(argv[1] in ('send', 'keys', 'run', 'kill') or argv[1:3] == ['file', 'write'] for argv in commands))

    def test_legacy_hc_state_uses_saved_machine_even_with_default_target_local(self):
        transport, fake = self.transport('workstation'); spec = task(); handle = transport.start(spec)
        self.terminal(transport, fake, spec, status='working')
        state = transport.store.read(spec.run_id)
        state.pop('transport'); state.pop('target')
        atomic_json(transport.store.root / spec.run_id / 'state.json', state)
        recovered = transport.store.handle(spec.run_id, settings=self.settings)
        self.assertEqual((recovered.transport, recovered.target), ('hc', 'workstation'))
        self.assertEqual(transport.status(recovered), RunState.RUNNING)
        local = HcTransport(self.repos, target='local', settings=self.settings, command=fake,
                            state_root=transport.store.root)
        before = len(fake.calls)
        for action in (local.status, local.cleanup, local.cancel, local.blocked_prompt, local.mark_reported):
            with self.assertRaisesRegex(ExecutorError, 'RUN_TARGET_MISMATCH'):
                action(recovered)
        self.assertEqual(len(fake.calls), before)
        transport.store.update(spec.run_id, 'succeeded', collected=True)
        transport.cleanup(recovered)
        self.assertTrue(transport.store.read(spec.run_id)['cleaned'])

    def test_queued_v4_laptop_record_never_becomes_cloud_or_local(self):
        settings = {**self.settings, 'laptop_machine': 'workstation'}
        transport, fake = self.transport('workstation', settings=settings)
        spec = task()
        state = {'state': 'queued', 'task': spec.to_dict(), 'terminal': None, 'worktree': None,
                 'cancel_requested': False, 'collected': False}
        atomic_json(transport.store.root / spec.run_id / 'state.json', state)
        fake.online = False
        handle = transport.store.handle(spec.run_id, settings=settings)
        self.assertEqual((handle.transport, handle.target), ('hc', 'workstation'))
        self.assertEqual(transport.start(spec).target, 'workstation')
        self.assertFalse(any(argv[1] == 'run' or 'worktree' in argv for argv, _ in fake.calls))
        with self.assertRaisesRegex(ExecutorError, 'LEGACY_TARGET_UNKNOWN'):
            infer_run_routing(state, {'default_target': 'local'})

    def test_remote_cloud_json_cannot_override_a_legacy_hc_record(self):
        store = StateStore(self.root / 'runs')
        remote_out = self.root / 'remote-worktree' / '.exec'; remote_out.mkdir(parents=True)
        (remote_out / 'cloud.json').write_text('{}')
        spec = task()
        state = {'state': 'running', 'task': spec.to_dict(), 'name': 'exec-fixture',
                 'harness_bin': 'claude', 'terminal': 'workstation/t42', 'worktree': '/srv/worktree',
                 'out': str(remote_out)}
        atomic_json(store.root / spec.run_id / 'state.json', state)
        handle = store.handle(spec.run_id, settings=self.settings)
        self.assertEqual((handle.transport, handle.target), ('hc', 'workstation'))


class InteractiveTransportTests(HcTransportFixture, unittest.TestCase):
    def assert_error(self, code, operation, *args, **kwargs):
        with self.assertRaises(ExecutorError) as failure:
            operation(*args, **kwargs)
        self.assertEqual(failure.exception.code, code)

    def test_launch_labels_keep_authoritative_identity_and_caller_metadata(self):
        for target in ('local', 'workstation', SETTINGS['laptop_machine']):
            transport, fake = self.transport(target)
            spec = task(labels={'role': 'planning', 'brief': '/srv/briefs/plan.md',
                                'task': 'review plan', 'milestone': 'one=two'})
            handle = transport.start(spec)
            run = next(argv for argv, _ in fake.calls if argv[1] == 'run')
            labels = dict(run[i + 1].split('=', 1) for i, arg in enumerate(run) if arg == '--label')
            self.assertEqual(labels, {**dict(spec.labels), 'exec.run_id': spec.run_id,
                'exec.transport': 'hc', 'exec.target': target, 'executor': 'laptop' if target == SETTINGS['laptop_machine'] else target,
                'repo': spec.repo, 'branch': spec.branch, 'worktree': handle.worktree})
            self.assertIsInstance(transport, InteractiveTransport)
            self.assertEqual(transport.capabilities, {'interactive', 'send', 'attach', 'labels'})
        transport, fake = self.transport(); spec = task(); transport.start(spec)
        run = next(argv for argv, _ in fake.calls if argv[1] == 'run')
        labels = dict(run[i + 1].split('=', 1) for i, arg in enumerate(run) if arg == '--label')
        self.assertEqual(labels['task'], spec.run_id)
        self.assertEqual(labels['role'], 'executor')
        self.assertEqual(labels['brief'], transport.store.read(spec.run_id)['out'] + '/brief.md')

    def test_primary_label_lookup_wins_and_legacy_fallback_stays_target_scoped(self):
        transport, fake = self.transport(); run_id = task().run_id
        current = {'address': 't42', 'labels': None}
        legacy = {'address': 't43', 'labels': None}
        foreign = {'address': 'workstation/t42', 'labels': None}
        primary_key, legacy_key = 'exec.run_id=' + run_id, 'task=' + run_id
        fake.label_rows = {primary_key: [foreign, current], legacy_key: [legacy]}
        self.assertEqual(transport.find_task_terminals(run_id), [current])
        self.assertEqual([argv[-1] for argv, _ in fake.calls], [primary_key])
        fake.calls.clear(); fake.label_rows[primary_key] = [foreign]
        self.assertEqual(transport.find_task_terminals(run_id), [legacy])
        self.assertEqual([argv[-1] for argv, _ in fake.calls], [primary_key, legacy_key])
        fake.label_rows[legacy_key] = []
        self.assertEqual(transport.find_task_terminals(run_id), [])

    def test_complete_snapshots_support_primary_and_v4_lookup_without_queries(self):
        transport, fake = self.transport(); run_id = task().run_id
        current = {'address': 't42', 'labels': {'exec.run_id': run_id, 'task': 'human phrase'}}
        legacy = {'address': 't43', 'labels': {'task': run_id}}
        collision = {'address': 't44', 'labels': {'exec.run_id': 'different-run', 'task': run_id}}
        foreign = {'address': 'workstation/t45', 'labels': None}
        self.assertEqual(transport.find_task_terminals(run_id, terminals_snapshot={'terminals': [current, legacy, foreign]}), [current])
        self.assertEqual(transport.find_task_terminals(run_id, terminals_snapshot=[legacy, collision, foreign]), [legacy])
        self.assertEqual(transport.find_task_terminals(run_id, terminals_snapshot=[collision]), [])
        self.assertEqual(fake.calls, [])
        # Even a server-side v4 filter must not override a known foreign exec.run_id.
        fake.label_rows = {'task=' + run_id: [collision]}
        self.assertEqual(transport.find_task_terminals(run_id), [])

    def test_opaque_snapshot_labels_use_server_filters_and_do_not_hide_duplicates(self):
        transport, fake = self.transport(); run_id = task().run_id
        known = {'address': 't42', 'labels': {'exec.run_id': run_id}}
        opaque = {'address': 't43', 'labels': None}
        fake.label_rows = {'exec.run_id=' + run_id: [known, opaque]}
        self.assertEqual(transport.find_task_terminals(run_id, terminals_snapshot=[known, opaque]), [known, opaque])
        self.assertEqual(len(fake.calls), 1)
        fake.calls.clear(); fake.label_rows = {'task=' + run_id: [opaque]}
        self.assertEqual(transport.find_task_terminals(run_id, terminals_snapshot=[opaque]), [opaque])
        self.assertEqual([argv[-1] for argv, _ in fake.calls], ['exec.run_id=' + run_id, 'task=' + run_id])

    def test_status_reuses_shared_terminal_and_machine_snapshots_for_multiple_runs(self):
        for target in ('local', 'workstation'):
            transport, fake = self.transport(target); handles = []; rows = []
            for i in range(2):
                spec = task(); handle = transport.start(spec); handles.append(handle)
                address = transport.address('t' + str(42 + i))
                transport.store.update(spec.run_id, terminal=address)
                labels = {'exec.run_id': spec.run_id, 'task': 'human phrase'} if i == 0 else {'task': spec.run_id}
                row = {'address': address, 'state': 'live', 'status': {'state': 'working'}, 'labels': labels}
                rows.append(row); fake.terminal_info[address] = row
            fake.terminal_info.update({row['address']: row for row in rows})
            snapshot = {'terminals': rows}; machines = {'machines': [{'name': target, 'state': 'connected'}]}
            before = len(fake.calls)
            for handle in handles:
                self.assertEqual(transport.status(handle, terminals_snapshot=snapshot, machines_snapshot=machines), RunState.RUNNING)
            commands = [argv for argv, _ in fake.calls[before:]]
            self.assertEqual([argv[1] for argv in commands], ['get', 'get'])

    def test_empty_disconnected_and_malformed_snapshots_fail_closed_without_discovery(self):
        for target, terminals, machines in (('local', [], []), ('workstation', [], []),
                                            ('local', {}, []), ('workstation', [], {})):
            transport, fake = self.transport(target); handle = transport.start(task()); before = len(fake.calls)
            self.assertEqual(transport.status(handle, terminals_snapshot=terminals, machines_snapshot=machines), RunState.OUTCOME_UNKNOWN)
            self.assertEqual(len(fake.calls), before)
        transport, fake = self.transport(); spec = task(); handle = transport.start(spec)
        duplicate = [{'address': 't42', 'labels': {'exec.run_id': spec.run_id}},
                     {'address': 't43', 'labels': {'exec.run_id': spec.run_id}}]
        self.assertEqual(transport.status(handle, terminals_snapshot=duplicate), RunState.OUTCOME_UNKNOWN)

    def test_send_refuses_stored_blocked_and_disabled_runs_without_hc_input(self):
        transport, fake = self.transport(); handle = transport.start(task())
        transport.store.update(handle.run_id, 'blocked')
        before = len(fake.calls)
        self.assert_error('RUN_BLOCKED', transport.send, handle, 'next task')
        self.assertEqual(len(fake.calls), before)
        transport.store.update(handle.run_id, 'running', send_disabled=True, send_disabled_reason='permission rules require approval')
        self.assert_error('SEND_DISABLED', transport.send, handle, 'next task')
        self.assertEqual(len(fake.calls), before)

    def test_idle_and_done_steering_use_expected_hc_guards_for_each_osc_harness(self):
        for target in ('local', 'workstation'):
            for harness, model in (('claude', 'claude-sonnet-5-5'), ('codex', 'gpt-5.4')):
                for status in ('idle', 'done'):
                    transport, fake = self.transport(target)
                    spec = task(harness=harness, model=model); handle = transport.start(spec)
                    address = self.terminal(transport, fake, spec, status=status)
                    before = len(fake.calls); self.assertIsNone(transport.send(handle, 'next task'))
                    commands = [argv for argv, _ in fake.calls[before:]]
                    self.assertEqual(commands[-1], ['hc', 'send', *(['--if', 'idle'] if status == 'idle' else []), '--', address, 'next task'])
                    self.assertEqual([argv[1] for argv in commands], ['get', 'read', 'send'])
                    self.assertFalse(any('--force' in argv or argv[1] == 'keys' for argv in commands))

    def test_option_shaped_messages_are_literal_payloads_after_the_separator(self):
        transport, fake = self.transport(); spec = task(); handle = transport.start(spec)
        for status in ('idle', 'done'):
            self.terminal(transport, fake, spec, status=status)
            for message in ('-h', '--help', '--force', '--json'):
                transport.send(handle, message)
                argv = fake.calls[-1][0]
                separator = argv.index('--')
                self.assertEqual(argv[separator + 1:], ['t42', message])
                self.assertNotIn('--force', argv[1:separator])
                self.assertEqual(argv[1:separator], ['send', *(['--if', 'idle'] if status == 'idle' else [])])

    def test_trust_and_permission_prompts_block_steering_for_each_harness(self):
        for harness, model in (('claude', 'claude-sonnet-5-5'), ('codex', 'gpt-5.4')):
            for status, screen in ((None, b'Is this a directory you trust?\n'),
                                   ('idle', b'Do you trust the files in this folder?\n'),
                                   ('done', b'Do you want to allow this command? [y/n]\n'),
                                   ('blocked', b'Approve command? [y/n]\n')):
                transport, fake = self.transport(); spec = task(harness=harness, model=model)
                handle = transport.start(spec); self.terminal(transport, fake, spec, status=status)
                fake.screen = screen; before = len(fake.calls)
                self.assert_error('RUN_BLOCKED', transport.send, handle, 'next task')
                self.assertEqual(transport.store.read(handle.run_id)['state'], 'blocked')
                self.assertTrue(transport.blocked_prompt(handle)['screen'])
                self.assertFalse(any(argv[1] in ('send', 'keys') for argv, _ in fake.calls[before:]))

    def test_send_races_never_force_or_retry_and_blocked_excerpts_are_bounded(self):
        for returncode, expected in ((9, 'RUN_BLOCKED'), (10, 'SESSION_NOT_IDLE'), (1, 'HC_FAILED')):
            transport, fake = self.transport(); spec = task(); handle = transport.start(spec)
            self.terminal(transport, fake, spec, status='idle')
            def race(argv):
                fake.screen = ('unrelated output\n' + 'x' * 400 + '\n' * 2 + 'Approve command? [y/n]\n').encode()
                return completed(argv, returncode)
            fake.send_handler = race; before = len(fake.calls)
            self.assert_error(expected, transport.send, handle, 'next task')
            commands = [argv for argv, _ in fake.calls[before:]]
            self.assertEqual(sum(argv[1] == 'send' for argv in commands), 1)
            self.assertFalse(any('--force' in argv or argv[1] == 'keys' for argv in commands))
            if returncode == 9:
                state = transport.store.read(handle.run_id)
                self.assertEqual(state['state'], 'blocked')
                self.assertLessEqual(len(state['blocked_screen'].splitlines()), 5)
                self.assertTrue(all(len(line) <= 200 for line in state['blocked_screen'].splitlines()))

    def test_busy_unknown_exited_cleaned_or_invalid_steering_is_never_delivered(self):
        for status in ('working', 'error', None):
            transport, fake = self.transport(); spec = task(); handle = transport.start(spec)
            self.terminal(transport, fake, spec, status=status); before = len(fake.calls)
            self.assert_error('SESSION_NOT_IDLE', transport.send, handle, 'next task')
            self.assertFalse(any(argv[1] == 'send' for argv, _ in fake.calls[before:]))
        transport, fake = self.transport(); spec = task(); handle = transport.start(spec)
        self.terminal(transport, fake, spec, state='finished')
        self.assert_error('RUN_NOT_RUNNING', transport.send, handle, 'next task')
        transport.store.update(handle.run_id, cleaned=True)
        before = len(fake.calls)
        self.assert_error('RUN_NOT_RUNNING', transport.send, handle, 'next task')
        self.assertEqual(len(fake.calls), before)
        transport.store.update(handle.run_id, cleaned=False)
        for message in ('', '   ', None):
            self.assert_error('INVALID_MESSAGE', transport.send, handle, message)

    def test_malformed_live_state_and_unreadable_screens_never_receive_text(self):
        for payload in (b'{bad json', b'[]'):
            transport, fake = self.transport(); handle = transport.start(task())
            original = transport.hc
            def malformed(*args, **kwargs):
                return completed(args, stdout=payload) if args[0] == 'get' else original(*args, **kwargs)
            transport.hc = malformed
            before = len(fake.calls)
            self.assert_error('HC_FAILED', transport.send, handle, 'next task')
            self.assertFalse(any(argv[1] == 'send' for argv, _ in fake.calls[before:]))
        for status, expected in (('idle', 'HC_FAILED'), ('blocked', 'RUN_BLOCKED')):
            transport, fake = self.transport(); spec = task(); handle = transport.start(spec)
            self.terminal(transport, fake, spec, status=status)
            original = transport.hc
            def unreadable(*args, **kwargs):
                if args[0] == 'read':
                    if kwargs.get('check', True):
                        raise ExecutorError('HC_FAILED')
                    return completed(args, 1)
                return original(*args, **kwargs)
            transport.hc = unreadable
            before = len(fake.calls)
            self.assert_error(expected, transport.send, handle, 'next task')
            self.assertFalse(any(argv[1] == 'send' for argv, _ in fake.calls[before:]))
            if status == 'blocked':
                self.assertEqual(transport.store.read(handle.run_id)['blocked_screen'], '')

    def test_attach_is_read_only_and_cancel_revalidates_saved_terminal_addresses(self):
        for target in ('local', 'workstation'):
            transport, fake = self.transport(target); spec = task(); handle = transport.start(spec)
            before = len(fake.calls)
            self.assertEqual(transport.attach_target(handle), {'kind': 'hc', 'address': transport.address('t42')})
            self.assertEqual(len(fake.calls), before)
            transport.status = Mock(return_value=RunState.RUNNING)
            transport.store.update(handle.run_id, terminal='other/t42')
            self.assert_error('INVALID_TERMINAL', transport.cancel, handle)
            self.assert_error('INVALID_TERMINAL', transport.attach_target, handle)
            self.assert_error('INVALID_TERMINAL', transport.send, handle, 'next task')
            self.assertEqual(len(fake.calls), before)
            transport.store.update(handle.run_id, terminal='t42')
            transport.cancel(handle)
            self.assertEqual(fake.calls[-1][0], ['hc', 'kill', transport.address('t42')])
            transport.store.update(handle.run_id, cleaned=True)
            self.assertIsNone(transport.attach_target(handle))
        transport, fake = self.transport(); spec = task()
        transport.store.create(spec, transport='hc', target='local')
        self.assertIsNone(transport.attach_target(transport.store.handle(spec.run_id)))

    def test_existing_open_completed_session_can_receive_a_new_milestone(self):
        transport, fake = self.transport(); spec = task(); handle = transport.start(spec)
        self.terminal(transport, fake, spec, status='done')
        transport.store.update(handle.run_id, 'succeeded', collected=True)
        transport.send(handle, 'next milestone')
        self.assertEqual(transport.store.read(handle.run_id)['state'], 'succeeded')
        self.assertEqual(fake.calls[-1][0], ['hc', 'send', '--', 't42', 'next milestone'])

    def test_router_builds_cached_targets_with_the_existing_transport_backend_and_roots(self):
        template, fake = self.transport(SETTINGS['laptop_machine'])
        template.environ = {'OTEL_EXPORTER_OTLP_ENDPOINT': 'http://127.0.0.1:4318'}
        fake.files[f'{LAPTOP_HOME}/.claude.json'] = claude_trusted('/srv/local/console')
        router = ExecutorRouter(self.repos, template, command=FakeGit(), settings=self.settings, environ={})
        local = router.hc_transport('local')
        self.assertIs(local, router.hc_transport('local'))
        self.assertIs(router.hc_transport(SETTINGS['laptop_machine']), template)
        self.assertIs(local.command, fake)
        self.assertIs(local.environ, template.environ)
        self.assertEqual(local.store.root, template.store.root)
        self.assertEqual(local.handoff, template.handoff)
        handle = router.start(task(target='local'))
        self.assertEqual((handle.target, handle.terminal), ('local', 't42'))
        router = ExecutorRouter(self.repos, command=fake, settings=self.settings, environ={})
        self.assertIs(router.hc_transport('local').command, fake)

    def test_direct_transport_refuses_a_conflicting_explicit_target_before_preparation(self):
        transport, fake = self.transport()
        self.assert_error('RUN_TARGET_MISMATCH', transport.start, task(target='workstation'))
        self.assertEqual(fake.calls, []); self.assertEqual(fake.git.calls, [])


class TargetRouterTests(unittest.TestCase):
    def setUp(self):
        self.repos = {'console': Repository(Path('/srv/controller/console'), 'repos/console')}
        self.settings = {**SETTINGS, 'default_target': 'local'}
        self.git = FakeGit(); self.laptop = Mock(); self.cloud = Mock()
        self.targets = {target: Mock() for target in ('local', 'workstation')}
        self.factory = Mock(side_effect=lambda target: self.targets[target])
        self.router = ExecutorRouter(self.repos, self.laptop, self.cloud, command=self.git,
                                     settings=self.settings, environ={}, hc_factory=self.factory)

    def test_trusted_work_honors_explicit_targets_and_default_precedence(self):
        for target in ('local', 'workstation', SETTINGS['laptop_machine'], 'cloud'):
            spec = task(target=target)
            self.router.start(spec)
            selected = self.cloud if target == 'cloud' else self.laptop if target == SETTINGS['laptop_machine'] else self.targets[target]
            selected.start.assert_called_with(spec)
        self.router.start(task()); self.targets['local'].start.assert_called()
        self.assertEqual(self.factory.call_count, 2)  # Cached per named/local transport.
        for settings, expected in ((SETTINGS, SETTINGS['laptop_machine']),
                                    ({'trusted_repositories': SETTINGS['trusted_repositories']}, 'local'),
                                    ({**self.settings, 'default_target': 'cloud'}, 'cloud')):
            factory = Mock(); cloud = Mock()
            router = ExecutorRouter(self.repos, cloud=cloud, command=FakeGit(), settings=settings, environ={}, hc_factory=factory)
            router.start(task())
            if expected == 'cloud':
                cloud.start.assert_called_once(); factory.assert_not_called()
            else:
                factory.assert_called_once_with(expected)

    def test_explicit_hc_targets_refuse_untrusted_or_dirty_sources_without_cloud_fallback(self):
        for target in ('local', 'workstation'):
            for scenario in ('unknown-repo', 'foreign-origin', 'foreign-ref', 'dirty'):
                git = FakeGit(); cloud = Mock(); factory = Mock()
                value = task(target=target, repo='foreign/repo') if scenario == 'unknown-repo' else task(target=target)
                if scenario == 'foreign-origin': git.origin = b'git@github.com:foreign/repo.git'
                if scenario == 'foreign-ref': git.ancestor = False
                if scenario == 'dirty': git.dirty = True
                router = ExecutorRouter(self.repos, cloud=cloud, command=git, settings=self.settings, environ={}, hc_factory=factory)
                with self.subTest(target=target, scenario=scenario), self.assertRaises(ExecutorError) as failure:
                    router.start(value)
                self.assertEqual(failure.exception.code, 'DIRTY_WORKTREE' if scenario == 'dirty' else 'UNTRUSTED_REF')
                cloud.start.assert_not_called(); factory.assert_not_called()

    def test_only_automatic_or_explicit_cloud_routing_may_send_untrusted_work_to_cloud(self):
        for dirty in (False, True):
            self.git.ancestor = dirty; self.git.dirty = dirty
            spec = task()
            self.router.start(spec)
            self.cloud.start.assert_called_with(spec)
            self.factory.assert_not_called(); self.laptop.start.assert_not_called()
        self.git.calls.clear()
        spec = task(target='cloud', repo='foreign/repo')
        self.router.start(spec)
        self.cloud.start.assert_called_with(spec)
        self.assertEqual(self.git.calls, [])

    def test_git_errors_are_not_silently_rerouted_and_invalid_defaults_fail_closed(self):
        self.git.fail = 'fetch'
        with self.assertRaises(ExecutorError) as failure:
            self.router.start(task())
        self.assertEqual(failure.exception.code, 'GIT_FAILED')
        self.cloud.start.assert_not_called(); self.factory.assert_not_called()
        for target in (['local'], 'bad/path'):
            router = ExecutorRouter(self.repos, command=FakeGit(), settings={**self.settings, 'default_target': target},
                                    environ={}, hc_factory=self.factory)
            with self.assertRaisesRegex(ExecutorError, 'INVALID_TARGET'):
                router.start(task())
        with self.assertRaisesRegex(ExecutorError, 'INVALID_TARGET'):
            self.router.hc_transport([])


class FakeClock:
    def __init__(self):
        self.now = 1000.0; self.sleeps = []
    def __call__(self):
        return self.now
    def sleep(self, seconds):
        self.sleeps.append(seconds); self.now += seconds


class PrimingTests(HcTransportFixture, unittest.TestCase):
    def prepare(self, harness='claude', *, target='local', screen=None, settings=None):
        transport, fake = self.transport(target, settings=settings)
        clock = FakeClock(); transport.monotonic = clock; transport.wall_clock = clock
        transport.sleep = clock.sleep; transport.auto_prime = False
        fake.screen = (OPENCODE_IDLE if harness == 'opencode' else b'Ready\n') if screen is None else screen
        options = {'harness': harness, 'model': {'claude': 'claude-sonnet-5-5', 'codex': 'gpt-5.4', 'opencode': 'provider/model-1'}[harness]}
        if harness == 'opencode': options['agent'] = 'managed'
        return transport, fake, clock, task(**options)

    def error(self, code, operation, *args, **kwargs):
        with self.assertRaises(ExecutorError) as failure:
            operation(*args, **kwargs)
        self.assertEqual(failure.exception.code, code)

    def test_bare_harness_flags_and_claude_settings_have_no_positional_brief(self):
        for harness in ('claude', 'codex', 'opencode'):
            _, _, _, spec = self.prepare(harness)
            argv = interactive_harness_argv(spec, '/srv/agent', binary='/opt/bin/' + harness,
                                           claude_additional_dirs=['handoff', '/srv/reports'])
            self.assertEqual(argv[0], '/opt/bin/' + harness)
            self.assertFalse(set(argv) & {'--auto', '--add-dir', '--permission-mode', '--dangerously-skip-permissions'})
            self.assertNotIn(spec.brief, argv)
            if harness == 'claude':
                self.assertEqual(json.loads(argv[-1]), {'promptSuggestionEnabled': False,
                                                       'permissions': {'additionalDirectories': ['/srv/agent/handoff', '/srv/reports']}})
                self.assertEqual(json.loads(interactive_harness_argv(spec, '/srv/agent')[-1]), {'promptSuggestionEnabled': False})
            elif harness == 'codex':
                self.assertEqual(argv[1:], ['--no-daemon', '-m', spec.model, '-c', 'features.computer_use=false', '-c', 'features.browser_use=false'])
            else:
                self.assertEqual(argv[1:], ['--agent', 'managed', '-m', spec.model])
        from types import SimpleNamespace
        value = SimpleNamespace(harness='opencode', model='provider/model-1', agent=None)
        self.error('AGENT_REQUIRED', interactive_harness_argv, value, '/srv/agent')

    def test_two_phase_start_and_explicit_no_prime_write_the_brief_before_delivery(self):
        for harness in ('claude', 'codex'):
            transport, fake, clock, spec = self.prepare(harness)
            handle = transport.start(spec, auto_prime=False)
            state = transport.store.read(spec.run_id)
            self.assertFalse(state['primed']); self.assertFalse(any(argv[1] == 'send' for argv, _ in fake.calls))
            self.assertEqual(fake.files[state['out'] + '/brief.md'], spec.brief.encode())
            self.assertEqual(transport.prime(handle), RunState.RUNNING)
            state = transport.store.read(spec.run_id)
            self.assertTrue(state['primed']); self.assertIn('primed_at', state)
            send = next(argv for argv, _ in fake.calls if argv[1] == 'send')
            self.assertEqual(send[-1], first_message(spec, state['out'], transport.orch_address))
            self.assertEqual(send[1:5], ['send', '--if', 'idle', '--'])
            self.assertEqual(clock.sleeps, [])
            commands = [argv for argv, _ in fake.calls]
            self.assertLess(next(i for i, argv in enumerate(commands) if argv[1:3] == ['file', 'write'] and argv[-1].endswith('/brief.md')),
                            next(i for i, argv in enumerate(commands) if argv[1] == 'send'))

    def test_each_harness_starts_blocked_on_trust_without_any_input_then_can_prime_after_clear(self):
        for harness in ('claude', 'codex', 'opencode'):
            transport, fake, _, spec = self.prepare(harness, screen=b'Is this a directory you trust?\n')
            handle = transport.start(spec, auto_prime=True)
            state = transport.store.read(spec.run_id)
            self.assertEqual(state['state'], 'blocked'); self.assertFalse(state['primed'])
            self.assertEqual(transport.blocked_prompt(handle)['kind'], 'trust')
            self.assertFalse(any(argv[1] in ('send', 'keys') for argv, _ in fake.calls))
            fake.screen = OPENCODE_IDLE if harness == 'opencode' else b'Ready\n'
            self.assertEqual(transport.prime(handle), RunState.RUNNING)
            self.assertTrue(transport.store.read(spec.run_id)['primed'])
            before = len(fake.calls)
            self.error('ALREADY_PRIMED', transport.prime, handle)
            self.assertEqual(len(fake.calls), before)

    def test_opencode_permission_and_question_chrome_are_blocked_but_prose_is_ignored(self):
        screens = [(b'Permission required\nRun command?\nAllow once  Allow always  Reject\n', 'permission'),
                   (b'Question\nChoose an answer\nenter select\n', 'question')]
        for screen, kind in screens:
            transport, fake, _, spec = self.prepare('opencode', screen=screen)
            handle = transport.start(spec, auto_prime=True)
            self.assertEqual(transport.blocked_prompt(handle)['kind'], kind)
            self.assertFalse(transport.store.read(handle.run_id)['primed'])
            self.assertFalse(any(argv[1] in ('send', 'keys') for argv, _ in fake.calls))
        prose = b'The plan discusses reject and allow once, and the Question tool.\n' + OPENCODE_IDLE
        self.assertIsNone(detect_opencode_dialog(prose.decode()))
        transport, fake, clock, spec = self.prepare('opencode', screen=prose)
        handle = transport.start(spec, auto_prime=True)
        self.assertTrue(transport.store.read(handle.run_id)['primed'])
        self.assertEqual(clock.sleeps, [.5, 1.0])
        self.assertEqual(sum(argv[1] == 'send' for argv, _ in fake.calls), 1)

    def test_opencode_ask_rules_disable_steering_after_the_one_safe_initial_prime(self):
        transport, fake, clock, spec = self.prepare('opencode')
        handle = transport.start(spec, auto_prime=True); state = transport.store.read(handle.run_id)
        self.assertTrue(state['send_disabled']); self.assertEqual(state['send_disabled_reason'], 'opencode_ask_permissions')
        self.assertTrue(state['primed']); self.assertEqual(clock.sleeps, [.5, 1.0])
        probe = next(argv for argv, _ in fake.calls if argv[-2:] == ['agent', 'list'])
        self.assertEqual(probe[probe.index('--cwd') + 1], state['worktree'])
        self.assertFalse(any(argv[1:3] == ['file', 'write'] and argv[-1].endswith(('opencode.json', '.claude.json', 'config.toml')) for argv, _ in fake.calls))
        before = len(fake.calls)
        self.error('SEND_DISABLED', transport.send, handle, 'another milestone')
        self.error('ALREADY_PRIMED', transport.prime, handle)
        self.assertEqual(len(fake.calls), before)

    def test_opencode_no_ask_requirement_refuses_before_launch(self):
        transport, fake, _, spec = self.prepare('opencode', settings={**self.settings, 'opencode_require_no_ask': True})
        self.error('OPENCODE_ASK_PERMISSIONS', transport.start, spec)
        state = transport.store.read(spec.run_id)
        self.assertEqual(state['state'], 'failed'); self.assertTrue(state['worktree_created'])
        self.assertFalse(any(argv[1] == 'run' for argv, _ in fake.calls))

    def test_non_osc_steering_requires_a_fresh_idle_footer_and_dialog_free_screen(self):
        transport, fake, _, spec = self.prepare('opencode')
        fake.opencode_agents['managed'] = [{'permission': '*', 'pattern': '*', 'action': 'allow'}]
        handle = transport.start(spec, auto_prime=True)
        self.assertFalse(transport.store.read(handle.run_id)['send_disabled'])
        before = len(fake.calls); transport.send(handle, '-h')
        self.assertEqual([argv[1] for argv, _ in fake.calls[before:]], ['get', 'read', 'send'])
        self.assertEqual(fake.calls[-1][0], ['hc', 'send', '--', 't42', '-h'])
        fake.screen = b'Same body\nctrl+p commands  esc interrupt\n'
        before = len(fake.calls); self.error('SESSION_NOT_IDLE', transport.send, handle, 'next')
        self.assertFalse(any(argv[1] == 'send' for argv, _ in fake.calls[before:]))
        fake.screen = b'Question\nenter select\n'
        self.error('RUN_BLOCKED', transport.send, handle, 'next')
        self.error('ALREADY_PRIMED', transport.prime, handle)

    def test_unknown_dialog_blank_or_busy_non_osc_screens_time_out_without_sending(self):
        for screen in (b'Unrecognized setup panel\nChoose a setup action\n', b'', 'ctrl+p commands\n⬝⬝ esc interrupt\n'.encode()):
            transport, fake, clock, spec = self.prepare('opencode', screen=screen)
            handle = transport.start(spec, auto_prime=True, prime_timeout_s=3)
            state = transport.store.read(handle.run_id)
            self.assertEqual(state['state'], 'running'); self.assertFalse(state['primed'])
            self.assertEqual(state['prime_error'], 'PRIME_TIMEOUT'); self.assertEqual(clock.now, 1003)
            self.assertFalse(any(argv[1] in ('send', 'keys') for argv, _ in fake.calls))

    def test_non_osc_readiness_restarts_after_a_busy_poll(self):
        transport, fake, clock, spec = self.prepare('opencode')
        screens = iter((b'esc interrupt\n', OPENCODE_IDLE, OPENCODE_IDLE))
        def sleep(seconds):
            clock.sleep(seconds); fake.screen = next(screens)
        transport.sleep = sleep
        handle = transport.start(spec, auto_prime=True)
        self.assertTrue(transport.store.read(handle.run_id)['primed'])
        self.assertEqual(clock.sleeps, [.5, 1.0, 2.0])

    def test_spinner_animation_does_not_hide_staleness_or_auto_complete_a_run(self):
        transport, fake, clock, spec = self.prepare('opencode', settings={**self.settings, 'stale_after_s': 2})
        handle = transport.start(spec, auto_prime=True)
        state = transport.store.read(handle.run_id); fake.files[state['out'] + '/report.md'] = b'written before completion\n'
        fake.screen = 'Unchanged body\n⬝⬝  esc interrupt\n'.encode()
        self.assertEqual(transport.status(handle), RunState.RUNNING)
        first = transport.store.read(handle.run_id)
        clock.now += 3; fake.screen = 'Unchanged body\n⠙  esc interrupt\n'.encode()
        self.assertEqual(transport.status(handle), RunState.RUNNING)
        second = transport.store.read(handle.run_id)
        self.assertEqual(first['last_screen_hash'], second['last_screen_hash'])
        self.assertTrue(second['stale']); self.assertEqual(second['stale_seconds'], 3)
        fake.screen = 'Changed body\n⠹  esc interrupt\n'.encode()
        transport.status(handle); self.assertFalse(transport.store.read(handle.run_id)['stale'])
        transport.mark_reported(handle)
        self.assertEqual(transport.status(handle), RunState.SUCCEEDED)

    def test_priming_lock_and_legacy_guard_prevent_duplicate_delivery(self):
        transport, fake, _, spec = self.prepare(); handle = transport.start(spec)
        path = transport.store.root / handle.run_id / '.prime.lock'
        with path.open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            before = len(fake.calls); self.error('PRIME_IN_PROGRESS', transport.prime, handle)
            self.assertEqual(len(fake.calls), before)
        transport.prime(handle); before = len(fake.calls)
        self.error('ALREADY_PRIMED', transport.prime, handle); self.assertEqual(len(fake.calls), before)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        state = transport.store.read(handle.run_id); state.pop('primed')
        atomic_json(transport.store.root / handle.run_id / 'state.json', state)
        self.error('ALREADY_PRIMED', transport.prime, handle)
        self.assertEqual(len(fake.calls), before)

    def test_finished_or_missing_harness_before_priming_is_failed(self):
        for exit_code, code in ((127, 'HARNESS_NOT_FOUND'), (1, 'HARNESS_FAILED')):
            transport, fake, _, spec = self.prepare(); handle = transport.start(spec)
            fake.terminal_info['t42'].update(state='finished', exit_code=exit_code)
            self.assertEqual(transport.prime(handle), RunState.FAILED)
            self.assertEqual(transport.store.read(handle.run_id)['error_code'], code)
            self.assertFalse(any(argv[1] == 'send' for argv, _ in fake.calls))
        transport, fake, _, spec = self.prepare(screen=b'zsh: command not found: claude\n')
        handle = transport.start(spec, auto_prime=True)
        state = transport.store.read(handle.run_id)
        self.assertEqual((state['state'], state['error_code'], state['outcome']), ('failed', 'HARNESS_NOT_FOUND', 'harness_not_found'))

    def test_prime_blocked_race_status_mismatch_and_unknown_delivery_are_safe(self):
        for code, expected in ((9, RunState.BLOCKED), (10, RunState.RUNNING), (1, RunState.OUTCOME_UNKNOWN)):
            transport, fake, _, spec = self.prepare(); handle = transport.start(spec)
            responses = iter((code, 0))
            def send(argv):
                result = next(responses)
                if result == 9: fake.screen = b'Approve command? [y/n]\n'
                return completed(argv, result)
            fake.send_handler = send
            self.assertEqual(transport.prime(handle), expected)
            calls = [argv for argv, _ in fake.calls if argv[1] == 'send']
            self.assertEqual(len(calls), 2 if code == 10 else 1)
            self.assertFalse(any('--force' in argv[1:argv.index('--')] for argv in calls))
            self.assertEqual(transport.store.read(handle.run_id)['primed'], code == 10)

    def test_unreadable_observation_and_cancellation_never_send(self):
        for payload in (b'[]', b'not json'):
            transport, fake, _, spec = self.prepare(); handle = transport.start(spec)
            original = transport.hc
            def broken(*args, **kwargs):
                return completed(args, stdout=payload) if args[0] == 'get' else original(*args, **kwargs)
            transport.hc = broken
            self.assertEqual(transport.prime(handle), RunState.OUTCOME_UNKNOWN)
            self.assertFalse(any(argv[1] == 'send' for argv, _ in fake.calls))
        transport, fake, _, spec = self.prepare(); handle = transport.start(spec)
        fake.terminal_info['t42']['status'] = {'state': 'blocked', 'kind': 'permission'}
        original = transport.hc
        def unreadable_blocked(*args, **kwargs):
            if args[0] == 'read': raise ExecutorError('HC_FAILED')
            return original(*args, **kwargs)
        transport.hc = unreadable_blocked
        self.assertEqual(transport.prime(handle), RunState.BLOCKED)
        self.assertEqual(transport.store.read(handle.run_id)['blocked_screen'], '')
        self.assertFalse(any(argv[1] == 'send' for argv, _ in fake.calls))
        transport, fake, _, spec = self.prepare(); handle = transport.start(spec)
        transport.store.update(handle.run_id, cancel_requested=True)
        self.error('CANCEL_REQUESTED', transport.prime, handle)
        self.assertFalse(any(argv[1] == 'send' for argv, _ in fake.calls))

    def test_status_completion_is_gated_until_primed_and_legacy_records_remain_compatible(self):
        for legacy in (False, True):
            transport, fake, _, spec = self.prepare(); handle = transport.start(spec)
            state = transport.store.read(handle.run_id); fake.files[state['out'] + '/report.md'] = b'done\n'
            self.terminal(transport, fake, spec, status='done')
            if legacy:
                state.pop('primed'); atomic_json(transport.store.root / handle.run_id / 'state.json', state)
            else:
                self.assertEqual(transport.status(handle), RunState.RUNNING)
                transport.prime(handle)
            self.assertEqual(transport.status(handle), RunState.SUCCEEDED)

    def test_native_permission_lists_and_fallbacks_fail_closed(self):
        rules = [{'permission': '*', 'pattern': '*', 'action': 'allow'}]
        native = 'build (primary)\n[]\nmanaged (primary)\n' + json.dumps(rules) + '\n'
        self.assertEqual(opencode_permission_rules(native, 'managed'), rules)
        self.error('OPENCODE_AGENT_NOT_FOUND', opencode_permission_rules, native, 'missing')
        for value in ('not a listing', 'managed (primary)\nnot json',
                      'managed (primary)\n{}', 'managed (primary)\n[{"action":"unknown"}]',
                      'managed (primary)\n[]\nmanaged (primary)\n[]'):
            self.error('OPENCODE_PERMISSIONS_UNAVAILABLE', opencode_permission_rules, value, 'managed')
        for config in (None, b'not json', b'{}'):
            transport, fake, _, spec = self.prepare('opencode'); fake.agent_list_code = 1
            if config is not None: fake.files[LAPTOP_HOME + '/.config/opencode/opencode.json'] = config
            self.error('OPENCODE_PERMISSIONS_UNAVAILABLE', transport.start, spec)
            self.assertFalse(any(argv[1] == 'run' for argv, _ in fake.calls))
        transport, fake, _, spec = self.prepare('opencode'); fake.agent_list_code = 1
        fake.files[LAPTOP_HOME + '/.config/opencode/opencode.json'] = b'{"agent":{"managed":{}}}'
        handle = transport.start(spec)
        self.assertEqual(transport.store.read(handle.run_id)['send_disabled_reason'], 'opencode_permissions_unverified')
        before = len(fake.calls); self.error('NOT_PRIMED', transport.send, handle, 'next')
        self.assertEqual(len(fake.calls), before)
        transport.prime(handle)
        self.error('SEND_DISABLED', transport.send, handle, 'next')

    def test_incomplete_permissions_missing_agent_and_invalid_timeouts_are_refused_safely(self):
        transport, fake, _, spec = self.prepare('opencode'); fake.opencode_agents = {}
        self.error('OPENCODE_PERMISSIONS_UNAVAILABLE', transport.start, spec)
        transport, fake, _, spec = self.prepare('opencode'); fake.opencode_agents = {'build': []}
        self.error('OPENCODE_AGENT_NOT_FOUND', transport.start, spec)
        transport, fake, _, spec = self.prepare('opencode'); fake.opencode_agents['managed'] = []
        handle = transport.start(spec); self.assertTrue(transport.store.read(handle.run_id)['send_disabled'])
        transport, fake, _, spec = self.prepare(); handle = transport.start(spec)
        for value in (-1, True, float('inf'), 'later'):
            self.error('INVALID_PRIME_TIMEOUT', transport.prime, handle, timeout_s=value)
        self.assertEqual(transport.prime(handle, timeout_s=0), RunState.RUNNING)
        self.assertEqual(transport.store.read(handle.run_id)['prime_error'], 'PRIME_TIMEOUT')
        self.error('INVALID_AUTO_PRIME', transport.start, task(), auto_prime='yes')
        with self.assertRaisesRegex(ExecutorError, 'EXECUTOR_CONFIG_INVALID'):
            self.transport(settings={**self.settings, 'stale_after_s': 'later'})

    def test_dirty_controller_reroute_reason_is_logged_and_persisted(self):
        from test_cloud import CONFIG, FakeLocal, spec as cloud_spec
        from executors.cloud_transport import CloudTransport
        spec = cloud_spec(); git = FakeGit(); git.origin = ('https://github.com/' + spec.repo + '.git').encode(); git.dirty = True
        cloud = CloudTransport(CONFIG, command=FakeLocal(), state_root=self.root / 'cloud-runs',
                               repo_root=self.root / 'cloud-repos', handoff_root=self.root / 'cloud-handoff')
        router = ExecutorRouter({spec.repo: Repository(Path('/srv/controller/repo'), 'repos/repo')}, cloud=cloud,
            command=git, settings={'trusted_repositories': {spec.repo: spec.repo}, 'git_hosts': ['github.com']}, environ={})
        with self.assertLogs('executors.transports', level='WARNING') as output:
            handle = router.start(spec)
        state = cloud.store.read(handle.run_id)
        self.assertEqual(state['routing_reason'], 'DIRTY_WORKTREE')
        self.assertIn('uncommitted changes', state['routing_detail'])
        self.assertIn('DIRTY_WORKTREE', output.output[0]); self.assertNotIn('/srv/controller', output.output[0])
        with self.assertRaises(ExecutorError): task(labels={'cwd': '/srv/misleading'})

    def test_footer_visible_over_unknown_dialog_never_primes(self):
        unknown = b'Unrecognized setup panel\nChoose a setup action\nctrl+p commands\n'
        self.assertIsNone(detect_opencode_dialog(unknown.decode()))
        self.assertFalse(opencode_ready(unknown.decode()))
        transport, fake, _, spec = self.prepare('opencode', screen=unknown)
        handle = transport.start(spec, auto_prime=True, prime_timeout_s=2)
        state = transport.store.read(handle.run_id)
        self.assertFalse(state['primed']); self.assertEqual(state['prime_error'], 'PRIME_TIMEOUT')
        self.assertFalse(any(argv[1] in ('send', 'keys') for argv, _ in fake.calls))

    def test_unknown_box_and_reworded_permission_refuse_even_with_the_composer_and_footer(self):
        overlays = [
            '╭──── New setup panel ────╮\n│ Choose a setup action   │\n╰─────────────────────────╯\n'.encode(),
            b'Operation needs authorization\nenter confirm / esc reject\n',
            b'Permission required\nAllow once   Allow always\n',
            b'Permission required\nAllow once\nAllow always\nReject\n',
        ]
        for overlay in overlays:
            screen = overlay + OPENCODE_IDLE
            self.assertFalse(opencode_ready(screen.decode()))
            transport, fake, _, spec = self.prepare('opencode', screen=screen)
            handle = transport.start(spec, auto_prime=True)
            state = transport.store.read(handle.run_id)
            self.assertEqual(state['state'], 'blocked'); self.assertFalse(state['primed'])
            self.assertFalse(any(argv[1] in ('send', 'keys') for argv, _ in fake.calls))

    def test_unprimed_send_refuses_every_harness_before_reading_or_typing(self):
        for harness in ('claude', 'codex', 'opencode'):
            transport, fake, _, spec = self.prepare(harness)
            handle = transport.start(spec, auto_prime=False)
            before = len(fake.calls)
            self.error('NOT_PRIMED', transport.send, handle, 'steer before the brief')
            self.assertEqual(len(fake.calls), before)
            self.assertFalse(transport.store.read(handle.run_id)['primed'])

    def test_cancel_during_auto_prime_returns_the_launched_handle(self):
        from executors.contract import RunHandle
        transport, fake, clock, spec = self.prepare('opencode')
        def cancel_while_waiting(seconds):
            clock.sleep(seconds)
            transport.cancel(RunHandle(spec.run_id))
        transport.sleep = cancel_while_waiting
        handle = transport.start(spec, auto_prime=True)
        self.assertEqual((handle.run_id, handle.terminal), (spec.run_id, 't42'))
        state = transport.store.read(handle.run_id)
        self.assertTrue(state['cancel_requested']); self.assertFalse(state['primed'])
        self.assertEqual(state['prime_error'], 'CANCEL_REQUESTED')
        self.assertEqual(transport.status(handle), RunState.CANCELLED)
        self.assertFalse(any(argv[1] in ('send', 'keys') for argv, _ in fake.calls))
        path = transport.store.root / handle.run_id / '.prime.lock'
        transport.cleanup(handle, dismiss_failed=True)
        self.assertFalse(path.exists())
        self.error('RUN_NOT_RUNNING', transport.prime, handle)
        self.assertFalse(path.exists())

    def test_cleanup_removes_released_prime_lock_and_refuses_an_active_prime(self):
        transport, fake, _, spec = self.prepare(); handle = transport.start(spec, auto_prime=True)
        path = transport.store.root / handle.run_id / '.prime.lock'
        transport.store.update(handle.run_id, 'succeeded', collected=True)
        with path.open('r+') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            before = len(fake.calls)
            self.error('PRIME_IN_PROGRESS', transport.cleanup, handle)
            self.assertEqual(len(fake.calls), before)
        transport.cleanup(handle)
        self.assertFalse(path.exists()); self.assertTrue(transport.store.read(handle.run_id)['cleaned'])
        transport.cleanup(handle)
        self.assertFalse(path.exists())
