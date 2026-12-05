import json
from pathlib import Path
import tempfile
import unittest

from executors.exec_runner import ExecutorError, load_executor_settings
from helpers import SETTINGS


class SettingsTests(unittest.TestCase):
    def test_private_json_settings_are_loaded_and_missing_or_insecure_config_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / 'config.local.json'
            with self.assertRaisesRegex(ExecutorError, 'Set EXECUTOR_CONFIG_FILE'):
                load_executor_settings(file)
            file.write_text(json.dumps(SETTINGS)); file.chmod(0o600)
            self.assertEqual(load_executor_settings(environ={'EXECUTOR_CONFIG_FILE': str(file)}), SETTINGS)
            file.chmod(0o644)
            with self.assertRaisesRegex(ExecutorError, 'EXECUTOR_CONFIG_INSECURE'): load_executor_settings(file)
            file.chmod(0o600); link = Path(directory) / 'link.json'; link.symlink_to(file)
            with self.assertRaises(ExecutorError): load_executor_settings(link)

    def test_harness_bins_validation(self):
        from executors.exec_runner import validate_executor_settings
        valid = validate_executor_settings({**SETTINGS, 'harness_bins': {'claude': '/usr/local/bin/claude', 'codex': '/opt/nvm/bin/codex'}})
        self.assertEqual(valid['harness_bins'], {'claude': '/usr/local/bin/claude', 'codex': '/opt/nvm/bin/codex'})
        for bad in (
            'not-a-dict',
            {'unknown': '/usr/local/bin/unknown'},
            {'codex': 'relative/codex'},
            {'codex': '~/bin/codex'},
            {'codex': '/opt/../bin/codex'},
            {'codex': '/opt/bin/'},
            {'codex': '/opt/bin/codex\n'},
        ):
            with self.subTest(bad=bad), self.assertRaisesRegex(ExecutorError, 'EXECUTOR_CONFIG_INVALID'):
                validate_executor_settings({**SETTINGS, 'harness_bins': bad})

    def test_opencode_bins_and_optional_harness_configuration(self):
        from executors.exec_runner import validate_executor_settings
        config = {**SETTINGS, 'harness_bins': {'opencode': '/opt/bin/opencode'},
                  'harness_defaults': {'claude': {'model': 'claude-opus-5-5'},
                                       'codex': {'model': 'gpt-5.4'},
                                       'opencode': {'model': 'provider/model-1', 'agent': 'managed'}},
                  'claude_additional_dirs': ['/srv/handoff', 'handoff/project']}
        self.assertEqual(validate_executor_settings(config), config)
        self.assertEqual(validate_executor_settings(SETTINGS).get('claude_additional_dirs', []), [])
        for override in (
            {'harness_defaults': []}, {'harness_defaults': {'unknown': {}}},
            {'harness_defaults': {'claude': 'opus'}},
            {'harness_defaults': {'claude': {'model': 'opus'}}},
            {'harness_defaults': {'codex': {'model': None}}},
            {'harness_defaults': {'opencode': {'agent': 'bad agent'}}},
            {'harness_defaults': {'opencode': {'agent': 1}}},
            {'harness_defaults': {'claude': {'agent': 'managed'}}},
            {'harness_defaults': {'opencode': {'extra': True}}},
            {'claude_additional_dirs': None}, {'claude_additional_dirs': 'handoff'},
            {'claude_additional_dirs': [None]}, {'claude_additional_dirs': ['']},
            {'claude_additional_dirs': ['../escape']}, {'claude_additional_dirs': ['~/handoff']},
            {'claude_additional_dirs': ['bad\npath']},
        ):
            with self.subTest(override=override), self.assertRaisesRegex(ExecutorError, 'EXECUTOR_CONFIG_INVALID'):
                validate_executor_settings({**SETTINGS, **override})

    def test_repository_machine_paths_preserve_legacy_fallbacks_and_support_named_only_configs(self):
        from executors.transports import repositories_from_settings
        legacy = repositories_from_settings({'repository_paths': {
            'fixture': {'mini_path': '/srv/controller/repo', 'laptop_path': 'repos/repo'}}})['fixture']
        self.assertEqual(legacy.path_for('local', 'laptop-fixture'), '/srv/controller/repo')
        self.assertEqual(legacy.path_for('laptop-fixture', 'laptop-fixture'), 'repos/repo')
        with self.assertRaises(ExecutorError) as missing:
            legacy.path_for('workstation', 'laptop-fixture')
        self.assertEqual(missing.exception.code, 'REPOSITORY_PATH_MISSING')
        repo = repositories_from_settings({'repository_paths': {'fixture': {
            'mini_path': '/srv/controller/repo', 'laptop_path': 'legacy/repo',
            'machines': {'local': '/srv/local/repo', 'workstation': 'repos/repo', 'laptop-fixture': '/srv/laptop/repo'}}}})['fixture']
        self.assertEqual(repo.path_for('local', 'laptop-fixture'), '/srv/local/repo')
        self.assertEqual(repo.path_for('laptop-fixture', 'laptop-fixture'), '/srv/laptop/repo')
        self.assertEqual(repo.path_for('workstation', 'laptop-fixture'), 'repos/repo')
        local_only = repositories_from_settings({'repository_paths': {'fixture': {
            'mini_path': '/srv/controller/repo', 'machines': {'local': '/srv/local/repo'}}}})['fixture']
        self.assertEqual(local_only.path_for('local'), '/srv/local/repo')
        with self.assertRaises(ExecutorError) as missing:
            local_only.path_for('laptop-fixture', 'laptop-fixture')
        self.assertEqual(missing.exception.code, 'REPOSITORY_PATH_MISSING')

    def test_invalid_repository_machine_paths_fail_closed(self):
        from executors.transports import repositories_from_settings
        with self.assertRaisesRegex(ExecutorError, 'REPOSITORY_PATHS_REQUIRED'):
            repositories_from_settings({})
        for value in (None, {}, {'mini_path': 1}, {'mini_path': ''}, {'mini_path': '/srv/repo', 'machines': []},
                      {'mini_path': '/srv/repo', 'machines': {'bad/path': '/srv/repo'}},
                      {'mini_path': '/srv/repo', 'machines': {'cloud': '/srv/repo'}},
                      {'mini_path': '/srv/repo', 'machines': {'workstation': '../escape'}},
                      {'mini_path': '/srv/repo', 'machines': {'local': ''}},
                      {'mini_path': '/srv/repo', 'machines': {'local': 1}},
                      {'mini_path': '/srv/repo', 'laptop_path': 'bad\npath'}):
            with self.subTest(value=value), self.assertRaisesRegex(ExecutorError, 'REPOSITORY_PATHS_INVALID'):
                repositories_from_settings({'repository_paths': {'fixture': value}})

    def test_worktree_policies_parse_per_repository_and_do_not_alias_the_config(self):
        from executors.transports import repositories_from_settings
        from executors.worktrees import WorktreePolicy
        value = {'mini_path': '/srv/controller/repo', 'laptop_path': 'repos/repo',
                 'worktree': {'mode': 'claude-dir', 'copy_includes': True}}
        settings = {'repository_paths': {'fixture': value}, 'wt_bin': '/opt/tools/wt'}
        repo = repositories_from_settings(settings)['fixture']
        self.assertEqual(repo.worktree, WorktreePolicy('claude-dir', True))
        value['worktree']['mode'] = 'wt'
        self.assertEqual(repo.worktree.mode, 'claude-dir')
        for policy in ({'mode': 'claude-hook'}, {'mode': 'git', 'hook': 'script'},
                       {'mode': 'wt', 'copy_includes': True}, {'copy_includes': 'yes'}, []):
            with self.subTest(policy=policy), self.assertRaisesRegex(ExecutorError, 'REPOSITORY_PATHS_INVALID'):
                repositories_from_settings({'repository_paths': {'fixture': {**value, 'worktree': policy}}})
        with self.assertRaisesRegex(ExecutorError, 'REPOSITORY_PATHS_INVALID'):
            repositories_from_settings({'repository_paths': {'fixture': {'mini_path': '/srv/repo'}}, 'wt_bin': '~/bin/wt'})

    def test_handoff_roots_default_empty_and_require_absolute_operator_paths(self):
        from executors.exec_runner import validate_executor_settings
        self.assertEqual(validate_executor_settings(SETTINGS).get('allowed_handoff_roots', []), [])
        value = validate_executor_settings({**SETTINGS, 'allowed_handoff_roots': ['/srv/handoff/']})
        self.assertEqual(value['allowed_handoff_roots'], ['/srv/handoff'])
        for roots in (None, '/srv/handoff', ['relative'], ['~/handoff'], ['/srv/../outside'], [1], ['/srv/bad\n']):
            with self.subTest(roots=roots), self.assertRaisesRegex(ExecutorError, 'EXECUTOR_CONFIG_INVALID'):
                validate_executor_settings({**SETTINGS, 'allowed_handoff_roots': roots})
