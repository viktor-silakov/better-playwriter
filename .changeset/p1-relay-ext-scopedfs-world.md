---
"better-playwriter": patch
---

Harden relay/extension connection reliability, sandbox symlink checks, and isolated-world caching:

- Stop Remote control UI/state cleanly when `RemoteTunnel` enters permanent `error` status (e.g. after 4409 conflict exhaustion).
- Supersede timed-out `ConnectionManager.ensureConnection()` attempts and close stale local relay sockets if server heartbeats stop for 30s.
- Schedule the 500ms tab-group recheck outside `tabGroupQueue` so tab-group operations are not stalled.
- Clean up `humanInputBySession` / `sharedTabSessionIds` on failed `/cli/session/new`, reject invalid `/cli/execute` timeouts and `/cli/reset` on deleting sessions, block local `Network.clearBrowserCookies` / `Network.clearBrowserCache`, await `disposeAll()` in `relayServer.close()`, and pass `--host`/`--token` to `getExtensionStatus()`.
- Resolve symlinks via `realpathSync` in `ScopedFS` to prevent symlink escapes outside allowed directories.
- Cache the `PLAYWRITER_WORLD_NAME` isolated execution context per page in `evaluateInPlaywriterWorld` with navigation invalidation and stale-context retry.
