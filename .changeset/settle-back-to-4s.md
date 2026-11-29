---
'better-playwriter': patch
---

A snapshot right after a navigation waits for the page to hold still for up to 4 s again, not 8 s: on a page that keeps changing and fetching, such as a live feed, every such snapshot waited the full 8 s, and the longer wait made no agent measurably faster.
