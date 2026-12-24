---
"better-playwriter": patch
---

Harden local relay authentication, VM dynamic imports, `chrome.debugger` attach/detach ordering, and crashed target cleanup:

- Auto-generate and enforce a `0600` local relay authentication token (`~/.better-playwriter/relay-token-<port>`) by default for CLI, MCP, and SDK local connections, with a minimal boolean `/extension/slot` probe for replaced extension recovery.
- Intercept dynamic `import()` in `executor.ts` via AST rewriting and remove `vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER` so `import()` enforces `ALLOWED_MODULES` and `ScopedFS` (including `node:fs`, `node:fs/promises`, local ESM scripts, and a read-only `node:v8` subset) and blocks `eval('import(...)')` and `data:` URL escapes.
- Make `sleep()` abortable on `execute` timeout/cancellation, clear `setInterval` timers when `execute` ends, and clear `setTimeout` timers on timed-out or cancelled `execute` runs.
- Track all `chrome.debugger.detach` operations in `pendingDebuggerDetaches`, await in-flight detaches before re-attaching, deduplicate concurrent `reattachTab` runs, and transitively clean up child targets and virtualization state on `Target.targetCrashed` and `Target.detachedFromTarget`.
