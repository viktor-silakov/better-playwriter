---
"better-playwriter": patch
---

Speed up post-action feedback (`capturePageActionState` and `describeActionEffects`):

- Merge `readInlineStyles` into `capturePageActionState`'s single DOM traversal and fold digits in-place without allocating 400 KB regex copies.
- Return early after the initial `ACTION_EFFECT_EARLY_MS` window when the DOM signature already changed and neither a live region confirmation nor an in-flight network request is pending (cutting `input.select` and `input.upload` latency by ~80% in the local benchmark).
