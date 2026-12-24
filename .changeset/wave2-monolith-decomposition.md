---
"better-playwriter": patch
---

Decompose mid-layer domains out of `executor.ts`, `cdp-relay.ts`, and `extension/src/background.ts` (Wave 2, no behavior change):

- Extract `executor/{dom-probes,list-helpers}.ts` from `playwriter/src/executor.ts` with full re-exports preserved.
- Extract `relay/{virtualization,session-store,recorder-routes}.ts` from `playwriter/src/cdp-relay.ts`.
- Extract `extension/src/{toolbar-bridge,context-menus,auto-attach}.ts` from `extension/src/background.ts`.
