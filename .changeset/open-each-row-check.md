---
'better-playwriter': patch
---

`openEachRow` marks a read that may be wrong with `check`: the pane did not change after the click, it had no separate body, or the text repeats an earlier row. The skill asks to look again only at those rows instead of trusting every short text.
