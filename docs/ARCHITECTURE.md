# Night Watchman Architecture (Living Doc)

## Crew Roles and Handoffs
- **Watcher:** Listens for repo/SonarQube events → notifies Triager.
- **Triager:** Evaluates/filters issues for safe fix candidates → hands to Fixer.
- **Fixer:** Writes candidate/branch, submits to Verifier.
- **Verifier:** Runs local proof, opens/reuses a PR, then checks the SonarQube PR quality gate; gate errors close and roll back, pending analysis remains pending.
- **Reporter:** Compiles evidence, pushes morning report, rollback links.

## Watcher and Triager
- Watcher uses SonarQube Cloud by default, reads unresolved issues plus the main-branch quality gate and measures, and records whether its source was Sonar or caller input.
- Triager queues only the four explicit safe TypeScript code-smell rules; other issue types/rules require human review. At most three candidates enter a cycle's fix queue.

## Fixer and Verifier
- The Fixer uses `CommandSubagentRunner` to invoke Tirion headlessly with the prompt on stdin, `result-json` output, and `fail-on-ask`. It refuses a dirty tree, derives a stable `night-watchman/fix-…` branch, and checks for an existing PR before invoking Tirion.
- An in-flight step may repeat after resume, so branch names and the existing-PR check are idempotency guards. Tirion runs once per issue per cycle; the workflow cap is three fixes.
- The Verifier checks at most 120 changed lines and five files; tests, `.github/`, SonarQube configuration, and package configuration are protected. It runs typecheck and tests, pushes only the fix branch, then opens or reuses the PR before polling the PR-context quality gate for up to five minutes. SonarQube Cloud Automatic Analysis evaluates `main` and pull requests, not arbitrary short-lived branches, so branch-context polling would never reliably report for these fixes. Gate `OK` passes and updates the PR checks table; `ERROR` closes the PR and deletes the local/remote fix branch; `PENDING` keeps the PR open with an explicit pending result. Nothing auto-merges.
- `LocalSandbox` is not OS confinement by itself. The practical guardrails are branch-only changes, allowlisting, verification, diff/file caps, timeout, and fail-on-ask; the sandbox's confinement report must not be described as a hard isolation boundary.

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
