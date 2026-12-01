# Agent bench plan

Goal: an agent finishes a typical task on an unfamiliar page on the first try, and when something goes
wrong the tool says why and what to do next, with no wait that leads nowhere.

The bench is `benchmarks/agent-bench/`: five small local apps that hold the spots where agents lost calls on
public practice sites (fixed bars over a sortable list, a suggestion combobox where Enter submits, a date field
the page clears on blur, an overlay that hides the page with aria-hidden, browser dialogs, a virtual list,
shadow DOM, nested frames, one-digit code boxes, icon-only buttons, a wizard). The pages report what the user
did to the bench server; `score.mjs` scores those events, never the agent's own report.

Check a box only with its evidence (round names and numbers).

## Metrics (per round of the five apps, Sonnet agents through the extension)

| Metric | How | Target |
| --- | --- | --- |
| Tasks passed | score.mjs | 14 of 14 |
| execute calls | bpw.mjs calls.jsonl | fewer than 2.5 per task |
| Failed execute calls | same | at most 1 per round |
| Time in failed calls | same | under 5 s per round |
| Calls over 15 s | same | 0 |
| Full `pnpm test` | three runs in a row | green under load 30 |

Agent time follows the machine load: compare it only between rounds at similar load, and compare builds in
alternating rounds (old, new, old, new), never one round each.

## Tasks

- [x] Bench pages, events, scoring, a reference solution (`solve.mjs` scores 14 of 14).
- [ ] Baseline and A/B rounds of the build before this plan against the current one.
- [ ] Fix what the rounds show, as general rules (a property of the page, never a site).
- [ ] Load-proof full test runs.
