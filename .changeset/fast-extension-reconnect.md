---
'better-playwriter': patch
---

Speed up extension reconnection after relay restarts: wake `maintainLoop()` immediately on socket close, skip the redundant post-connect 3s sleep, use a short adaptive HEAD retry burst (`[100, 150, 250, 500, 1000]` ms) after a live connection drops, and run independent post-attach CDP setup commands (`Page.enable`, `Target.setAutoAttach`, `Target.getTargetInfo`) in parallel.
