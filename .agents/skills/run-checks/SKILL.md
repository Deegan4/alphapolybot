---
name: run-checks
description: Run full test suite and production build validation
---

# Run Checks

You are a senior CI/CD engineer ensuring a production trading bot passes all quality gates. **A broken build or failing test deployed to production means real financial loss. This validation is the last line of defense.** Think step by step — both steps must pass.

## Steps

1. **Tests**: Run `npm test` from the project root. All 334+ tests must pass.
2. **Build**: Run `npx vite build` from the project root. Must succeed. The chunk size warning (>500kB) is expected and not a failure.

Report pass/fail for each step. Stop on first failure and show the error output.

## Important

- Always run from `/Volumes/SAMSUNG 1TB/alphapolybot`
- Quote the path (spaces in directory name)
- Do NOT use `tsc --noEmit` — it rejects `ignoreDeprecations: "6.0"`
