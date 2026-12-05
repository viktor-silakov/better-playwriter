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

## Run the reference and grading controls

From the repository root, run `node benchmarks/agent-bench/reference.mjs`. It launches a temporary browser and loopback server, prints the private round directory, solves all 31 tasks and checks 14 main near misses and real browser counterexamples. The scripted reference calibrates the grader. Run `node --test benchmarks/agent-bench/round.test.mjs benchmarks/local/iterations.test.mjs` to check scoring and performance decisions.

## Run an agent round

Use a fresh ignored directory. Set `BENCH_BUILD`, `BENCH_DRIVER` and `BENCH_INPUT_MODE` when recording an agent comparison. The report shows both assignment and scoring rubric hashes. Compare only matching rubrics and settings, except for the factor under test. Keep one fresh browser session per assigned app. The operator sets the same model, instruction revision, time budget, driver, tool build and input mode for both comparison arms. Keep the reference, scorer, event log, variant names and other attempts out of the agent's instructions. Deliver only the URL and tasks printed by `begin`. Change the order between paired rounds and use fresh agent contexts for independent repetitions.

~~~sh
export BENCH_MODEL=baseline BENCH_INSTRUCTIONS=prompt-v1 BENCH_BUDGET_MS=300000
ROUND=tmp/agent-bench/round-1
node benchmarks/agent-bench/round.mjs plan "$ROUND" wizard travel
BENCH_LOG="$ROUND/events.jsonl" BENCH_PORT=18080 node benchmarks/agent-bench/server.mjs
~~~

Launch the agent's browser as a separate Chrome process (the provided `slot.sh` does this). A Playwright controller used just to launch or observe the same browser can automatically dismiss native dialogs before the agent answers. Record the launch method alongside the driver and keep it identical for both arms.

From another shell, run `node benchmarks/agent-bench/round.mjs begin "$ROUND" wizard` when delivering the instructions. With a different port set `BENCH_URL`. For CLI calls use the wrapper `benchmarks/agent-bench/bpw.mjs` with `BPW_DIR="$ROUND/wizard"`. Capture the agent's actual final reply and the task IDs it claimed to have completed. A completed status claims all assigned tasks. Use partial for a mixed result. Feed the result to the controller on stdin:

~~~sh
node benchmarks/agent-bench/round.mjs finish "$ROUND" wizard < "$ROUND/wizard-reply.json"
node benchmarks/agent-bench/score.mjs --summary "$ROUND"
node benchmarks/agent-bench/score.mjs --round "$ROUND"  # Full JSON, including per-task evidence times
~~~

A result has `status` (`completed`, `partial`, or `timeout`), `claimed` (a list of task IDs) and `answer` (actual reply). Start and finish each assigned app once. Begin a fresh round for retries. A missing finish remains visible. Stop the agent at the time budget. A timely verified action still counts in a timed-out episode if it remains correct at the end. Receipt tasks also need a timely reply. The report distinguishes late-but-correct claims from unsupported claims. Episodes without a finish have incomplete cost data.

The denominator includes every assigned task, including unstarted apps. A clean episode passes all its tasks without observed collateral actions or false claims. A wizard receipt must also appear in the reply. Report monitored unwanted actions, false completion claims and timed-out episodes separately. Per-task verification time starts at the handoff of the whole app and ends at its observed action or the receipt reply. Elapsed cost per passed task includes time spent in failed episodes. Script and tool-output tokens use o200k_base and exclude model reasoning and prompts. Missing cost measurements are reported as null. Use `round.mjs compare BASE_DIR CANDIDATE_DIR` for matched runs. It checks configurations, rubrics and assigned tasks before reporting gained and lost tasks.

The main set has 14 tasks. Seven earlier held-out tasks are regression cases. Travel has four tasks. Six further transfer cases (find-a/b, change-a/b, recover-a/b) vary the records, order, control labels and task wording on a dispatch board. Report each family separately. Variants within one family share a fixture and are correlated. For a blind run give the participant only the prompt and an isolated browser; once a product change is tuned against a case, retire it from the held-out set.

For inspecting old event logs, the positional `score.mjs <events> [app] [since-ms] [until-ms]` still prints boolean checks. Select `BENCH_ATTEMPT` for mixed logs and supply `BENCH_ANSWER` for a receipt task. Historical events without the evidence required by the new rubric cannot establish a new baseline.
