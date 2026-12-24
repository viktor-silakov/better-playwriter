---
"better-playwriter": patch
---

Add Playwright/Patchright fork compatibility checks, fix IPv6 and Windows cross-platform handling, serialize root workspace builds, and isolate local sessions from Remote control tunnels:

- Add a driver fork contract test verifying `@xmorse/playwright-core` and `@playwriter/patchright-core` parity across fork APIs (`runWithAbortSignal`, `getExistingCDPSession`, `targetId`, `sessionId`, `frameId`, `selector`, `_startRecording`/`_stopRecording`, `ChannelOwner` custom `util.inspect`, Patchright `isolatedContext` evaluation, and the borrowed CDP session lifetime patch), and serialize root `pnpm build` so `better-playwriter` and `mcp-extension` never build `extension/` concurrently.
- Bracket bare IPv6 hosts (such as `::1`) in `parseRelayHost`, spawn `process.execPath --import tsx` instead of bare `tsx` when starting the relay from source on Windows, and handle case-insensitive Windows drive/directory paths in `ScopedFS`.
- Isolate local CLI/MCP session-owned and assigned tabs from active Remote control tunnels in the extension so remote peers only receive target announcements, CDP events, and command access for shared and remote-owned tabs.
