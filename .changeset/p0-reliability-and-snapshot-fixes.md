---
"better-playwriter": patch
---

Fix P0 session reliability, isolation, recorder token auth, child-frame snapshot refs, and offline extension builds:

- Bound `ensureConnection()` by the requested `execute` timeout and abort signal so a hung CDP or browser connection fails cleanly with `terminalStage: 'connection'`, closes late abandoned connections, and never wedges `operationTail`.
- Fix `ConnectionManager` global timeout cleanup in the Chrome extension so superseded or timed-out WebSocket handshakes abort cleanly and always run `handleClose` when the live socket closes.
- Authenticate toolbar `Record skill` (`/recorder/tab/start` and `/recorder/tab/stop`) against token-protected relays via a capability-gated `recorderAuth` bearer token over `/extension`, with a direct-loopback `installId` fallback for older extensions.
- Isolate `Storage.getCookies` and `Storage.setCookies` to targets visible to the requesting session (`visibleTargets()`), and disable `Runtime` on Chrome when the last holding client disconnects so subsequent Patchright sessions stay clean.
- Restore `@eN` snapshot refs for child frames whose root AX node uses role `WebArea`, skip `to-playwright` `cdp.jsonl` serialization when zero Playwright clients are connected (`72.6 ms` and `4.36 MB` saved per 2,000 idle events), cache auto-attach settings in the service worker to avoid storage/tab IPC on non-matching tab loads (`297.2 ms -> <0.01 ms` across 50 tab updates), and vendor Prism.js locally for faster offline extension builds across custom `BETTER_PLAYWRITER_EXTENSION_DIST` outputs (`4.98 s -> 1.88 s`).
