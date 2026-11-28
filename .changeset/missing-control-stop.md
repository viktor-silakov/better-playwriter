---
'better-playwriter': patch
---

**A wait for a missing control stops early.** `waitFor()`, `click()` and `fill()` on a button, link, field or other control found by role and name stops after about 5 s when the page holds still, or when a control of that role has a name a letter or two away. The error lists the names the page has, so a guessed name costs seconds, not the whole timeout. The stopped call is aborted and never acts later. Actions and reads such as `click()`, `fill()` and `getAttribute()` on any locator that matches nothing on a page that holds still stop the same way. Waits for rows and other content, and waits while the page keeps changing, run as before.
