---
"better-playwriter": patch
---

Fix four P0 reliability bugs across the extension, relay, and snapshot tools:

- Keep cached page CDP sessions attached during `showAriaRefLabels` and `getLabelBoxesForRefs`, and evict cached adapters from `cdpSessions` / `frameSessions` if detached.
- Serialize paced `humanInput` forwarding and `Page.captureScreenshot` UI hide/show per tab in the relay to prevent command interleaving.
- Add explicit timeouts to `chrome.debugger.sendCommand` calls in `attachTabDebugger`, `reattachTab`, `removeExtensionPagesFromHistory`, and `announceConnectedTabs`.
- Scope `preserveTabsOnDetach` to `connecting` tabs and non-remote disconnects so real `chrome.debugger.onDetach` events on connected tabs are never silently dropped.
