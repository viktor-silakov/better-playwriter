---
'better-playwriter': patch
---

`openEachRow` needs neither `list` nor `key`: with `page` it takes the tallest named list that scrolls inside the page, and it finds the attribute that tells the rows apart. The note on a scrolling list says that tracking rows by an attribute leaves out rows without it, often dividers or headers.
