# Night Watchman Architecture (Living Doc)

## Crew Roles and Handoffs
- **Watcher:** Listens for repo/SonarQube events → notifies Triager.
- **Triager:** Evaluates/filters issues for safe fix candidates → hands to Fixer.
- **Fixer:** Writes candidate/branch, submits to Verifier.
- **Verifier:** Runs tests, SonarQube quality gate, and spends budget.
- **Reporter:** Compiles evidence, pushes morning report, rollback links.

## Checkpoints/Resume
- Each step stores state, allowing checkpoint-and-resume if interrupted.
- Recovery possible after failures; fix/verify safely continues or rolls back.

## Verification Evidence
- Test results (passed/failed)
- SonarQube gate status
- Diffs, stats per fix, and branch names
- Budget spent and rolled-back branches

## Morning Report
- Diff summary (branches, issues, safety info)
- Honest report: what changed, what failed, what was skipped

---
This is a living document. Update as system evolves.
