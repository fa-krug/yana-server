---
name: leuchtfeuer
description: How this repository's code quality and security checks (Leuchtfeuer) work and how to act on them with the leuchtfeuer CLI. Use when the Leuchtfeuer pipeline job or quality gate failed, the pre-commit hook blocked a commit, you are asked to fix a Leuchtfeuer finding, problem, event or prompt (or got a link like https://<server>/problems/<id>), or you want to check your change before pushing.
metadata:
  generated-by: leuchtfeuer init
---

<!-- Written by `leuchtfeuer init`, which updates this file while the generated-by line above is
there. Delete that line to keep your own edits. -->

# Leuchtfeuer

Leuchtfeuer runs the repository's scanners in CI (secrets, dependencies, licenses, code quality,
tests and coverage, and more, as `.leuchtfeuer.yml` and the project's profile enable), sends the
results to the Leuchtfeuer server, grades them and fails the pipeline when a gate fails. Problems
the team should know about (a failed gate, new findings, a new CVE, a failed pipeline, an error
in the logs) become events with a fix prompt.

Rules that shape every fix:

* **Gates judge only new findings**: what your change adds compared with the baseline. Findings
  that already existed are legacy; they never fail a gate, so don't rewrite unrelated code to
  silence them.
* **Never commit a secret**, not even a test value that looks real: use obvious fakes or build them
  at runtime. A leaked secret must be **rotated** and removed; suppressing it does not make it safe.
* **Never bypass the pre-commit hook** (`git commit --no-verify`). Fix the finding, or suppress it
  with a reason (below).
* Don't edit the generated Leuchtfeuer jobs in the CI file or `.githooks/pre-commit` by hand:
  `leuchtfeuer init` regenerates them.

## The CLI

The `leuchtfeuer` command needs the server's URL and a personal token: `leuchtfeuer login --url
https://<server>` (once per machine) stores both. `leuchtfeuer doctor` checks the setup. Add
`--json` to any command for machine-readable output. Short ids (at least 6 characters, as the
tables show them) work wherever an id is expected.

Exit codes: 0 ok, 1 gate or check failed, 2 usage or other error, 3 not logged in or not allowed,
4 not found, 5 server unreachable or timeout.

| Goal | Command |
| --- | --- |
| Grades and last gate of my projects | `leuchtfeuer status` |
| Open findings of this repository | `leuchtfeuer findings --repo <path>` |
| Only what a branch added | `leuchtfeuer findings --repo <path> --branch <branch> --new` |
| Narrow down | `--severity critical,high`, `--kpi security`, `--tool <id>` |
| Open problems (events) | `leuchtfeuer inbox` (`--project <name>`, `--type gate_failed,bug`) |
| The fix prompt of an event | `leuchtfeuer prompt <event-id or problem link>` |
| Short version of it | `leuchtfeuer prompt <event-id> --handoff` |
| Check staged changes like the hook | `leuchtfeuer precommit -v` |
| Run the scanners locally, no upload | `leuchtfeuer run --no-upload` |

## Fixing a problem

1. Get the details: `leuchtfeuer prompt <event-id>` (an id from `leuchtfeuer inbox`, or the problem
   link from a notification). The prompt names the findings, files and lines and the exact commands
   to verify the fix.
2. Fix the cause in the code. For a failed gate, look only at the new findings of the branch
   (`leuchtfeuer findings --repo <path> --branch <branch> --new`).
3. Verify locally with `leuchtfeuer precommit -v` (staged changes) or `leuchtfeuer run --no-upload`,
   then push: the next pipeline re-checks it, and problems a scan re-checks close by themselves.
4. Problems no scan re-checks (bugs from logs) are closed by hand once the fix is deployed:
   `leuchtfeuer event fixed <event-id> --reason "<what was fixed>"`. A prompt from the web UI may end with
   *After the release* and a one-time token: after the release, run the command it names
   (`leuchtfeuer event fixed <problem URL> --token lfo_…`, no login needed). A problem that should not be
   acted on: `leuchtfeuer event dismiss <event-id> --reason "<why>"`.
5. A dependency that cannot be upgraded yet (the new version breaks the build or another tool):
   record the blocker on the server, not only in the change description, so that nobody retries it:
   `leuchtfeuer deps hold <ecosystem>:<name> --below <first version that breaks> --reason "<blocker>"`
   (ecosystem `npm`, `pypi`, `go`, or `docker` for a base image; `--until YYYY-MM-DD` to look again
   later). It needs the maintainer role; without it, give the reason in the change description. Held
   packages are no longer reported as outdated, and `leuchtfeuer deps update` leaves them alone.

## When a finding is wrong or won't be fixed

Decide with a reason; never just silence it. Ask the user first when the decision is not obvious.

* In the code, on the line or the line above it, with a mandatory reason:
  `# leuchtfeuer:ignore <tool>:<rule> <reason>` (use the language's comment syntax). A directive
  without a reason suppresses nothing. Suppressed findings stay visible with their reason.
* As a recorded decision on the server:
  `leuchtfeuer triage <finding-id> --false-positive --reason "<why>"`,
  `--wont-fix --reason "<why>"`, or
  `--accept-risk --until YYYY-MM-DD --reason "<why>"` (an accepted risk needs an end date).
  `leuchtfeuer triage <finding-id> --reopen` takes a decision back.
* Repository-wide rules belong in `.leuchtfeuer.yml` (`ignore:`).
