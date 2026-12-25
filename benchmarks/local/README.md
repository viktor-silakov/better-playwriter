# Local performance baseline

From a bootstrapped checkout, run the suite, which builds the CLI before timing. The runner automatically discovers an extension-capable Chrome for Testing executable (Chrome 153+) when available; set `PLAYWRITER_TEST_BROWSER` to override it.

```sh
pnpm bench:local 7
```

The runner builds the extension from the checkout for a fresh loopback relay port. It launches headless Chrome with a temporary profile, a 1280 × 800 viewport, a local fixture server and a persistent MCP client. The relay and browser use temporary storage. The CLI, MCP and HTTP cases all drive the same extension-backed browser. One complete warm-up round precedes the measured rounds. Each round creates fresh sessions and tabs. Browser startup, extension build and MCP handshake are outside the measurements.

The default driver is Playwright with human input off. To measure another configuration, run e.g. `pnpm bench:local 7 --patchright --human-input`. Capture a separate baseline for each configuration.

| Workload | Measurement and success condition |
| --- | --- |
| Session and transport | Create a session, create a tab, execute a constant over relay HTTP, launch a CLI process to execute it, and execute it over a connected MCP client. Check the result. Session creation includes extension discovery. |
| DOM size and frame count | Navigate to a local ledger with 10 rows, 1,000 rendered rows, or 10 rows plus 12 same-origin frames. Check all six controls in each timed snapshot, the first and last rows of the large table, and a checkbox hint on the framed page. During warm-up, also read the checkbox directly from the twelfth child frame. Click a counter and verify it changed. |
| Click latency | Total HTTP execute duration, time from request initiation to the page's click handler, and time from handler to response. The latter two use the same machine's millisecond wall clock. They include transport and scheduling. |
| Forms and lists | Fill and read a field, select an option, attach an in-memory file, open and inspect a popup, check a checkbox two frames deep, select a visible record, then scroll a 5,000-record virtual list and select a newly rendered record. Verify DOM outcomes. |
| Supply counter | Sort stock, reserve the lowest-priced item, correct an incomplete collection form and verify the receipt, basket and balance. Switch credit operations, reject an overdraft and verify a successful redemption against account history. Pickup options and the replacement credit form appear asynchronously. Each timing covers a full workflow. |
| Capture | Capture a PNG and check its byte count. Start the action recorder, click and stop it, checking the saved action event. Start native AV1 recording, act, stop and verify nonempty output. Media stays in the temporary workspace. |
| Network and logging | Fetch 24 loopback responses concurrently and validate all bodies. Separately run the production CDP logger through 1,200 synthetic messages, flush and rotate, and check the 500 retained entries. The logger timing covers one complete batch. |
| Errors and concurrency | Execute concurrently in two sessions. Throw a fixture error and verify the original tab responds on the next execute. Check that another session cannot see the owned tab. |
| Recovery and teardown | Stop the owned relay process, start a new one, wait for extension inventory, verify the original session sees its tab, its JS state cleared, and the other session still cannot see that tab. Delete sessions with tab cleanup. |
| Bottleneck scenarios | Measure cross-origin OOPIF interaction (`oopif.*`), `snapshot.diff` and `snapshot.search`, `screenshot.labeled`, `page.markdown`, `page.cleanHtml`, `screenshot.concurrent`, and `cdp.event.storm`. |

To try the supply counter by hand, run `node benchmarks/agent-bench/server.mjs` from the repository root and open `http://127.0.0.1:18080/supplies`.

## Compare revisions

Each run prints its JSON path under the ignored `tmp/local-bench/` directory. Reports include raw millisecond samples, product revision, browser version, driver settings and completion status. Failures exit nonzero. The round and latest timed operation in a partial report help locate the failure.

```sh
pnpm bench:baseline
pnpm bench:compare
node benchmarks/local/compare.mjs --latest --fail-on-regression 10
node benchmarks/local/compare.mjs tmp/local-bench/BASE.json tmp/local-bench/CANDIDATE.json
```

`pnpm bench:baseline` builds the CLI and saves a pinned 5-round baseline to `benchmarks/local/history/baseline.json` (plus a driver-specific copy). `pnpm bench:compare` compares that baseline against the latest completed matching run in `benchmarks/local/history/`, printing macro KPIs, the top-5 candidate bottlenecks, and all scenarios sorted by `baselineMs` descending. Pass `--fail-on-regression [pct]` (default `10%`, ignoring scenario deltas below `5 ms`) to exit nonzero on regressions.

Reports also record `hostLoad` (`cpuCount`, start/end/per-round 1- and 5-minute load averages, `maxLoad1`, and `noisy`). `compare.mjs` prints warnings when either run reports noisy host load or a dirty git working tree.

Use the same machine, power settings, browser, sample count and background load. Keep the fixtures and runner identical across the two product revisions. The comparison checks recorded environment fields, workload hash and scenario names and prints the change in median and both p95 values. Positive change means the candidate took longer. With seven samples, nearest-rank p95 is the slowest observed run. Use 30 or more rounds and repeat both revisions when investigating tail latency.

These results characterize a local headless browser, synthetic data and a short interactive session. Long-session memory growth, OS profile discovery, popup and toolbar usability, cross-site out-of-process frames, audio quality, streaming and cloud transport need separate workloads. The existing agent benchmark covers task completion by an agent.

## HTML history

Each run refreshes `benchmarks/local/history/report.html`. Open it directly in a browser. To rebuild the report from existing JSON files, run `pnpm bench:report`. Timestamped JSON files accumulate in the ignored history directory and survive cleanup of `tmp/local-bench/`. Both the archive and the standalone HTML stay on this machine.

Select a run to compare against the most recent completed earlier revision with matching machine, runtime, browser, driver, input settings and round count. When only the same revision is available, the previous matching run is used. A workload change is marked in the report. Click an operation to chart its history. Missing values appear as dashes and gaps. Open a partial run to inspect its last operation and measured command failures.

Each round records elapsed time and execution-command outcomes, including setup and verification outside timed operations. Throughput is successful commands per second of measured wall time. Input and output are tokenized locally using o200k_base; only counts are saved. These numbers cover the script and textual response, excluding protocol envelopes, image data, model prompts and reasoning. The expected error in the recovery workload counts as a successful outcome. An assertion failure still marks the run incomplete. New snapshot measurements include the full returned snapshot in place of the former 500-character excerpt.

## Improvement iterations

Policy 2 groups by environment, workload hash, tokenizer, round count and preselected target. Use `BENCH_TARGET=round` (default), an operation name or `tokens` for script and tool output. The first clean complete run of five or more rounds establishes the baseline. Historical policy-1 decisions keep their original labels.

Measure five independent processes in order A, A, B, A, B. A is the incumbent and B the candidate. Both A/B pairs must beat the absolute difference between the first two A runs and meet the selected target: at least 5% lower median time with separated middle quartiles or 3% fewer tokens. Each pair also allows at most 5% slower rounds, 5% lower command throughput, 2% more tokens, and no increase in failures or median commands. Keep runs for an experiment on the same workload and target. An interrupted run in the series breaks the sequence. Unexpected errors remain a guardrail because the runner aborts on failed assertions. One calibration estimates local noise; repeat a full series when host load or the decision stakes warrant it.

The CLI and HTML identify maxima for fewer than 20 samples. Each round records the peak RSS of the benchmark's relay processes (maximum of their process lifetime high-water marks, including startup) and current RSS after session teardown in the restarted relay. Browser memory and forced garbage collection are outside this measurement.

For an inconclusive run, select one or more numbered experiments in **Следующие шаги** and copy the task into the agent chat. The agent implements one hypothesis at a time, runs independent correctness checks and benchmarks a clean candidate. Discard or revert only the experiment's own unsuccessful changes, then try the next selection. A standalone HTML report can prepare a selection offline. Execution happens in the workspace agent session.

Slow relay restarts (at least 1500 ms) and failed restart checks retain a phase trace in the selected run's HTML report and in `benchmarks/local/history/traces/`. Each trace includes elapsed time, poll count, observed tab count and the last verification reached. After a failure, a bounded read through the extension counts matching fixture tabs in Chrome. With a unique match it checks whether the extension tracks it and whether its debugger answers. This later observation is recorded separately from the first ready inventory. Round zero is the warm-up. Set `BENCH_RESTART_TRACE_MS=0` to capture every restart. Trace files contain only fixed stage names, counts, timings and completion flags.

The raw report records request and reply times and the start and completion of each `supplies.credit` step. A missing reply has a null timestamp. On failure, the report includes the last observed form state and its observation time. The runner reads step progress from a local journal even when the relay is offline. Each transaction runs once.

For a credit request still pending after 10 or 30 seconds, the runner queries its execution ID through the relay status endpoint. On error it takes one more sample. Each read has a one-second limit. The raw report records when each lookup began and ended. A null state means the lookup failed. A completed execution can still have a missing HTTP reply.
