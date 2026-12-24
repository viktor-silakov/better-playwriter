---
"better-playwriter": patch
---

Decompose leaf modules out of `executor.ts`, `cdp-relay.ts`, and `extension/src/background.ts` (Wave 1, no behavior change):

- Extract `executor/{types,snapshot-format,formatting,sandbox}.ts` from `playwriter/src/executor.ts` with full re-exports preserved.
- Extract `relay/{constants,http-security,remote-dialer}.ts` from `playwriter/src/cdp-relay.ts`.
- Extract `extension/src/{runtime-state,offscreen-client,icons}.ts` from `extension/src/background.ts`.
