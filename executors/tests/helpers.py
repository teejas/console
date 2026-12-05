import dataclasses
import hashlib
import io
import json
from pathlib import Path
import subprocess
import uuid

from executors.exec_runner import RunResult, TaskSpec, iso_now

BASE = 'a' * 40
HEAD = 'b' * 40

SETTINGS = {
    'trusted_repositories': {'console': 'example/console'},
    'git_hosts': ['github.com'],
    'laptop_machine': 'laptop-fixture',
    'mini_machine': 'mini-fixture',
    'orch_terminal': 'orch',
    'git_author_name': 'Fixture',
    'git_author_email': 'fixture@example.invalid',
}


def task(**overrides):
    run_id = overrides.pop('run_id', str(uuid.uuid4()))
    values = dict(run_id=run_id, repo='console', base_sha=BASE, branch=f'exec/{run_id}',
                  harness='claude', model='claude-sonnet-4-5-20250929', brief='Edit the test fixture.', creds=[])
    values.update(overrides)
    return TaskSpec(**values)


def completed(argv, code=0, stdout=b'', stderr=b''):
    return subprocess.CompletedProcess(argv, code, stdout, stderr)


def result(spec, patch=b'test patch\n', status='succeeded'):
    return RunResult(spec.run_id, status, 0 if status == 'succeeded' else 1, spec.base_sha, HEAD,
                     hashlib.sha256(patch).hexdigest(), len(patch), started_at=iso_now(), finished_at=iso_now())


class FakeGit:
    def __init__(self):
        self.calls = []; self.origin = b'git@github.com:example/console.git\n'
        self.ancestor = True; self.dirty = False; self.changed = False; self.committed = False
        self.patch = b'From test\nGIT binary patch\nliteral 3\nfake\n'; self.fail = None

    def __call__(self, argv, **kwargs):
        self.calls.append((argv, kwargs))
        assert argv[0] == 'git', argv
        assert 'core.hooksPath=/dev/null' in argv and 'core.fsmonitor=' in argv
        args = argv[argv.index('-C') + 2:]
        if self.fail and self.fail in args:
            return completed(argv, 1)
        if args[:3] == ['remote', 'get-url', 'origin']:
            return completed(argv, stdout=self.origin)
        if args[0] == 'merge-base':
            return completed(argv, 0 if self.ancestor else 1)
        if args[0] == 'status':
            return completed(argv, stdout=b' M file.py\n' if self.dirty or self.changed else b'')
        if args[0] == 'rev-parse':
            return completed(argv, stdout=((HEAD if self.committed else BASE) + '\n').encode())
        if 'commit' in args:
            self.committed = True
        if args[0] == 'format-patch':
            return completed(argv, stdout=self.patch if self.committed else b'')
        return completed(argv)


class FakeProcess:
    def __init__(self, lines=(), exit_code=0):
        self.pid = 43210; self.returncode = None; self.exit_code = exit_code
        self.stdout = io.BytesIO(b''.join(json.dumps(value).encode() + b'\n' for value in lines))
        self.wait_timeouts = []

    def poll(self):
        return self.returncode

    def wait(self, timeout=None):
        self.wait_timeouts.append(timeout); self.returncode = self.exit_code
        return self.returncode


def planner_task(cwd='/srv/handoff/project', **overrides):
    run_id = overrides.pop('run_id', str(uuid.uuid4()))
    value = {'run_id': run_id, 'harness': 'claude', 'model': 'claude-sonnet-5-5',
             'brief': 'Write a fixture planning report.', 'no_worktree': True, 'cwd': cwd,
             'labels': {'role': 'planning'}}
    value.update(overrides)
    return TaskSpec.from_dict(value)


def assert_executor_event(case, actual, expected, run_id, transport):
    import datetime
    fields = {'schema', 'type', 'run_id', 'transport', 'ts'}
    case.assertEqual(set(actual), set(expected) | fields)
    for key, value in expected.items(): case.assertEqual(actual[key], value)
    case.assertEqual(actual['schema'], 'executor-event-v1')
    case.assertEqual(actual['type'], expected.get('type') or expected.get('event_type'))
    case.assertEqual(actual['run_id'], run_id); case.assertEqual(actual['transport'], transport)
    case.assertIsNotNone(datetime.datetime.fromisoformat(actual['ts']).tzinfo)
