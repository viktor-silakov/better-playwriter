---
'better-playwriter': patch
---

1. **A promise rejected with text keeps its first letter in page errors.** Chrome sends such a rejection without an exception object, and Playwright cut the letter after the first colon; the whole text now comes from the stack.
2. **The scrolling-list note finds rows behind empty spacers.** A list that keeps only some rows in the page pads them with empty elements; the note counted those as rows and missed the real ones.
3. **The note prefers a data attribute named like an id over a plain `id`** when both cover nearly all rows: a plain id is often made up again on each render.
