---
name: session-sync
description: This skill should be used at the END of every conversation session to synchronize AGENTS.md and MEMORY.md with work completed during the session. Trigger when the user says "sync", "update docs", "session sync", "end of session", "wrap up", or when a significant chunk of work has been completed and the conversation is winding down.
---

# Session Sync — End-of-Chat Documentation Update

Synchronize AGENTS.md (project instructions) and MEMORY.md (persistent memory index) with all work completed during the current session. This prevents documentation drift where code evolves but docs stay stale.

## When to Run

- At the end of every conversation session
- After completing a significant feature, refactoring, or configuration change
- When the user says "sync", "update docs", "wrap up", or "end of session"
- Proactively when the conversation is clearly wrapping up

## Process

### Phase 1: Gather Session Changes

Determine what changed during this session by examining:

1. **Git diff** — Run `git diff --stat` and `git diff --name-only` to see all modified files
2. **Conversation context** — Review what was built, fixed, or changed during this chat
3. **Test count** — Run `npm test 2>&1 | tail -5` to get current test count
4. **settingsStore version** — Grep for the current persist version number

### Phase 2: Update AGENTS.md

Read `/Volumes/SAMSUNG 1TB/alphapolybot/AGENTS.md` and update ONLY the sections affected by this session's work. Common updates:

**Architecture section** — New strategies, services, or supporting systems added:
- Strategy list and descriptions (currently 11 strategies)
- Supporting services list
- Strategy viability ranking changes

**Directory structure** — New files or directories created

**Critical gotchas** — New gotchas discovered during debugging or implementation

**Testing** — Update test count if it changed (currently "1197 tests across 46 files")

**Bankroll configuration** — If risk settings, trade sizes, or strategy enables changed

**settingsStore version** — If version was bumped (currently v70)

**Codex Automations** — If agents, skills, commands, or hooks were added/modified

#### AGENTS.md Update Rules

- Do NOT rewrite the entire file — only edit changed sections
- Do NOT add sections that duplicate information already present
- Do NOT remove existing content unless it's factually wrong
- Keep the same style and formatting as existing content
- Update numbers (test count, strategy count, settings version) to current values
- If a new strategy was added, add it to BOTH the numbered strategy list AND the viability ranking

### Phase 3: Update MEMORY.md

Read `/Users/deegan4/.Codex/projects/-Volumes-SAMSUNG-1TB-alphapolybot/memory/MEMORY.md` and update:

**Project Overview section** — Update counts (strategies, tests, settingsStore version) if changed

**Current Bankroll Config** — If any risk/trade settings changed

**Session History** — Add a one-line entry for the current session:
```
- Session N: [Brief description of what was done]
```

**New topic files** — If a new memory file was created during this session, add it to the "Topic Files" section

**Key Gotchas** — If new gotchas were discovered, add to the quick reference list

#### MEMORY.md Update Rules

- MEMORY.md is an INDEX — keep entries short (one line per item, under 150 chars)
- Session history entries should be one line summarizing the session's theme
- Do NOT add ephemeral task details — only information useful in future sessions
- Update existing entries rather than duplicating (e.g., update test count in Project Overview)
- If a new memory `.md` file was created, add a pointer to it in the appropriate section

### Phase 4: Create/Update Memory Files (if needed)

If the session introduced a significant new topic that warrants its own memory file (e.g., a new strategy, a new integration, a major architectural change):

1. Create a file in `/Users/deegan4/.Codex/projects/-Volumes-SAMSUNG-1TB-alphapolybot/memory/` with frontmatter:
```markdown
---
name: descriptive-name
description: One-line description for relevance matching
type: project
---

[Content]
```

2. Add a pointer to MEMORY.md

Only create new memory files for topics that are:
- Non-obvious from reading the code
- Useful context for future sessions
- Not already documented in AGENTS.md

### Phase 5: Verify

After making edits:
1. Confirm AGENTS.md is valid markdown (no broken formatting)
2. Confirm MEMORY.md is under 200 lines (truncation limit)
3. Report a summary of what was updated

## Output Format

After completing the sync, report:

```
## Session Sync Complete

### AGENTS.md Updates
- [List of sections updated and why]

### MEMORY.md Updates
- [List of entries added/modified]

### New Memory Files
- [Any new .md files created, or "None"]

### Current Stats
- Strategies: [N]
- Tests: [N] across [N] files
- settingsStore: v[N]
- Bankroll: $[N]
```

## Reference

For the current state of memory files, check:
- Memory directory: `/Users/deegan4/.Codex/projects/-Volumes-SAMSUNG-1TB-alphapolybot/memory/`
- AGENTS.md: `/Volumes/SAMSUNG 1TB/alphapolybot/AGENTS.md`
- See `references/update-patterns.md` for common update patterns
