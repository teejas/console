NODE ?= node
PYTHON ?= $(if $(wildcard .venv/bin/python),.venv/bin/python,python3)
BASE ?= origin/main
HEAD ?= HEAD

.PHONY: ci setup test test-voice test-python test-observability test-ci test-desktop test-desktop-canvas typecheck coverage coverage-voice coverage-python coverage-desktop secrets monitoring-coverage actionlint actionlint-local

setup:
	npm ci --ignore-scripts
	npm --prefix voice ci --ignore-scripts
	$(PYTHON) -m pip install -r requirements-ci.txt
	$(NODE) scripts/desktop.ts setup
	git config core.hooksPath .githooks

ci: test typecheck coverage secrets monitoring-coverage actionlint-local

test: test-orch test-voice test-python test-observability test-ci test-desktop test-desktop-canvas
test-voice:
	$(NODE) --test 'voice/test/*.test.{mjs,ts}'
test-python:
	$(PYTHON) -m pytest executors/tests
test-observability:
	$(MAKE) -C observability validate
test-ci:
	$(NODE) --test 'scripts/test-*.{mjs,ts}'
test-desktop:
	$(NODE) scripts/desktop.ts test
test-desktop-canvas:
	$(NODE) scripts/desktop.ts test-canvas
typecheck:
	$(NODE) scripts/typecheck.ts
coverage: coverage-voice coverage-python coverage-desktop
coverage-voice:
	./node_modules/.bin/c8 --all --include 'voice/src/**/*.{mjs,ts}' --include 'voice/hooks/**/*.{mjs,ts}' --include 'voice/scripts/**/*.{mjs,ts}' --include 'voice/bin/**/*.{mjs,ts}' --include 'observability/telemetry-core.{mjs,ts}' --include 'observability/safe-attributes.{mjs,ts}' --exclude 'voice/bin/canvas.mjs' --exclude 'voice/bin/escalation-reply.mjs' --exclude 'voice/bin/inbox-check.mjs' --exclude 'voice/bin/notify.mjs' --exclude 'voice/bin/secretary-tool.mjs' --exclude 'voice/hooks/gate-secretary-send-message.mjs' --exclude 'voice/hooks/inject-voice-inbox.mjs' --exclude 'voice/hooks/record-escalation-handback.mjs' --exclude 'voice/hooks/register-secretary-socket.mjs' --exclude 'voice/hooks/stop-voice-reply.mjs' --exclude 'voice/hooks/voice-ask.mjs' --exclude 'voice/scripts/bench-telemetry.mjs' --exclude 'voice/scripts/canary-socket.mjs' --exclude 'voice/scripts/install-secretary.mjs' --exclude 'voice/scripts/spike-orch-roundtrip.mjs' --exclude 'voice/scripts/tailnet-tls.mjs' --exclude 'voice/src/server.mjs' --exclude '**/*.d.ts' --reporter=text --reporter=json-summary --reports-dir coverage/voice $(NODE) --test 'voice/test/*.test.{mjs,ts}'
	$(NODE) scripts/check-coverage.ts voice
coverage-python:
	$(PYTHON) -m pytest executors/tests --cov --cov-report=term-missing --cov-report=json:coverage/python.json
	$(NODE) scripts/check-coverage.ts python
coverage-desktop:
	$(NODE) scripts/desktop.ts coverage
secrets:
	BASE='$(BASE)' HEAD='$(HEAD)' sh scripts/check-secrets.sh
monitoring-coverage:
	PYTHON='$(PYTHON)' $(NODE) --test observability/monitoring-coverage.test.ts
	PYTHON='$(PYTHON)' $(NODE) observability/monitoring-coverage.ts
actionlint:
	actionlint
actionlint-local:
	@if command -v actionlint >/dev/null 2>&1; then actionlint; else echo 'Warning: actionlint is unavailable; skipping local workflow lint (CI runs it).'; fi

.PHONY: test-voice-tls voice-tls-init voice-tls-renew voice-tls-verify voice-tls-rogue-test
test-voice-tls:
	$(NODE) --test 'voice/test/tailnet-tls.test.{mjs,ts}'
voice-tls-init:
	$(NODE) voice/scripts/tailnet-tls.ts init
voice-tls-renew:
	$(NODE) voice/scripts/tailnet-tls.ts renew
voice-tls-verify:
	$(NODE) voice/scripts/tailnet-tls.ts verify
voice-tls-rogue-test:
	$(NODE) voice/scripts/tailnet-tls.ts rogue-test

.PHONY: test-phase2
test-phase2:
	$(NODE) --test 'voice/test/*phase2*.test.{mjs,ts}' 'voice/test/session-socket-transport.test.{mjs,ts}' 'voice/test/secretary-tool.test.{mjs,ts}'

.PHONY: test-orch check-orch-codex
test-orch:
	$(NODE) --test 'orch-telemetry/test/*.test.{mjs,ts}'
check-orch-codex:
	$(NODE) orch-telemetry/scripts/check-codex-strings.ts
