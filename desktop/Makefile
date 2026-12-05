.PHONY: build-desktop test test-canvas lint check swift-helper dev dev-watch build
build-desktop:
	node scripts/build.ts
test: build-desktop swift-helper
	node --test 'test/*.test.{mjs,ts}'
test-canvas: build-desktop
	node --test 'test/canvas.test.{mjs,ts}' '../voice/test/canvas.test.{mjs,ts}'
lint:
	node scripts/check.ts
check: lint test
swift-helper:
	node scripts/helper-build.ts
dev:
	npm start
dev-watch:
	(trap 'kill 0' EXIT; node scripts/build.ts --watch & npx --no-install electron-forge start -- --dev-reload)
build:
	npm run make
