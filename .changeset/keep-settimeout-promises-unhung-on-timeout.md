---
"better-playwriter": patch
---

Preserve `setTimeout` promise settlement on execute timeout while keeping `sleep()` abortable and clearing `setInterval` loops:

- Avoid clearing one-shot `setTimeout` timers on execute timeout so `await new Promise((resolve) => setTimeout(resolve, ...))` continuations still observe `signal.aborted === true`, run `finally` cleanup, and fail subsequent Playwright calls via `scriptSignal`, while `setInterval` timers are cleared on execute exit and all sandbox timers are cleared on `reset()`/`dispose()`.
