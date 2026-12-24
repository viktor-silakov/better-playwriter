---
"better-playwriter": patch
---

Reduce CDP round trips during `snapshot()` by combining main-frame DOM probes (`hiddenRegions`, `draggables`, `clickables`, `loadMore`, `scrollingLists`, `cssBars`, and `inlineStyles`) into a single `evaluateIsolated` call running in parallel with `getAriaSnapshot`, and batching `frameElement()` metadata reads in `describeChildFrames`.
