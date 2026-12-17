# Night Watchman Architecture (Living Doc)

## Crew Roles and Handoffs
- **Watcher:** Listens for repo/SonarQube events → notifies Triager.
- **Triager:** Evaluates/filters issues for safe fix candidates → hands to Fixer.
- **Fixer:** Writes candidate/branch, submits to Verifier.
- **Verifier:** Runs tests, SonarQube quality gate, and spends budget.
- **Reporter:** Compiles evidence, pushes morning report, rollback links.

## Watcher and Triager
- Watcher uses SonarQube Cloud by default, reads unresolved issues plus the main-branch quality gate and measures, and records whether its source was Sonar or caller input.
- Triager queues only the four explicit safe TypeScript code-smell rules; other issue types/rules require human review. At most three candidates enter a cycle's fix queue.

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
