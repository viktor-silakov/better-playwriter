---
'better-playwriter': patch
---

**Navigation waits 60 s at most.** A navigation without its own timeout waits three quarters of the execute timeout, from 10 s to 60 s, so a page whose load never finishes does not hold a long script for minutes. When the cap stops a `goto`, the error suggests `waitUntil: 'domcontentloaded'` or a timeout of its own.
