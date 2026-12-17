# Night Watchman — three-minute demo

**Precondition: seed one real code smell before recording; never fake an issue or log.** The project's normal allowlist must accept the issue, SonarQube must report the real issue on the configured project, and the branch quality gate must be allowed to complete. Do not weaken the gate, auto-merge, or push to `main`. Replace `<ISSUE_KEY>`, `<BRANCH>`, `<PR_URL>`, and `<NIGHT_LOG>` below with values taken from real command output. The six-hour run is a separate official run; this script does not claim it has already happened.

Prepare before the timed recording: install dependencies, configure SonarQube/GitHub access, seed the genuine issue, and have a previous completed overnight report available if showing the morning report first. Do not put credentials in terminal captures.

## 0:00 — problem and morning report

Show the morning report format and its human-review promise:

```bash
ls -lt reports/morning-report-*.md
sed -n '1,100p' reports/morning-report-YYYY-MM-DD.md
```

**Prove on screen:** the report has counts, a fixed/rejected/needs-human breakdown, review guidance, and the sentence “Nothing was auto-merged.” The date path above is a placeholder; use an actual file created by a completed run.

## 0:20 — Tirion, gate, and human review

Show an actual previously completed issue's proof and PR (do not invent a PR URL):

```bash
tail -n 30 runs/latest.log
gh pr view <PR_URL> --json url,state,headRefName
```

**Prove on screen:** the log records verifier checks and a passing SonarQube gate before the PR is opened; the PR is still for a human to review and merge.

## 0:50 — real finding through the crew

Run the real workflow once:

```bash
node dist/cli/main.js watch
```

Then show the real issue and Fixer evidence:

```bash
tail -n 40 runs/latest.log
ls -R runs/evidence/<ISSUE_KEY>
git branch --list 'night-watchman/fix-*'
```

**Prove on screen:** Watcher fetched the seeded SonarQube issue, Triager applied the allowlist, Tirion was invoked for only the queued issue, and the Fixer used a `night-watchman/fix-*` branch. Never use a fabricated fixture or test-stub output as live demo evidence.

## 1:30 — pull-the-plug and resume

For a real checkpoint demonstration, start an overnight loop and wait until the log shows an active cycle. In a second terminal, stop the process abruptly while the cycle is in flight, then restart the same command. A hard kill cannot itself write a final “interrupted” event; the earlier heartbeat/checkpoint and the resumed event are the evidence. Keep the repository under human observation because an in-flight side effect may be replayed.

```bash
node dist/cli/main.js night --hours 6 --tick-minutes 20
# In a second terminal, after confirming the active cycle in the log:
kill -KILL <PID>
node dist/cli/main.js night --hours 6 --tick-minutes 20
```

**Prove on screen:** the restart logs `night.resumed` for the saved checkpoint and continues from unfinished work; completed Omega steps are not repeated. Stable fix branch names and existing-PR checks guard the side effects that may be repeated. If demonstrating graceful stop instead of a hard kill, use `touch runs/STOP`; the loop finishes its current cycle, writes a report, then exits.

## 2:20 — verification, caps, and PR

Show verifier proof and the real PR:

```bash
ls -R runs/evidence/<ISSUE_KEY>
gh pr view <PR_URL> --json url,state,headRefName
grep -E 'gate\.(ok|error|pending)|verifier\.(published|rejected)' runs/latest.log | tail -n 20
```

**Prove on screen:** typecheck/test evidence, the diff/file caps and protected paths, and the branch gate result. If any local check or gate fails, show the rejection/rollback instead; a failed or pending gate must not be described as a successful PR proof.

## 2:45 — six-hour proof and final report

Only after the official six-hour unattended run is actually complete, show its timestamped heartbeat log and generated report:

```bash
grep -E 'night\.(started|heartbeat|cycle_failed|caps|finished|stopped)|report\.written' <NIGHT_LOG> | tail -n 30
ls -lt reports/morning-report-*.md reports/morning-report-*.html
sed -n '1,140p' reports/morning-report-YYYY-MM-DD.md
```

**Prove on screen:** ISO-8601 timestamps span the six-hour window, heartbeats appear even when there is no useful issue work, failures remain visible, and the report contains only observed outcomes. If the official run has not happened, say so; do not imply these proof lines or report already exist.

## Close

Emphasize the boundary: Night Watchman proposes candidate fixes on branches and reports its evidence. **A human reviews and merges; nothing auto-merges.** `LocalSandbox` is not OS confinement, and model-plan limits still apply.
