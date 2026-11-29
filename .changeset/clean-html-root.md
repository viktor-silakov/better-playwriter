---
'better-playwriter': patch
---

`getCleanHTML({ locator })` keeps the element's own attributes, such as a row's id, not only its children. The recipe for opening each row of a list starts at the top, scrolls by less than the visible height so no row is skipped, opens a row redrawn away in the next round, and counts a selected row as changed only after 4 s, so a pane still showing the previous item is not read as the new one.
