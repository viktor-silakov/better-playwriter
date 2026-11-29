---
'better-playwriter': patch
---

`openEachRow` marks each row `fresh` when the pane changed and held still after the click. A snapshot right after a navigation waits until the page's content holds still for up to 8 s instead of 4, so no fixed wait is needed after `goto`.
