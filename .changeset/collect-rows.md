---
'better-playwriter': minor
---

New `collectRows({ page, count })` helper: collects the rows of a list that scrolls inside the page, scrolling the way new rows load (up in a history), and returns `[{ id, text }]` in screen order. The note on a scrolling list gives the ready call, and the snapshots reference describes it instead of a recipe to copy.
