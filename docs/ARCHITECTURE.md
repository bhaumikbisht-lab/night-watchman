# Night Watchman Architecture (Living Doc)

## Crew Roles and Handoffs
- **Watcher:** Listens for repo/SonarQube events → notifies Triager.
- **Triager:** Evaluates/filters issues for safe fix candidates → hands to Fixer.
- **Fixer:** Writes candidate/branch, submits to Verifier.
- **Verifier:** Runs tests, SonarQube quality gate, and spends budget.
- **Reporter:** Compiles evidence, pushes morning report, rollback links.

## Checkpoints/Resume
- The runner awaits the checkpoint saver at every `workflow.checkpointed` event; the saver writes `runs/checkpoint.json.tmp` and renames it over `runs/checkpoint.json` on persistent disk.
- Resume uses the checkpoint's stored input and completed-node outputs. Finished steps never repeat; the in-flight step may repeat after failure.
- Any later side effects must therefore use deterministic branch names and check for an existing PR before attempting duplicate work.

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
