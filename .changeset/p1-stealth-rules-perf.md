---
"better-playwriter": patch
---

Close Patchright main-world evaluation leaks, remove library-specific selectors, and eliminate synchronous hot-path bottlenecks:

- Route internal `page.evaluate` / `frame.evaluate` probes in `missing-control.ts` and `executor.ts` through `evaluateIsolated`.
- Remove Bootstrap/SweetAlert (`.modal.show`, `.modal.in`, `.sweet-alert.visible`, `.swal2-popup`) and Sonner (`[data-sonner-toast]`) selectors in favor of universal ARIA/semantic attributes.
- Switch `createFileLogger` periodic flushes and `ActionRecorder` persistence/screencast frame writes to non-blocking async I/O, stopping the logger flush timer when idle and preventing queue poisoning on transient disk errors.
- Replace double `JSON.stringify` of the `tabs` Map in the extension `store.subscribe` listener with a direct field-by-field comparison.
