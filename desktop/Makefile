.PHONY: test test-canvas lint check swift-helper dev build
test: swift-helper
	node --test 'test/*.test.{mjs,ts}'
test-canvas:
	node --test 'test/canvas.test.{mjs,ts}' '../voice/test/canvas.test.{mjs,ts}'
lint:
	node scripts/check.mjs
check: lint test
swift-helper:
	node scripts/helper-build.cjs
dev:
	npm start
build:
	npm run make
