---
"better-playwriter": patch
---

Reduce relay memory retention and hot-path serialization overhead, and preserve previous CDP logs across restarts:

- Clean up `extensionDownloadBehavior` on extension disconnect and `scopedRecorderClients` on Playwright client disconnect.
- Defer `JSON.stringify` in `sendToPlaywright` until at least one recipient passes target filtering, and hoist shared `findEventTarget` lookup outside the per-client broadcast loop.
- Rotate existing `cdp.jsonl` to `cdp.jsonl.1` on relay startup instead of truncating it.
