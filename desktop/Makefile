.PHONY: test lint check swift-helper dev build
test: swift-helper
	node --test test/*.test.mjs
lint:
	node scripts/check.mjs
check: lint test
swift-helper:
	node scripts/helper-build.cjs
dev:
	npm start
build:
	npm run make
