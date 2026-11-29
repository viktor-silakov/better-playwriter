---
'better-playwriter': patch
---

`collectRows` and `openEachRow` track whole rows: a list passed without `key` takes the row attribute the scrolling-list note finds for that list, the fallback prefers the row's own attributes, and an element nested in another row is not a row. A list whose rows hold items of their own (reactions, attachments) no longer makes the note pick an id of those parts. The short form of the note keeps the row attribute.
