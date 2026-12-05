import dataclasses
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from executors.exec_runner import ExecutorError
from executors.transports import Repository
from executors.worktrees import (WorktreeManager, WorktreePolicy, checked_worktree_path,
                                 copy_worktree_includes, remote_helper, validate_wt_bin)
from helpers import BASE, HEAD, completed, task
from test_transport import HcTransportFixture, LAPTOP_HOME, SETTINGS


class WorktreeTransportTests(HcTransportFixture, unittest.TestCase):
    def prepare(self, mode, target='local', *, copy=False, wt=True):
        settings = {**self.settings, **({'wt_bin': '/opt/tools/wt'} if wt else {})}
        transport, fake = self.transport(target, settings=settings)
        repository = self.repos['console']
        transport.repositories = {'console': dataclasses.replace(repository, worktree=WorktreePolicy(mode, copy))}
        transport.auto_prime = False
        return transport, fake, task()

    def error(self, code, operation, *args, **kwargs):
        with self.assertRaises(ExecutorError) as failure:
            operation(*args, **kwargs)
        self.assertEqual(failure.exception.code, code)

    def test_all_layouts_launch_and_cleanup_on_local_and_named_targets(self):
        for mode in ('git', 'claude-dir', 'wt'):
            for target in ('local', 'workstation'):
                with self.subTest(mode=mode, target=target):
                    transport, fake, spec = self.prepare(mode, target)
                    handle = transport.start(spec); state = transport.store.read(handle.run_id)
                    self.assertEqual(state['worktree_mode'], mode)
                    self.assertTrue(state['worktree_created']); self.assertFalse(state['worktree_unverified'])
                    if mode == 'claude-dir':
                        expected = state['repo_path'] + '/.claude/worktrees/' + spec.branch.replace('/', '-')
                    elif mode == 'wt':
                        expected = LAPTOP_HOME + '/.worktrees/console/exec-' + spec.run_id
                    else:
                        expected = LAPTOP_HOME + '/.worktrees/console/' + spec.branch
                    self.assertEqual(handle.worktree, expected)
                    self.assertEqual(state['out'], expected + '/.exec')
                    self.assertEqual(fake.files[state['out'] + '/brief.md'], spec.brief.encode())
                    self.assertIn(b'/.exec/', fake.files[fake.main_checkout + '/.git/info/exclude'])
                    commands = [argv for argv, _ in fake.calls]
                    if mode != 'wt':
                        create = next(argv for argv in commands if 'worktree' in argv and 'add' in argv)
                        self.assertEqual(create[-6:], ['worktree', 'add', '-b', spec.branch, expected, BASE])
                        self.assertIn('core.hooksPath=/dev/null', create)
                    else:
                        create = next(argv for argv in commands if '/opt/tools/wt' in argv)
                        index = create.index('/opt/tools/wt')
                        self.assertEqual(create[index:], ['/opt/tools/wt', 'new', spec.branch, '--base', BASE, '--cwd', state['repo_path']])
                        self.assertIn('GIT_CONFIG_KEY_0=core.hooksPath', create)
                        self.assertIn('GIT_CONFIG_VALUE_0=/dev/null', create)
                    self.terminal(transport, fake, spec, status='done')
                    transport.store.update(spec.run_id, 'succeeded', collected=True)
                    before = len(fake.calls); transport.cleanup(handle)
                    actions = [argv for argv, _ in fake.calls[before:]]
                    status_i = next(i for i, argv in enumerate(actions) if '--porcelain' in argv)
                    kill_i = next(i for i, argv in enumerate(actions) if argv[1] == 'kill')
                    remove_i = next(i for i, argv in enumerate(actions) if 'worktree' in argv and 'remove' in argv)
                    self.assertLess(status_i, kill_i); self.assertLess(kill_i, remove_i)
                    self.assertTrue(any('branch' in argv and '-D' in argv and argv[-1] == spec.branch for argv in actions))
                    self.assertFalse(any('--force' in argv or '/opt/tools/wt' in argv for argv in actions))
                    self.assertTrue(transport.store.read(spec.run_id)['cleaned'])

    def test_claude_directory_mode_ignores_repository_hooks_and_copies_only_opted_in_includes(self):
        transport, fake, spec = self.prepare('claude-dir', copy=True)
        fake.files[fake.main_checkout + '/.claude/settings.json'] = b'{"hooks":{"WorktreeCreate":"forbidden"}}'
        fake.include_text = b'# operator opted in\nconfig/local.env\n\n'
        handle = transport.start(spec)
        state = transport.store.read(handle.run_id)
        show = next(argv for argv, _ in fake.calls if 'show' in argv)
        self.assertEqual(show[-1], BASE + ':.worktreeinclude')
        copy = next(argv for argv, _ in fake.calls if any(part.startswith('def copy_worktree_includes(') for part in argv))
        self.assertEqual(json.loads(copy[-1]), [state['repo_path'], state['worktree'], ['config/local.env']])
        self.assertIn('-I', copy)  # The helper cannot import project-local Python modules.
        self.assertFalse(any(argv[1:3] == ['file', 'read'] and argv[-1].endswith('.claude/settings.json') for argv, _ in fake.calls))
        self.assertFalse(any('sh' in argv or 'bash' in argv for argv, _ in fake.calls))
        transport, fake, spec = self.prepare('git')
        transport.start(spec)
        self.assertFalse(any('show' in argv or any(part.startswith('def copy_worktree_includes(') for part in argv) for argv, _ in fake.calls))

    def test_wt_requires_an_operator_binary_and_rejects_unverified_output_before_launch(self):
        transport, fake, spec = self.prepare('wt', wt=False)
        self.error('WT_BINARY_REQUIRED', transport.start, spec)
        self.assertFalse(any('new' in argv or argv[1] == 'run' for argv, _ in fake.calls))
        for attribute, value, code in (
            ('wt_path', '/tmp/outside', 'UNSAFE_WORKTREE_PATH'),
            ('wt_stdout', b'/tmp/path\nextra output\n', 'UNSAFE_WORKTREE_PATH'),
            ('wt_stdout', b'\xff', 'UNSAFE_WORKTREE_PATH'),
            ('wt_head', HEAD, 'WT_WORKTREE_MISMATCH'),
            ('wt_branch', 'main', 'WT_WORKTREE_MISMATCH'),
        ):
            transport, fake, spec = self.prepare('wt'); setattr(fake, attribute, value)
            self.error(code, transport.start, spec)
            state = transport.store.read(spec.run_id)
            self.assertTrue(state['worktree_unverified']); self.assertFalse(state['worktree_created'])
            self.assertFalse(any(argv[1] == 'run' for argv, _ in fake.calls))
            before = len(fake.calls)
            self.error('WORKTREE_UNVERIFIED', transport.cleanup, transport.store.handle(spec.run_id), dismiss_failed=True)
            self.assertEqual(len(fake.calls), before)
        transport, fake, spec = self.prepare('wt'); fake.wt_code = 1
        handle = transport.start(spec)
        self.assertEqual(transport.store.read(handle.run_id)['state'], 'outcome_unknown')
        self.assertEqual(transport.store.read(handle.run_id)['error_code'], 'WT_FAILED')
        self.assertFalse(any(argv[1] == 'run' for argv, _ in fake.calls))

    def test_cleanup_is_fail_closed_in_every_mode_and_preserves_legacy_layout(self):
        for mode in ('git', 'claude-dir', 'wt'):
            for reason in ('dirty', 'git-failed', 'branch-changed'):
                transport, fake, spec = self.prepare(mode); handle = transport.start(spec)
                self.terminal(transport, fake, spec, status='done')
                transport.store.update(spec.run_id, 'succeeded', collected=True)
                if reason == 'dirty': fake.worktree_dirty = True
                if reason == 'git-failed': fake.worktree_status_code = 128
                if reason == 'branch-changed': fake.worktree_branches[handle.worktree] = 'main'
                expected = {'dirty': 'DIRTY_WORKTREE', 'git-failed': 'GIT_FAILED', 'branch-changed': 'WORKTREE_BRANCH_MISMATCH'}[reason]
                before = len(fake.calls); self.error(expected, transport.cleanup, handle)
                self.assertFalse(any(argv[1] in ('get', 'kill', 'rm') or 'remove' in argv or '-D' in argv for argv, _ in fake.calls[before:]))
        transport, fake, spec = self.prepare('git'); handle = transport.start(spec)
        state = transport.store.read(handle.run_id); state.pop('worktree_mode')
        from executors.exec_runner import atomic_json
        atomic_json(transport.store.root / handle.run_id / 'state.json', state)
        transport.store.update(spec.run_id, 'succeeded', collected=True)
        transport.cleanup(handle)
        self.assertTrue(transport.store.read(spec.run_id)['cleaned'])

    def test_cleanup_uses_persisted_mode_and_needs_no_wt_binary(self):
        for mode in ('claude-dir', 'wt'):
            transport, fake, spec = self.prepare(mode); handle = transport.start(spec)
            transport.repositories = {'console': self.repos['console']}
            transport.settings.pop('wt_bin', None)
            transport.store.update(spec.run_id, 'succeeded', collected=True)
            transport.cleanup(handle)
            self.assertTrue(transport.store.read(spec.run_id)['cleaned'])

    def test_include_probe_and_copy_errors_refuse_harness_launch(self):
        for text, copy_code, expected in ((None, 0, 'WORKTREE_INCLUDE_INVALID'),
                                          (b'\xff', 0, 'WORKTREE_INCLUDE_INVALID'),
                                          (b'config/local.env\n', 1, 'UNSAFE_WORKTREE_INCLUDE')):
            transport, fake, spec = self.prepare('claude-dir', copy=True)
            fake.include_text = text; fake.copy_code = copy_code
            self.error(expected, transport.start, spec)
            self.assertTrue(transport.store.read(spec.run_id)['worktree_created'])
            self.assertFalse(any(argv[1] == 'run' for argv, _ in fake.calls))

    def test_wt_preflight_failure_can_be_cleaned_without_a_worktree(self):
        transport, fake, spec = self.prepare('wt', 'workstation')
        fake.remote_ancestor = False
        self.error('UNTRUSTED_REF', transport.start, spec)
        state = transport.store.read(spec.run_id)
        self.assertFalse(state['worktree_unverified']); self.assertFalse(state['worktree_created'])
        before = len(fake.calls)
        transport.cleanup(transport.store.handle(spec.run_id), dismiss_failed=True)
        self.assertEqual(len(fake.calls), before)
        self.assertTrue(transport.store.read(spec.run_id)['cleaned'])

    def test_wt_unverified_flag_is_durable_immediately_before_the_tool_runs(self):
        transport, fake, spec = self.prepare('wt')
        original = transport.exec
        seen = []
        def observe(*argv, **kwargs):
            if '/opt/tools/wt' in argv:
                state = transport.store.read(spec.run_id)
                seen.append((state['state'], state['worktree_unverified']))
            return original(*argv, **kwargs)
        transport.exec = observe
        handle = transport.start(spec)
        self.assertEqual(seen, [('starting', True)])
        self.assertFalse(transport.store.read(handle.run_id)['worktree_unverified'])

    def test_claude_directory_root_must_be_ignored_before_creation(self):
        transport, fake, spec = self.prepare('claude-dir'); fake.ignore_code = 1
        self.error('WORKTREE_ROOT_NOT_IGNORED', transport.start, spec)
        state = transport.store.read(spec.run_id)
        self.assertFalse(state['worktree_created'])
        self.assertFalse(any('add' in argv or argv[1] == 'run' for argv, _ in fake.calls))
        probe = next(argv for argv, _ in fake.calls if 'check-ignore' in argv)
        self.assertEqual(probe[-1], '.claude/worktrees/')
        before = len(fake.calls)
        transport.cleanup(transport.store.handle(spec.run_id), dismiss_failed=True)
        self.assertEqual(len(fake.calls), before)

    def test_wt_subdirectories_and_foreign_repository_worktrees_are_refused(self):
        for foreign in (False, True):
            transport, fake, spec = self.prepare('wt')
            if foreign:
                fake.wt_common_dir = '/srv/foreign/.git'
            else:
                base = LAPTOP_HOME + '/.worktrees/fixture/exec-' + spec.run_id
                fake.wt_path = base + '/subdir'; fake.wt_toplevel = base
            self.error('WT_WORKTREE_MISMATCH', transport.start, spec)
            self.assertFalse(any(argv[1] == 'run' for argv, _ in fake.calls))
            self.assertTrue(transport.store.read(spec.run_id)['worktree_unverified'])

    def test_wt_cleanup_checks_toplevel_and_repository_before_terminal_actions(self):
        for field, value in (('wt_toplevel', '/srv/wrong-root'), ('wt_common_dir', '/srv/foreign/.git')):
            transport, fake, spec = self.prepare('wt'); handle = transport.start(spec)
            transport.store.update(spec.run_id, 'succeeded', collected=True)
            setattr(fake, field, value)
            before = len(fake.calls)
            self.error('WT_WORKTREE_MISMATCH', transport.cleanup, handle)
            self.assertFalse(any(argv[1] in ('get', 'kill', 'rm') or 'remove' in argv for argv, _ in fake.calls[before:]))

    def test_remove_preserves_errors_and_never_deletes_a_branch_after_failed_removal(self):
        transport = Mock(); manager = WorktreeManager(transport); branch = task().branch
        for stderr, expected in ((b'worktree is dirty', 'DIRTY_WORKTREE'), (b'other failure', 'GIT_FAILED')):
            transport.reset_mock(); transport.remote_git.return_value = completed([], 128, stderr=stderr)
            self.error(expected, manager.remove, '/srv/repo', '/srv/worktree', branch)
            self.assertEqual(transport.remote_git.call_count, 1)
        self.error('REFUSE_NON_EXEC_BRANCH', manager.remove, '/srv/repo', '/srv/worktree', 'main')


class WorktreePathTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.home = self.root / 'home'; self.home.mkdir()
        self.repo = self.root / 'repo'; self.repo.mkdir()

    def test_canonical_containment_rejects_escapes_links_and_layout_mismatches(self):
        root = self.home / '.worktrees'; root.mkdir()
        path = root / 'fixture' / 'exec' / 'run'
        self.assertEqual(checked_worktree_path(str(self.home), '.worktrees', str(path)), str(path))
        for bad in (str(root), str(self.root / 'outside'), str(root / '..' / 'outside'), 'relative', '~/path', str(path) + '\n'):
            with self.subTest(path=bad), self.assertRaises(ValueError):
                checked_worktree_path(str(self.home), '.worktrees', bad)
        with self.assertRaises(ValueError):
            checked_worktree_path(str(self.home), '.worktrees', str(path), str(root / 'other'))
        outside = self.root / 'outside'; outside.mkdir()
        (root / 'link').symlink_to(outside, target_is_directory=True)
        with self.assertRaises(ValueError): checked_worktree_path(str(self.home), '.worktrees', str(root / 'link' / 'run'))
        inside = root / 'real'; inside.mkdir()
        (root / 'inside-link').symlink_to(inside, target_is_directory=True)
        with self.assertRaises(ValueError): checked_worktree_path(str(self.home), '.worktrees', str(root / 'inside-link' / 'run'))
        (self.repo / '.claude').symlink_to(outside, target_is_directory=True)
        with self.assertRaises(ValueError): checked_worktree_path(str(self.repo), '.claude/worktrees', str(self.repo / '.claude/worktrees/run'))
        second = self.root / 'second-home'; second.mkdir()
        (second / '.worktrees').symlink_to(root, target_is_directory=True)
        with self.assertRaises(ValueError): checked_worktree_path(str(second), '.worktrees', str(second / '.worktrees/run'))

    def test_policies_and_wt_binaries_reject_hook_modes_and_unsafe_configuration(self):
        self.assertEqual(WorktreePolicy.from_value(), WorktreePolicy('git'))
        self.assertEqual(WorktreePolicy.from_value({'mode': 'claude-dir', 'copy_includes': True}), WorktreePolicy('claude-dir', True))
        for value in ('claude-dir', {'mode': 'claude-hook'}, {'mode': 'git', 'hook': 'script'},
                      {'mode': 'wt', 'copy_includes': True}, {'mode': 'git', 'copy_includes': 'yes'}):
            with self.subTest(value=value), self.assertRaisesRegex(ExecutorError, 'INVALID_WORKTREE_POLICY'):
                WorktreePolicy.from_value(value)
        for path in ('relative/wt', '~/bin/wt', '/opt/../wt', '/opt/bin/', '/opt/wt\n', 3):
            with self.subTest(path=path), self.assertRaisesRegex(ExecutorError, 'INVALID_WT_BINARY'):
                validate_wt_bin(path)
        self.assertIsNone(validate_wt_bin(None)); self.assertIsNone(validate_wt_bin(''))
        self.assertEqual(validate_wt_bin('/opt/tools/wt'), '/opt/tools/wt')
        self.assertIn('def checked_worktree_path', remote_helper(checked_worktree_path))


class IncludeCopyTests(unittest.TestCase):
    def setUp(self):
        ignored = patch('subprocess.run', return_value=completed([], 0))
        self.git_ignore = ignored.start(); self.addCleanup(ignored.stop)
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.repo = self.root / 'repo'; self.repo.mkdir()
        self.worktree = self.root / 'worktree'; self.worktree.mkdir()
        (self.repo / 'config').mkdir()
        (self.repo / 'config/local.env').write_text('FIXTURE=enabled\n')

    def test_literal_files_and_directories_copy_privately_without_execution(self):
        (self.repo / 'tool').write_text('fixture executable data\n'); (self.repo / 'tool').chmod(0o755)
        copy_worktree_includes(str(self.repo), str(self.worktree), ['config', 'config/local.env', 'tool'])
        self.assertEqual((self.worktree / 'config/local.env').read_text(), 'FIXTURE=enabled\n')
        self.assertEqual((self.worktree / 'config/local.env').stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.worktree / 'tool').stat().st_mode & 0o777, 0o700)

    def test_escapes_reserved_names_missing_files_and_overwrites_are_rejected(self):
        for name in ('/etc/passwd', '../outside', '~/.config', '*', '.git/config', '.GIT/config', '.exec/brief.md', '.', 'missing'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                copy_worktree_includes(str(self.repo), str(self.worktree), [name])
        (self.worktree / 'config').mkdir(); (self.worktree / 'config/local.env').write_text('keep\n')
        with self.assertRaises(ValueError): copy_worktree_includes(str(self.repo), str(self.worktree), ['config/local.env'])
        self.assertEqual((self.worktree / 'config/local.env').read_text(), 'keep\n')

    def test_source_target_and_nested_directory_links_are_rejected(self):
        outside = self.root / 'outside'; outside.mkdir(); (outside / 'value').write_text('outside\n')
        (self.repo / 'source-link').symlink_to(outside / 'value')
        with self.assertRaises(ValueError): copy_worktree_includes(str(self.repo), str(self.worktree), ['source-link'])
        (self.worktree / 'config').symlink_to(outside, target_is_directory=True)
        with self.assertRaises(ValueError): copy_worktree_includes(str(self.repo), str(self.worktree), ['config/local.env'])
        (self.worktree / 'config').unlink()
        (self.repo / 'config/nested-link').symlink_to(outside, target_is_directory=True)
        with self.assertRaises(ValueError): copy_worktree_includes(str(self.repo), str(self.worktree), ['config'])
        linked = self.root / 'linked-target'; linked.symlink_to(outside, target_is_directory=True)
        with self.assertRaises(ValueError): copy_worktree_includes(str(self.repo), str(linked), ['config/local.env'])
        self.assertEqual(list(outside.iterdir()), [outside / 'value'])

    def test_copy_limits_apply_before_writing_any_destination_file(self):
        (self.repo / 'large').write_bytes(b'x' * (5 * 1024 * 1024 + 1))
        with self.assertRaises(ValueError): copy_worktree_includes(str(self.repo), str(self.worktree), ['config', 'large'])
        self.assertEqual(list(self.worktree.iterdir()), [])
        many = self.repo / 'many'; many.mkdir()
        for i in range(257): (many / str(i)).write_text('fixture')
        with self.assertRaises(ValueError): copy_worktree_includes(str(self.repo), str(self.worktree), ['many'])
        self.assertEqual(list(self.worktree.iterdir()), [])

    def test_every_copied_leaf_must_be_gitignored_in_the_destination(self):
        (self.repo / 'config/plain.txt').write_text('not an ignored secret fixture\n')
        self.git_ignore.side_effect = lambda command, **kwargs: completed(command, 1 if command[-1] == 'config/plain.txt' else 0)
        with self.assertRaisesRegex(ValueError, 'not gitignored'):
            copy_worktree_includes(str(self.repo), str(self.worktree), ['config'])
        self.assertEqual(list(self.worktree.iterdir()), [])
        for call in self.git_ignore.call_args_list:
            command = call.args[0]
            self.assertEqual(command[command.index('-C') + 1], str(self.worktree))
            self.assertEqual(command[-4:-1], ['check-ignore', '-q', '--'])
            self.assertIn('core.hooksPath=/dev/null', command)

    def test_ignore_check_failures_refuse_copy_without_writes(self):
        self.git_ignore.return_value = completed([], 128)
        with self.assertRaisesRegex(ValueError, 'not gitignored'):
            copy_worktree_includes(str(self.repo), str(self.worktree), ['config/local.env'])
        self.assertEqual(list(self.worktree.iterdir()), [])
        self.git_ignore.side_effect = OSError('git unavailable')
        with self.assertRaisesRegex(ValueError, 'Cannot verify'):
            copy_worktree_includes(str(self.repo), str(self.worktree), ['config/local.env'])
        self.assertEqual(list(self.worktree.iterdir()), [])
