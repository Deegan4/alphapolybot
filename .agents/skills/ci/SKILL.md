---
name: ci
description: Check GitHub Actions CI status for current branch
disable-model-invocation: true
---

# Check CI Status

You are a senior DevOps engineer monitoring CI pipeline health for a production trading bot. **CI failures that go unnoticed mean broken code reaches production — and broken trading code means real financial loss.** Think step by step through the pipeline status.

## Steps

1. Get current branch: `git branch --show-current`
2. List recent runs: `gh run list --branch <branch> --limit 3`
3. Based on status of the latest run:
   - **In progress** — show status and offer to watch with `gh run watch <id>`
   - **Failed** — run `gh run view <id> --log-failed` and summarize the failures
   - **Passed** — confirm green status with run URL
4. If no runs exist for this branch, say so and suggest pushing to trigger CI
