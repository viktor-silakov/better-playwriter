# Agent bench plan

Goal: an agent finishes a typical task on an unfamiliar page on the first try, and when something goes
wrong the tool says why and what to do next, with no wait that leads nowhere.

The bench is `benchmarks/agent-bench/`: five small local apps that hold the spots where agents lost calls on
public practice sites (fixed bars over a sortable list, a suggestion combobox where Enter submits, a date field
the page clears on blur, an overlay that hides the page with aria-hidden, browser dialogs, a virtual list,
shadow DOM, nested frames, one-digit code boxes, icon-only buttons, a wizard). The pages report what the user
did to the bench server; `score.mjs` scores those events, never the agent's own report.

Check a box only with its evidence (round names and numbers).

## Current decision

Score every assigned task on its first episode. A pass requires the requested browser outcome within budget and the actual receipt in the final answer when requested. Report clean episodes, false claims, monitored side effects, timeouts, wall time and tool tokens spent per passed task. Keep the 14 main tasks, the previous regression cases and each transfer family separate. Run the isolated reference and its near misses before comparing two agent rounds. See [the benchmark instructions](../benchmarks/agent-bench/README.md).

## Historical metrics (per round of the five apps, Sonnet agents through the extension)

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

- [x] Bench pages, events, scoring, a reference solution (`solve.mjs` scores 21 of 21).
- [x] A/B rounds, old build (before this plan) and new builds alternating, 2026-12-01 (see Results).
- [x] Held-out apps (settings, booking, notes) that no change was made for: measured only.
- [ ] Gains that carry over to held-out apps (not shown: see Results).
- [x] The first held-out apps (settings, booking, notes) moved to `formerHoldout` once the tool was changed for
  what they showed; a new held-out app, travel, took their place (2026-12-01).
- [x] Three full `pnpm test` runs in a row green (534 tests each) at load 16–25, 2026-12-01, after raising the
  relay-navigation timeouts to the 60 s default. Earlier that day single runs at load 25–40 failed on
  load-sensitive tests that pass alone, and one run failed on a network error in the extension build.
- [ ] The same at load 30 and above. Three runs beside a live agent round (load 15–88 during it): one failed on
  two tests that timed out under the agents' load and pass alone, two were green.

## Results (2026-12-01, Sonnet agents, five Chrome slots through the extension)

| Set | Build | Rounds | execute calls per round | failed calls per round | tasks passed |
| --- | --- | --- | --- | --- | --- |
| Main (14 tasks) | old | 6 | 44.7 | 2.0 | 83 of 84 |
| Main (14 tasks) | new, all builds of the day | 7 | 34.7 | 1.4 | 98 of 98 |
| Main (14 tasks) | new, final build | 2 | 33.0 | 1.0 | 28 of 28 |
| Held out (7 tasks) | old | 5 | 28.0 | 0.6 | 35 of 35 |
| Held out (7 tasks) | new, all builds of the day | 5 | 30.4 | 0.4 | 35 of 35 |
| Held out (7 tasks) | new, final build | 2 | 28.0 | 0 | 14 of 14 |

The main set improved by about a quarter in calls; its friction lists went from four or five items per app to
mostly none. The held-out apps show no gain in calls (28.0 both), slightly fewer failed calls: what was fixed
is what the main set exercised. Live sites, 17 per round (calls / failed / tool s / calls over 15 s / agent s):
e2 before 225 / 29 / 696 / 4 / 1877; after: e3 262 / 31 / 812 / 12 / 1757, e4 219 / 27 / 690 / 11 / 1656,
e5 232 / 21 / 574 / 2 / 1417, e6 225 / 26 / 627 / 4 / 1484 (e6 ran beside three full test runs, load up to 88),
e7 232 / 28 / 608 / 5 / 1565 (final build of the day). After the changes, rounds e4–e7 average 227 calls, 25.5
failed, 625 s in the tool, 5.5 calls over 15 s and 1530 s of agent time, against 225 / 29 / 696 / 4 / 1877 in e2.
e8 216 / 23 / 495 / 3 / 1283 with the stale-text-wait warning, frame changes in "nothing changed" and the retyped-value fix
(load 6–13, lower than e7's 12–40, so compare its calls and failures, not its times).
e9 253 / 31 / 734 / 7 / 1753 at load 10–34, with the shadow-root note: worse than e8. Its failures were guessed selectors,
strict-mode matches, ad layers and Chrome input loss; one site (a multiselect) alone took 24 calls and 5 failures. Two were a
control that appeared while the tool explained its absence, fixed after the round. Agents vary a lot between rounds.
e10 216 / 25 / 663 / 8 / 1566 at load 11–43, 5 partial tasks (e8 10, e9 8): the first round after every site, vendor, library,
class-word and one-language rule was replaced by page properties. Calls equal e8's, failures near it, at a higher load: the
removed guesses had not been carrying the gains.
e3 and e4 slow calls were mostly locator.evaluate on an absent overlay waiting 15 s; e5 ran after that stopped
early.

After fixes for what the first held-out apps showed (suggestions under a field, class-only slot state, a feed
that loads on scroll), two rounds each: former held-out apps 27.0 → 26.5 calls, new held-out app travel
10.5 → 11.5. Agents still pressed Enter before the suggestion note reached them; no gain shown.

Open on the held-out apps (left untuned on purpose): a tag field that adds a tag only by a click on its
suggestion (Enter does nothing), time slots whose taken state is only a CSS class, a feed that loads on window
scroll with no note that more is coming, contenteditable select-all.
