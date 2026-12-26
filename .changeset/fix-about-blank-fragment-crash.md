---
'better-playwriter': patch
---

Work around a Chromium 159/160 browser-process crash (`SIGTRAP` in `NavigationRequest::BeginNavigationImpl`) by routing extension-initiated same-document `about:blank#<fragment>` `Page.navigate` calls in the relay through `window.location.assign()` in an isolated world instead of forwarding the crashing browser-initiated navigation. Also revert the redundant `createAttachedTab` serialization queue added in `0.0.214` (keeping the `Page.setDownloadBehavior` unsupported-extension cache).
