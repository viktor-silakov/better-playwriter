---
"better-playwriter": patch
---

Batch Cloud API D1 operations and guard against double-billing and orphaned browser VMs:

- Make cloud session cost accounting monotonic and race-safe inside D1 `db.batch()` transactions across `/api/cloud/*` and the scheduled budget cron, eliminating double-charging when `/disconnect`, `/status`, `/connect`, and cron ticks overlap.
- Stop newly created Browser Use VMs and clean up slot placeholders if the post-create D1 batch write fails, and retain `cloud_session` rows when `stopBrowser` fails transiently during budget enforcement so the next cron tick retries termination.
- Batch stopped-session cost updates, stale/dead row deletions, and billing-period rollovers into single D1 round trips, and prioritize free slot indices when claiming session slots.
