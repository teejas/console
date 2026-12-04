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
