# agent-bench

Local pages for measuring how well an agent drives a browser through Better Playwriter. Each app holds spots
where agents lost calls on real sites. The pages report what the user did to the server, and `score.mjs`
scores those events, so a result never depends on the agent's own report.

| App | Path | What it tests |
| --- | --- | --- |
| Corner Shop | /shop | drag under two fixed bars, a suggestion combobox where Enter submits, a date field the page clears on blur, a slider |
| Account | /account | an overlay that hides the page with aria-hidden and has its close button in a frame, prompt and confirm dialogs |
| Data desk | /data | a virtual list of 5,000 rows, a sortable table, a progress bar in a shadow root, icon-only buttons |
| Contact hub | /frames | a form two frames deep, six one-digit code boxes, a native select next to a custom list with the same names |
| Sign-up wizard | /wizard | a Continue button shown only for a valid email, radio cards, a ZIP check, a slow submit |

## Run

```bash
BENCH_LOG=/tmp/bench.jsonl node server.mjs &      # http://127.0.0.1:18080/
node solve.mjs && node score.mjs /tmp/bench.jsonl  # the reference solution scores every task
```

For agent rounds, start one headless Chrome per agent with the extension (`slot.sh`), give each agent one app
from `tasks.mjs`, and have it call the CLI through `bpw.mjs` with `BPW_DIR` set, which logs every call and
its time. Score a round with `node score.mjs <log> [app] [since-ms] [until-ms]`.
