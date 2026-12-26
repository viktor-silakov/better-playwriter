---
"better-playwriter": patch
---

Fix reconnect death loop when a frozen tab times out during target inventory handshake (code 4005), and fix history navigation (`goBack`/`goForward`) timeouts on Back-Forward Cache restores by synthesizing `Page.lifecycleEvent` for `DOMContentLoaded` and `load`.
