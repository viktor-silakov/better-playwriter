---
'better-playwriter': patch
---

Ensure `Page.setLifecycleEventsEnabled({ enabled: true })` waits for any in-flight `Page.getFrameTree` response on the same CDP session to be forwarded first, so Playwright does not drop the initial `Page.lifecycleEvent("load")` and hang on subsequent same-document `about:blank#<fragment>` navigations with default `waitUntil: 'load'`.
