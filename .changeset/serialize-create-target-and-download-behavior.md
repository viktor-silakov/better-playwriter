---
'better-playwriter': patch
---

Serialize concurrent `Target.createTarget` tab creation, debugger attach, and tab-group assignment in the Chrome extension so parallel clients do not race inside `CrBrowserMain`, and cache extension connections that reject `Page.setDownloadBehavior` as a browser-level command to avoid repeated failing calls and log noise.
