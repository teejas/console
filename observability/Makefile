OTELCOL ?= otelcol-contrib
.PHONY: validate install-dryrun monitoring-coverage
validate:
	@python3 -c 'import json,pathlib; [json.loads(p.read_text()) for p in pathlib.Path(".").glob("definitions/*.json")]; print("JSON definitions parse")'
	@node --test validate_policy.mjs collector-fixture.test.mjs incident-replay.test.mjs
	@if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then \
	  set -eu; \
	  docker_config="$${DOCKER_CONFIG:-$$HOME/.docker}"; \
	  validation_dir=$$(mktemp -d); trap 'rm -rf "$$validation_dir"' EXIT; \
	  mkdir -p "$$validation_dir/.config/console-observability"; \
	  cp openobserve.env.example "$$validation_dir/.config/console-observability/openobserve.env"; \
	  cp collector.env.example "$$validation_dir/.config/console-observability/collector.env"; \
	  HOME="$$validation_dir" docker --config "$$docker_config" compose -f compose.yaml config --quiet; \
	  HOME="$$validation_dir" CONSOLE_OTLP_TAILNET_IP=100.64.0.1 CONSOLE_OTLP_TOKEN_FILE=/dev/null \
	    docker --config "$$docker_config" compose -f compose.yaml -f compose.tailnet.yaml config --quiet; \
	  echo "Docker Compose configs valid"; \
	else \
	  echo 'Docker Compose CLI check SKIPPED: docker compose is absent.'; \
	fi
	@if command -v "$(OTELCOL)" >/dev/null 2>&1; then \
	  set -eu; \
	  validation_dir=$$(mktemp -d); trap 'rm -rf "$$validation_dir"' EXIT; \
	  mkdir "$$validation_dir/queue"; printf '%s\n' VALIDATION_PLACEHOLDER > "$$validation_dir/tailnet.token"; \
	  export CONSOLE_OBS_STATE="$$validation_dir" OPENOBSERVE_AUTHORIZATION='Basic VALIDATION_PLACEHOLDER'; \
	  export CONSOLE_OTLP_TOKEN_FILE="$$validation_dir/tailnet.token"; \
	  "$(OTELCOL)" validate --config=otelcol.yaml; \
	  "$(OTELCOL)" validate --config=otelcol.yaml --config=otelcol-tailnet.yaml; \
	else \
	  echo 'Collector validation SKIPPED: otelcol-contrib is absent locally.'; \
	  echo 'After approval and Docker setup, run the pinned container validate commands from: make install-dryrun'; \
	fi

# Print only. This target does not execute the steps or contact the network.
install-dryrun:
	@cat install-steps.txt

# Offline: enumerates instrumentation points, checks observability/instrumentation.json,
# and proves covered entries emit through an in-memory OTLP/HTTP receiver on loopback.
monitoring-coverage:
	node --test monitoring-coverage.test.mjs
	node monitoring-coverage.mjs
