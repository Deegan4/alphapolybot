# Session Sync — Common Update Patterns

## Pattern: New Strategy Added

### CLAUDE.md
1. Add to numbered strategy list in "Ten Trading Strategies" section (update header to match count)
2. Add to "Strategy Viability Ranking" in appropriate tier
3. Add settings fields to "Bankroll Configuration" if relevant
4. Update "Directory Structure" if new directories were created
5. Update test count in "Testing" section

### MEMORY.md
1. Update strategy count in "Project Overview"
2. Update test count in "Project Overview"
3. Add session history entry: "Session N: [Strategy Name] strategy — [brief description]"
4. Optionally create a memory file for complex strategies with non-obvious concepts

### Example Session Entry
```
- Session 28: Polyrec integration — Fade Impulse strategy, OrderBookAnalyticsService (lat_dir, microprice, eat-flow, slope, vol spike), settingsStore v70
```

---

## Pattern: Settings/Bankroll Change

### CLAUDE.md
1. Update "Bankroll Configuration" section with new values
2. Update settingsStore version number wherever mentioned
3. Update strategy enable/disable states if changed

### MEMORY.md
1. Update "Current Bankroll Config" section
2. Update settingsStore version in "Project Overview"
3. Add session history entry

---

## Pattern: Bug Fixes / Lint Fixes / Refactoring

### CLAUDE.md
- Usually no changes needed (bug fixes don't change architecture)
- Exception: if a gotcha was discovered, add to "Critical Gotchas"
- Exception: if test count changed, update "Testing" section

### MEMORY.md
- Add session history entry if significant
- Add gotcha to "Key Gotchas" if a non-obvious issue was found
- Update test count if changed

---

## Pattern: New Agent/Skill/Command/Hook Added

### CLAUDE.md
1. Update "Claude Code Automations" section with new counts and names

### MEMORY.md
- Usually no update needed (automations are documented in CLAUDE.md)
- Exception: if the automation represents a significant workflow change

---

## Pattern: New Service / Infrastructure

### CLAUDE.md
1. Add to "Supporting Services" section
2. Add to "Directory Structure" 
3. Add any new gotchas to "Critical Gotchas"
4. Update WebSocket/API sections if new connections added

### MEMORY.md
1. Add to "Architecture Patterns" if it's a new pattern
2. Add session history entry

---

## Pattern: Dependency/API Change

### CLAUDE.md
1. Update "Market Data" or "Polymarket Exchange" sections
2. Update fee information in "Dynamic taker fees" if fees changed
3. Update "Maker vs Taker Fee Meta" if order modes changed

### MEMORY.md
1. Update relevant section
2. Create/update reference memory file if external API docs were received

---

## What NOT to Update

- Do not update CLAUDE.md for temporary debugging or exploration
- Do not add session history for conversations with no lasting changes
- Do not create memory files for information derivable from `git log`
- Do not duplicate information between CLAUDE.md and MEMORY.md
- Do not add test-specific details (test names, mock patterns) to either file
