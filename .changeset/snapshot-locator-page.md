---
'better-playwriter': patch
---

`snapshot({ page: <Locator> })` takes the locator as the scope instead of failing with "page.mainFrame is not a function". The recipe for opening each row and reading its pane counts a selected row as changed, so two messages with the same text no longer wait out the whole timeout.
