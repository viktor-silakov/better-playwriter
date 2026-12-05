---
'better-playwriter': minor
'@xmorse/playwright-core': patch
---

Release borrowed debugger sessions when their Chrome targets close. Click feedback gives delayed controls and busy live regions time to respond. CPU-heavy scripts can call `await yieldToRelay()` between batches so Stop agent and other sessions stay responsive. The bundled MCP instructions fit the tool description budget.
