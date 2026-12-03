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
            {'opencode': '/usr/local/bin/opencode'},
            {'codex': 'relative/codex'},
            {'codex': '~/bin/codex'},
            {'codex': '/opt/../bin/codex'},
            {'codex': '/opt/bin/'},
            {'codex': '/opt/bin/codex\n'},
        ):
            with self.subTest(bad=bad), self.assertRaisesRegex(ExecutorError, 'EXECUTOR_CONFIG_INVALID'):
                validate_executor_settings({**SETTINGS, 'harness_bins': bad})
