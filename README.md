# Night Watchman

**Overnight repo guardian.**

## One-line Pitch
Night Watchman is an autonomous overnight team of Omega agents (via Tirion) that watches your repository, reads SonarQube Cloud issues, makes safe fixes, verifies with tests and SonarQube, and leaves a morning report. No auto-merge.

## The Problem
Codebases accumulate issues overnight. Teams waste time triaging low-confidence scanner reports and fear bot-committed changes. Human-in-the-loop, transparent, accountable bots are rare. Night Watchman solves this by transparently triaging and fixing only clear/allowed issues overnight, never merging directly.

## Crew Roles
- **Watcher:** Monitors repos and SonarQube Cloud for new issues.
- **Triager:** Filters and prioritizes actionable, safe issues.
- **Fixer:** Prepares and pushes candidate fixes, never to main.
- **Verifier:** Runs tests and checks SonarQube quality gate for each branch/fix.
- **Reporter:** Summarizes the night’s changes, issues fixed, evidence, and potential rollbacks.

## Safety Rules
- Only works in branches; never auto-merges to main
- Fixes only on allowlisted issues
- Diff cap: large/dangerous changes blocked
- Rollback/undo supported
- Spend cap: budget enforced per run
- Honest morning report with diff/coverage/test evidence

## Tech Stack
- Tirion (autonomous orchestration/execution)
- Omega agents (@future-agi/omega-*)
- SonarQube Cloud
- Node.js (>=22.18)

## Setup
1. Install Node.js 22.18+.
2. Clone this repo.
3. Run `npm install`.
4. Copy `.env.example` to `.env` and fill in real values (keep secrets safe!).

## Status
Scaffold stage. (No agent logic implemented yet; structure only.)

---
Built with Tirion. Runs on Omega. Team PANTHERS, Night Shift hackathon.
