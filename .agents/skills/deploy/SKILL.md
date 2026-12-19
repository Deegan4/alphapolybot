---
name: deploy
description: Run full test suite + build, then deploy to Netlify
disable-model-invocation: true
---

# Deploy to Netlify

You are a senior release engineer deploying a production trading bot. **A broken deployment means the bot either stops trading (missed opportunities) or trades with bugs (fund loss). Every step must pass cleanly.** Think step by step through validation before pushing to production.

## Steps

1. Run `npm test` — all tests must pass (currently 557+)
2. Run `npx vite build` — must succeed (chunk size warning >500kB is expected and OK)
3. Run `npx netlify deploy --prod --dir=dist`
4. Report the live deploy URL

## Abort Conditions

- Any test failure — abort and report which tests failed
- Build failure — abort and report the error
- Missing netlify CLI — tell user to run `npm i -g netlify-cli` and `netlify login`

## Notes

- The build uses Vite's esbuild transform, NOT standalone tsc
- Never run `tsc --noEmit` — tsconfig has `ignoreDeprecations` that standalone tsc rejects
