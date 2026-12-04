"""Isolated Mini entrypoint. Importing does not initialize boto3 or call AWS."""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import traceback

if __package__ in (None, ''):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from executors.cloud_protocol import (MAX_FRAME, MAX_STREAM, CloudConfig,
    FAILURE, cloud_task, cloud_wire_task, public_repo_url, save_artifacts, viewer_event)
from executors.exec_runner import ExecutorError, MAX_EVENTS, atomic_json, private_write


def sdk_session(config):
    import boto3
    return boto3.Session(profile_name=config.sso_profile, region_name=config.region)


def runtime_client(session):
    from botocore.config import Config
    return session.client('bedrock-agentcore', config=Config(
        connect_timeout=10, read_timeout=3310, retries={'total_max_attempts': 1}, ignore_configured_endpoint_urls=True))


def sso_token(session):
    from botocore.tokens import SSOTokenProvider
    token = SSOTokenProvider(session._session).load_token()
    if token is None:
        raise ExecutorError('SSO_LOGIN_REQUIRED')
    frozen = token.get_frozen_token()
    if frozen is None:
        raise ExecutorError('SSO_LOGIN_REQUIRED')
    return frozen.token


def clear_sso_cache(session, config, *, cache_dir=None):
    # Match botocore's per-profile SSO token key without reading or printing it.
    profile = session._session.full_config['profiles'][config.sso_profile]
    key = profile.get('sso_session') or profile.get('sso_start_url')
    if not isinstance(key, str) or not key: raise ExecutorError('SSO_CACHE_CONFIG_INVALID')
    root = Path(cache_dir) if cache_dir is not None else Path.home() / '.aws/sso/cache'
    (root / (hashlib.sha1(key.encode()).hexdigest() + '.json')).unlink(missing_ok=True)


def identity_check(session, config, *, token_provider=sso_token, logout=subprocess.run, clear_cache=None):
    try:
        identity = session.client('sts').get_caller_identity()
        import re
        if identity.get('Account') != config.account_id or not re.fullmatch(
            re.escape(f'arn:aws:sts::{config.account_id}:assumed-role/AWSReservedSSO_{config.expected_sso_role}_') + r'[A-Za-z0-9]+/' + re.escape(config.expected_sso_user),
            identity.get('Arn', '')):
            raise ExecutorError('SSO_IDENTITY_MISMATCH')
        token = token_provider(session); sso = session.client('sso')
        def pages(method, key, **kwargs):
            values = []; next_token = None
            while True:
                response = method(accessToken=token, maxResults=1000,
                                  **kwargs, **({'nextToken': next_token} if next_token else {}))
                values.extend(response[key]); next_token = response.get('nextToken')
                if not next_token: return values
        accounts = pages(sso.list_accounts, 'accountList')
        roles = pages(sso.list_account_roles, 'roleList', accountId=config.account_id)
        if [row.get('accountId') for row in accounts] != [config.account_id] or len(roles) != 1 or roles[0].get('roleName') != config.expected_sso_role:
            raise ExecutorError('SSO_SCOPE_MISMATCH')
    except ExecutorError as error:
        if error.code not in {'SSO_IDENTITY_MISMATCH', 'SSO_SCOPE_MISMATCH'}: raise
        try:
            logout(['aws', 'sso', 'logout'], stdout=sys.stderr, stderr=sys.stderr, check=False, timeout=30)
        finally:
            (clear_cache or clear_sso_cache)(session, config)
        raise


class Invocation:
    def __init__(self, task, config, out, client, *, output=None):
        self.task = task; self.config = config; self.out = Path(out); self.client = client
        self.output = output or sys.stdout; self.stopped = False; self.body = None; self.sequence = 0
        self.cancelled = False; self.timed_out = False

    def emit(self, event):
        safe = viewer_event(event)
        if safe:
            self.sequence += 1; safe['seq'] = self.sequence
            self.output.write(json.dumps(safe, allow_nan=False) + '\n'); self.output.flush()

    def stop(self):
        if self.stopped: return
        self.client.stop_runtime_session(runtimeSessionId=self.task.run_id,
            agentRuntimeArn=self.config.runtime_arn, qualifier='DEFAULT')
        self.stopped = True

    def cancel(self, *_):
        self.cancelled = True
        try: self.stop()
        finally:
            if self.body is not None: self.body.close()

    def timeout(self):
        self.timed_out = True
        self.cancel()

    def run(self):
        timer = threading.Timer(self.task.timeout_s, self.timeout); timer.daemon = True
        timer.start(); result_event = None
        private_write(self.out / 'events.jsonl', b'')
        try:
            if self.cancelled: raise ExecutorError('CANCELLED')
            response = self.client.invoke_agent_runtime(agentRuntimeArn=self.config.runtime_arn,
                runtimeSessionId=self.task.run_id, qualifier='DEFAULT', contentType='application/json',
                accept='text/event-stream', payload=json.dumps({'task': cloud_wire_task(self.task),
                    'repo_url': public_repo_url(self.task.repo)}).encode())
            self.body = response['response']
            if response.get('contentType', '').split(';')[0] != 'text/event-stream':
                raise ExecutorError('INVALID_STREAM')
            pending = bytearray(); total = 0
            with (self.out / 'events.jsonl').open('ab') as raw:
                for chunk in self.body.iter_chunks(chunk_size=8192):
                    if self.cancelled: raise ExecutorError('CANCELLED')
                    total += len(chunk)
                    if total > MAX_STREAM: raise ExecutorError('STREAM_TOO_LARGE')
                    pending.extend(chunk)
                    pending = bytearray(pending.replace(b'\r\n', b'\n'))
                    while b'\n\n' in pending:
                        frame, _, tail = pending.partition(b'\n\n'); pending = bytearray(tail)
                        if len(frame) > MAX_FRAME: raise ExecutorError('FRAME_TOO_LARGE')
                        data = b'\n'.join(line[5:].lstrip(b' ') for line in frame.splitlines() if line.startswith(b'data:'))
                        if not data: continue
                        event = json.loads(data)
                        if raw.tell() + len(data) + 1 > MAX_EVENTS: raw.seek(0); raw.truncate()
                        raw.write(data + b'\n'); raw.flush()
                        if isinstance(event, dict) and event.get('event_type') == 'result' and 'result' in event:
                            if result_event is not None: raise ExecutorError('DUPLICATE_RESULT')
                            result_event = event
                        if isinstance(event, dict) and event.get('event_type') == 'error': raise ExecutorError('REMOTE_FAILED')
                        self.emit(event)
                    if len(pending) > MAX_FRAME: raise ExecutorError('FRAME_TOO_LARGE')
            if self.cancelled or result_event is None or pending.strip(): raise ExecutorError('INCOMPLETE_STREAM')
        finally:
            timer.cancel()
            try: self.stop()
            finally:
                if self.body is not None: self.body.close()
                if self.cancelled:
                    atomic_json(self.out / 'invoke-status.json', {'status': 'timed_out' if self.timed_out else 'cancelled'})
        return save_artifacts(self.out, self.task, result_event)


def stop_session(config, run_id, *, session_factory=sdk_session, check_identity=identity_check, client_factory=runtime_client):
    session = session_factory(config); check_identity(session, config)
    return client_factory(session).stop_runtime_session(runtimeSessionId=run_id,
        agentRuntimeArn=config.runtime_arn, qualifier='DEFAULT')


def run_main(argv=None, *, session_factory=sdk_session, check_identity=identity_check, client_factory=runtime_client):
    parser = argparse.ArgumentParser()
    parser.add_argument('--task', type=Path); parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--config', type=Path, required=True); parser.add_argument('--stop', metavar='RUN_ID')
    parser.add_argument('--verify-identity', action='store_true')
    args = parser.parse_args(argv)
    config = CloudConfig.from_dict(json.loads(args.config.read_bytes()))
    if args.verify_identity:
        check_identity(session_factory(config), config)
        print(json.dumps({'event_type': 'init'}), flush=True); return 0
    config.require_runtime()
    if args.stop:
        import uuid
        if str(uuid.UUID(args.stop)) != args.stop: raise ExecutorError('INVALID_RUN_ID')
        stop_session(config, args.stop, session_factory=session_factory, check_identity=check_identity, client_factory=client_factory)
        return 0
    raw = args.task.read_bytes()
    if len(raw) > 8 * 1024 * 1024: raise ExecutorError('INVALID_TASK')
    task = cloud_task(json.loads(raw))
    if task.repo != config.public_repo: raise ExecutorError('POC_PUBLIC_REPO_ONLY')
    session = session_factory(config); check_identity(session, config)
    invocation = Invocation(task, config, args.out, client_factory(session))
    previous = {sig: signal.signal(sig, invocation.cancel) for sig in (signal.SIGHUP, signal.SIGTERM)}
    try:
        result = invocation.run()
        if result.status != 'succeeded':
            print(json.dumps(FAILURE), flush=True); return 1
        return 0
    finally:
        for sig, handler in previous.items(): signal.signal(sig, handler)


def safe_main(argv=None, **kwargs):
    argv = list(sys.argv[1:] if argv is None else argv)
    # Redirect before argparse, SDK import, credentials, parsing, or any exception.
    log = None
    try:
        out = Path(argv[argv.index('--out') + 1])
        if not out.is_absolute(): raise ExecutorError('INVALID_OUTPUT')
        out.mkdir(parents=True, exist_ok=True, mode=0o700)
        log = (out / 'invoke.stderr').open('a'); os.chmod(out / 'invoke.stderr', 0o600)
    except Exception:
        log = open(os.devnull, 'w')
    original_stderr = os.dup(2)
    try:
        os.dup2(log.fileno(), 2)
        with log, contextlib.redirect_stderr(log):
            try:
                return run_main(argv, **kwargs)
            except BaseException:
                traceback.print_exc()
                print(json.dumps(FAILURE), flush=True)
                return 1
    finally:
        os.dup2(original_stderr, 2); os.close(original_stderr)



if __name__ == '__main__':
    raise SystemExit(safe_main())
