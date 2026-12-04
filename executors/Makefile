PYTHON ?= $(if $(wildcard ../.venv/bin/python),$(abspath ../.venv/bin/python),$(shell command -v python3.12 2>/dev/null || UV_NO_CACHE=1 uv python find --offline 3.12 2>/dev/null || command -v python3))
.PHONY: test test-cloud lint check smoke check-python
check-python:
	@$(PYTHON) -c 'import sys; assert sys.version_info >= (3,11), "Python 3.11+ required; set PYTHON=/absolute/path/to/python"'
test: check-python
	cd .. && $(PYTHON) -m unittest discover -s executors/tests -v
test-cloud: check-python
	cd .. && $(PYTHON) -m unittest discover -s executors/tests -p 'test_cloud*.py' -v
lint: check-python
	$(PYTHON) -m compileall -q . ../cloud-worker
check: lint test
	git diff --check
smoke:
	@echo 'Live smoke is manual and is not run by this target. See README.md for the interactive laptop smoke test steps.'
