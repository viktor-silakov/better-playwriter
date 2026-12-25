---
'better-playwriter': patch
---

Speed up `snapshot()` and post-action reads/feedback: parallelize `Accessibility.getFullAXTree` with `DOM.getFlattenedDocument`, cache the isolated world in `waitForSnapshotWorld`, switch small pages from `interactive` to `compact` in memory without a second CDP capture, add an O(1) equality check in `createSmartDiff` and a safe `MutationObserver` no-change fast-path for `snapshot({ showDiffSinceLastCall: true })`, deduplicate `waitForQuietDom` per action, include same-origin iframe form fields and cross-origin action frame signatures in post-action feedback, and parallelize pre/post-action probes.
