OTELCOL ?= otelcol-contrib
.PHONY: validate install-dryrun
validate:
	@python3 -c 'import json,pathlib,plistlib; [json.loads(p.read_text()) for p in pathlib.Path(".").glob("definitions/*.json")]; [plistlib.loads(p.read_bytes()) for p in pathlib.Path("launchd").glob("*.plist.in")]; print("JSON definitions and launchd templates parse")'
	@node --test validate_policy.mjs
	@if command -v "$(OTELCOL)" >/dev/null 2>&1; then \
	  set -eu; \
	  validation_dir=$$(mktemp -d); trap 'rm -rf "$$validation_dir"' EXIT; \
	  mkdir "$$validation_dir/queue"; printf '%s\n' VALIDATION_PLACEHOLDER > "$$validation_dir/tailnet.token"; \
	  export CONSOLE_OBS_STATE="$$validation_dir" OPENOBSERVE_AUTHORIZATION='Basic VALIDATION_PLACEHOLDER'; \
	  export CONSOLE_OTLP_TAILNET_IP=100.64.0.1 CONSOLE_OTLP_TOKEN_FILE="$$validation_dir/tailnet.token"; \
	  "$(OTELCOL)" validate --config=otelcol.yaml; \
	  "$(OTELCOL)" validate --config=otelcol.yaml --config=otelcol-tailnet.yaml; \
	else \
	  echo 'Collector validation SKIPPED: otelcol-contrib is absent.'; \
	  echo 'Get the pinned OSS darwin-arm64 build with checksum verification: make install-dryrun'; \
	  echo 'After review/install: make validate OTELCOL=/absolute/path/to/otelcol-contrib'; \
	fi

# Print only. This target does not execute the steps or contact the network.
install-dryrun:
	@cat install-steps.txt
