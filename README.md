# Night Watchman

**A careful overnight repo guardian: triage real SonarQube findings, propose bounded fixes, prove them, and leave a morning report. Humans review and merge.**

## The problem

Small, recurring code-quality issues accumulate while teams are away. Unreviewed bots that modify a default branch are risky, while purely manual triage burns time. Night Watchman automates a narrow, auditable path from a real SonarQube Cloud issue to a verified pull request—never to an automatic merge.

## Crew and guardrails

| Role | Responsibility | Guardrail |
|---|---|---|
| Watcher | Reads unresolved SonarQube issues, quality gate, and measures | Uses the configured project; errors are logged without inventing findings |
| Triager | Applies the deterministic TypeScript code-smell allowlist | Unknown rules go to a human; at most three fixes per cycle by default |
| Fixer | Invokes Tirion headlessly on a deterministic fix branch | One attempt per issue per cycle; refuses a dirty tree; never targets `main` |
| Verifier | Checks diff size, protected paths, typecheck, tests, and the PR quality gate | Opens/reuses the PR after local proof; gate ERROR closes it and rolls back, PENDING stays open, and only OK passes |
| Reporter | Renders deterministic Markdown and self-contained HTML | No model call; escapes values and never overwrites an existing report |

## Tools working together

- **Omega** (`@future-agi/omega-core` 1.5.0) orchestrates and checkpoints the workflow. Finished steps are not repeated on resume; an in-flight step may run again.
- **Tirion** runs headlessly to write the smallest requested code change on a fix branch. It is not called from the report renderer.
- **SonarQube Cloud** provides real issues and branch quality-gate status.
- **GitHub CLI (`gh`)** checks for an existing PR and opens/reuses it after local verification, before polling the PR-context gate.
- **A human** inspects the evidence and merges, if appropriate. No auto-merge and no agent push to `main`.

## Safety and honest limits

- Only allowlisted code smells enter the default fix queue; there are at most three attempts per cycle unless the operator sets a lower cap.
- The verifier blocks changes to `tests/`, `.github/`, `sonar-project.properties`, package configuration and changes beyond 120 lines or five files.
- SonarQube Cloud Automatic Analysis checks `main` and pull requests, not arbitrary short-lived branches. After local proof, Night Watchman opens or reuses the PR and polls its PR-context gate. `OK` passes; `ERROR` closes the PR and rolls back the fix branch; `PENDING` leaves the PR open without claiming success. Cycle failures are logged; the overnight loop continues safely and resumes an unfinished checkpoint before starting a new cycle.
- `LocalSandbox` is not, by itself, OS-level confinement. The project relies on branch discipline, narrow prompts, allowlisting, verifier checks, caps, and timeouts; it does not claim the sandbox is a security boundary.
- Tirion uses the owner's model plan. Night Watchman caps attempts and time instead of dollars; model plan limits still apply.
- No overnight run is guaranteed to finish within a window if an individual operation is still running. No automatic merge is attempted.

## Setup and commands

Node.js 22.18+ is required.

```bash
npm install
npm run build
npm test
```

Configure SonarQube and GitHub CLI authentication for the repository before live commands. Keep credentials out of logs and source control. The configured SonarQube project is `bhaumikbisht-lab_night-watchman` in organization `bhaumikbisht-lab`.

```bash
# One live watch/fix/verify/report cycle
node dist/cli/main.js watch

# Manually request one allowlisted issue (refuses unknown or non-allowlisted issues)
node dist/cli/main.js fix-one --issue <SONAR_ISSUE_KEY>

# Run the overnight loop (default: six hours, 20-minute interval, three fixes per cycle)
node dist/cli/main.js night
node dist/cli/main.js night --hours 6 --tick-minutes 20 --max-fixes-per-cycle 3

# Seconds can replace, but not be combined with, --tick-minutes
node dist/cli/main.js night --hours 6 --tick-seconds 45

# Restarting `night` resumes an unfinished checkpoint first. This command resumes one cycle directly.
node dist/cli/main.js resume

# Ask the loop to stop after its current cycle; it writes a report before exiting
mkdir -p runs && touch runs/STOP
```

The loop never prompts or reads stdin. A `SIGINT`/`SIGTERM` is handled gracefully; an interrupted checkpoint can be resumed by starting `night` again. The hard limit is 50 cycles. Timestamped events and heartbeats are appended to `runs/night-YYYY-MM-DD.log`; durable aggregate state is atomically stored in `runs/night-state.json`.

## Morning report

Each report is written as `reports/morning-report-YYYY-MM-DD.md` and `.html`. If that name exists, the writer uses `-2`, `-3`, and so on. Reports contain counts, fixed PRs and verifier results, rejected fixes with reasons, items needing a human, cycle/heartbeat facts, failures, and review guidance. The HTML is self-contained and follows the system light/dark preference. Reports are evidence summaries, not approval to merge.

## Demo

See the [three-minute demo script](docs/DEMO.md). It uses one intentionally seeded, real-profile-compatible `typescript:S8786` regex issue in `src/sample/legacy-pricing.ts`, demonstrates pull-the-plug resume, and never asks the audience to trust fabricated issues or logs.

## AI disclosure

Tirion is the primary code-writing tool for this project. Omega orchestrates the checkpointed workflow; SonarQube Cloud supplies findings and quality-gate results. Other AI assistance may be used for planning and prompt drafting, but there is no model/LLM call in the Reporter or overnight-loop control logic. Copilot OAuth is not used from Omega code.

## Status

**Official six-hour unattended run completed 2026-12-18.** The log is `runs/night-2026-12-18.log`; the final report is `reports/morning-report-2026-12-18-40.md`. It recorded 18 cycles/heartbeats over six hours: 16 cycles reached the Fixer and each was refused because generated report/run files made the worktree appear dirty; two other cycles failed on Sonar network errors before reaching the Fixer. The dirty-tree check was subsequently fixed to ignore untracked `reports/` and `runs/` artifacts while still refusing tracked-file changes.

The same `typescript:S8786` issue was later fixed in [PR #3](https://github.com/bhaumikbisht-lab/night-watchman/pull/3), which was merged. SonarQube reports the PR gate as **OK** and its GitHub SonarCloud check succeeded. The PR body still says the check is in progress because its final body edit failed; the gate result came from SonarQube, not that body text. [PR #2](https://github.com/bhaumikbisht-lab/night-watchman/pull/2) was the first merged agent PR; [PR #1](https://github.com/bhaumikbisht-lab/night-watchman/pull/1) was an earlier closed attempt. [SonarQube project — PR #3 analysis](https://sonarcloud.io/dashboard?id=bhaumikbisht-lab_night-watchman&pullRequest=3).

## License

MIT. See [LICENSE](LICENSE).

---

Built with Tirion. Runs on Omega. Team PANTHERS, Night Shift hackathon.
