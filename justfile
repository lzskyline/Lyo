set shell := ["zsh", "-cu"]
set windows-shell := ["bash", "-cu"]
doctor:
    @node scripts/harness/doctor.mjs
status:
    @node scripts/harness/status.mjs
gen-schema:
    @node packages/doc-schema/scripts/generate.mjs
gen-tokens:
    @node packages/design-tokens/scripts/generate.mjs
gen-bindings:
    @cargo run -p lyo-app --bin export-bindings
check:
    @node packages/doc-schema/scripts/generate.mjs --check
    @node packages/design-tokens/scripts/generate.mjs --check
    @node scripts/harness/check-tokens.mjs
    @node scripts/harness/check-architecture.mjs
    @node scripts/harness/check-doc-schema.mjs
    @node scripts/harness/check-bindings.mjs
    @node scripts/harness/check-specs.mjs
    @node scripts/harness/check-deps.mjs
    @node scripts/harness/check-offline.mjs
    @node scripts/harness/check-startup-imports.mjs
    @node scripts/harness/check-agents.mjs
    @node node_modules/@biomejs/biome/bin/biome check packages/editor/src packages/ui/src packages/diagrams/src packages/host-bridge/src packages/bindings/src packages/doc-schema/src apps/lyo-app/src tests
    @pnpm exec tsc --noEmit -p packages/editor/tsconfig.json
    @pnpm exec tsc --noEmit -p packages/diagrams/tsconfig.json
    @pnpm exec tsc --noEmit -p packages/ui/tsconfig.json
    @pnpm exec tsc --noEmit -p packages/host-bridge/tsconfig.json
    @pnpm exec tsc --noEmit -p packages/bindings/tsconfig.json
    @pnpm exec tsc --noEmit -p packages/doc-schema/tsconfig.json
    @pnpm exec tsc --noEmit -p packages/design-tokens/tsconfig.json
    @pnpm exec tsc --noEmit -p apps/lyo-app/tsconfig.json
    @cargo fmt --all -- --check
    @cargo clippy --workspace --all-targets -- -D warnings
check-harness:
    @node scripts/harness/check-harness.mjs
test:
    @node node_modules/vitest/vitest.mjs run --testTimeout "${LYO_VITEST_TEST_TIMEOUT_MS:-5000}"
    @cargo nextest run --workspace -E 'not binary(=f012_fuzz)'
    @just fuzz-sync 64
fuzz-sync N="64":
    @PROPTEST_CASES={{N}} cargo nextest run -p lyo-sim --test f012_fuzz
verify:
    @just check
    @just check-harness
    @just test
    @pnpm --filter @lyo/app build
    @node scripts/perf/dist-size.mjs
verify-recovery:
    @node scripts/verify-recovery.mjs
release target="mac":
    @if [ "{{target}}" = "win" ]; then node scripts/release-win.mjs; elif [ "{{target}}" = "android" ]; then node scripts/release-android.mjs; else node scripts/release-mac.mjs {{target}}; fi
nightly:
    @just verify
    @just fuzz-sync 10000
    @just verify-recovery
    @pnpm --filter @lyo/app build
    @mkdir -p tests/reports/nightly
    @cd apps/lyo-app && (npx vite preview --host 127.0.0.1 --port 5198 --strictPort > ../../tests/reports/nightly/editor-preview.log 2>&1 & preview_pid=$$!; trap 'kill "$$preview_pid" 2>/dev/null || true' EXIT INT TERM; ready=0; for attempt in $$(seq 1 100); do if curl -fsS http://127.0.0.1:5198/ >/dev/null; then ready=1; break; fi; sleep 0.1; done; if [ "$$ready" -ne 1 ]; then echo 'nightly: vite preview did not return HTTP 200' >&2; exit 1; fi; cd ../..; LYO_PERF_URL=http://127.0.0.1:5198/ node scripts/perf/editor-perf.mjs --json; node scripts/perf/dist-size.mjs)
