---
'better-playwriter': minor
---

Human-like mouse, scroll and typing is now on by default in a Chrome with a window (the user's own browser, where their accounts are signed in) and stays off in headless browsers, on every site alike; Patchright sessions keep it. `session new --human-input false|true` and `session update <id> --human-input false|true` (and `humanInput` in the MCP session tools) set it per session, from the next action. Measured on a local page: a click takes about 0.6 s longer and typing about 70 ms per character instead of 7; `fill()` is not slowed. The extension tells the relay when its browser is headless; an older extension counts as a browser with a window.
