import dataclasses
import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path
import tempfile
import unittest

from executors.exec_runner import ExecutorError
from executors.quarantine import QuarantineApply, changed_paths
from helpers import BASE, HEAD, completed, result, task


def tree(entries):
    return b''.join(f'{mode} blob {HEAD}\t{path}\0'.encode() for path, mode in entries.items())


class FakeQuarantine:
    def __init__(self):
        self.calls = []; self.changed = ['src/app.py']; self.current = {'src/app.py': '100644'}
        self.before = dict(self.current); self.scan_code = 0; self.fail_am = False
        self.diff_stat = b' src/app.py | 1 +\n 1 file changed, 1 insertion(+)\n'
        self.before_package = b'{"scripts":{}}'; self.after_package = b'{"scripts":{"postinstall":"fake-script"}}'

    def __call__(self, argv, **kwargs):
        self.calls.append((argv, kwargs))
        if argv[0] == 'trufflehog': return completed(argv, self.scan_code)
        assert argv[0] == 'git'
        assert 'core.hooksPath=/dev/null' in argv and 'core.fsmonitor=' in argv
        args = argv[argv.index('-C') + 2:]
        if args[0] == 'diff':
            return completed(argv, stdout=self.diff_stat if '--stat' in args else
                             b''.join(b'M\0' + value.encode() + b'\0' for value in self.changed))
        if args[0] == 'ls-tree': return completed(argv, stdout=tree(self.current if args[-1] == 'HEAD' else self.before))
        if args[0] == 'show': return completed(argv, stdout=self.after_package if args[-1].startswith('HEAD:') else self.before_package)
        if args[0] == 'rev-parse': return completed(argv, stdout=(HEAD + '\n').encode())
        if args[:2] == ['am', '--no-3way'] and self.fail_am: return completed(argv, 1)
        return completed(argv)


class QuarantineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name); self.fake = FakeQuarantine()
        self.apply = QuarantineApply('/fake/mini/repo', command=self.fake, scratch_root=self.root)
        self.patch = b'From fake patch\nGIT binary patch\nliteral 3\nfake\n'; self.result = result(task(), self.patch)

    def test_binary_apply_no_3way_hooks_disabled_and_secret_scan_required(self):
        review = self.apply.apply(self.result, self.patch)
        am = next((argv, kwargs) for argv, kwargs in self.fake.calls if 'am' in argv and '--no-3way' in argv)
        self.assertEqual(am[1]['input'], self.patch); self.assertNotIn('--3way=no', am[0])
        self.assertTrue(any('worktree' in argv and 'core.hooksPath=/dev/null' in argv for argv, _ in self.fake.calls))
        scan = next(argv for argv, _ in self.fake.calls if argv[0] == 'trufflehog')
        for flag in ('--no-verification', '--no-update', '--fail', '--since-commit'): self.assertIn(flag, scan)
        self.assertEqual(review.head_sha, HEAD); self.apply.cleanup(review)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_review_exposes_verified_changed_paths_and_git_diff_stat(self):
        review = self.apply.apply(self.result, self.patch)
        self.assertEqual(review.changed_paths, tuple(self.fake.changed))
        self.assertEqual(review.diff_stat, self.fake.diff_stat.decode().strip())
        stat = next(argv for argv, _ in self.fake.calls if 'diff' in argv and '--stat' in argv)
        self.assertEqual(stat[-2:], [self.result.base_sha, HEAD])

    def test_deny_list_is_case_insensitive_and_applies_only_to_changed_paths(self):
        for value in ['.Husky/pre-commit', '.envrc', '.mise.toml', 'mise.toml', '.mise/config.toml', '.config/mise/config.toml', 'nested/.CONFIG/Mise.local.toml', '.git/config', '.gitmodules', '.gitattributes', '.CLAUDE/settings.json', 'nested/.codex/config.toml']:
            with self.subTest(path=value):
                self.fake = FakeQuarantine(); self.fake.changed = [value]; self.fake.current[value] = '100644'
                apply = QuarantineApply('/fake/repo', command=self.fake, scratch_root=self.root)
                with self.assertRaisesRegex(ExecutorError, 'DENIED_PATH'): apply.apply(self.result, self.patch)
                self.assertEqual(list(self.root.iterdir()), [])
        self.fake = FakeQuarantine(); self.fake.current['.Husky/existing'] = '100644'
        self.fake.current['.claude/existing.json'] = '100644'; self.fake.current['existing-link'] = '120000'
        apply = QuarantineApply('/fake/repo', command=self.fake, scratch_root=self.root)
        self.assertEqual(apply.apply(self.result, self.patch).warnings, ())

    def test_github_gitignore_allowed_and_workflows_executables_lifecycle_flagged(self):
        self.fake.changed = ['.github/workflows/build.yml', '.gitignore', 'script.sh', 'package.json']
        self.fake.current.update({'.github/workflows/build.yml': '100644', '.gitignore': '100644', 'script.sh': '100755', 'package.json': '100644'})
        review = self.apply.apply(self.result, self.patch)
        self.assertIn('workflow: .github/workflows/build.yml', review.warnings)
        self.assertIn('executable: script.sh', review.warnings); self.assertIn('package lifecycle: package.json', review.warnings)

    def test_execution_configs_and_all_package_install_hooks_are_flagged(self):
        configs = ['.vscode/tasks.json', '.yarnrc.yml', '.npmrc', '.pnpmfile.cjs', '.pre-commit-config.yaml', 'lefthook.yml']
        self.fake.changed = configs
        self.fake.current.update(dict.fromkeys(configs, '100644'))
        review = self.apply.apply(self.result, self.patch)
        for path in configs: self.assertIn('execution config: ' + path, review.warnings)
        self.apply.cleanup(review)
        for name in ('preinstall', 'install', 'postinstall', 'prepare'):
            with self.subTest(script=name):
                self.fake.changed = ['package.json']; self.fake.current['package.json'] = '100644'
                self.fake.after_package = json.dumps({'scripts': {name: 'fake-command'}}).encode()
                review = self.apply.apply(self.result, self.patch)
                self.assertIn('package lifecycle: package.json', review.warnings)
                self.apply.cleanup(review)

    def test_real_git_detached_quarantine_scan_catches_secret_in_new_commit(self):
        from executors.exec_runner import Git
        self.assertIsNotNone(shutil.which('trufflehog'), 'Install trufflehog for the offline real-git regression')
        repo = self.root / 'repo'; repo.mkdir()
        env = {**os.environ, 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_NOSYSTEM': '1',
               'GIT_AUTHOR_NAME': 'Fixture', 'GIT_AUTHOR_EMAIL': 'fixture@example.invalid',
               'GIT_COMMITTER_NAME': 'Fixture', 'GIT_COMMITTER_EMAIL': 'fixture@example.invalid'}
        scans = []
        def command(argv, **kwargs):
            response = subprocess.run(argv, env=env, **kwargs)
            if argv[0] == 'trufflehog': scans.append(response.returncode)
            return response
        git = Git(repo, command)
        git.run('init'); (repo / 'README.md').write_text('fixture\n')
        git.run('add', '--all'); git.run('-c', 'commit.gpgsign=false', 'commit', '-m', 'base')
        base = git.run('rev-parse', 'HEAD').stdout.decode().strip()
        # Deliberately fake, never verified against GitHub or any other API.
        (repo / 'fixture.txt').write_text('github_token=ghp_' + 'zH8q5Kf6Mr9W2Yb4Ne7Ts3Va1Lc0Qd8Px6Jz' + '\n')
        git.run('add', '--all'); git.run('-c', 'commit.gpgsign=false', 'commit', '-m', 'fake secret')
        head = git.run('rev-parse', 'HEAD').stdout.decode().strip()
        patch = git.run('format-patch', '--binary', '--stdout', base + '..HEAD').stdout
        value = dataclasses.replace(self.result, base_sha=base, head_sha=head,
                                    patch_sha256=hashlib.sha256(patch).hexdigest(), patch_bytes=len(patch))
        apply = QuarantineApply(repo, command=command, scratch_root=self.root)
        with self.assertRaisesRegex(ExecutorError, 'SECRET_SCAN_FAILED'):
            apply.apply(value, patch)
        self.assertEqual(scans, [183], 'The new commit must produce a finding, not merely a scanner error')

    def test_symlink_submodule_hash_and_secret_scan_fail_closed(self):
        for mode in ('120000', '160000'):
            self.fake.current['src/app.py'] = mode
            with self.assertRaisesRegex(ExecutorError, 'UNSAFE_TREE_MODE'): self.apply.apply(self.result, self.patch)
        self.fake.current['src/app.py'] = '100644'
        with self.assertRaisesRegex(ExecutorError, 'PATCH_HASH_MISMATCH'):
            self.apply.apply(dataclasses.replace(self.result, patch_sha256='0' * 64), self.patch)
        self.fake.scan_code = 183
        with self.assertRaisesRegex(ExecutorError, 'SECRET_SCAN_FAILED'): self.apply.apply(self.result, self.patch)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_am_failure_aborts_and_wipes_owned_quarantine(self):
        self.fake.fail_am = True
        with self.assertRaises(ExecutorError): self.apply.apply(self.result, self.patch)
        self.assertTrue(any('--abort' in argv for argv, _ in self.fake.calls))
        self.assertTrue(any('remove' in argv and '--force' in argv for argv, _ in self.fake.calls))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_invalid_diff_and_failed_results_rejected(self):
        with self.assertRaises(ExecutorError): changed_paths(b'M\0one\0odd')
        with self.assertRaises(ExecutorError): changed_paths(b'A\0../escape\0')
        with self.assertRaisesRegex(ExecutorError, 'FAILED_RUN'):
            self.apply.apply(dataclasses.replace(self.result, status='failed'), self.patch)
