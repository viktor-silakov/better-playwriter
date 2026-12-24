---
"better-playwriter": patch
---

Guarantee at least 60% of the execute output budget for return values and strengthen `look()` DOM change detection:

- Reserve at least 60% of `MAX_EXECUTE_OUTPUT_LENGTH` for `after` (return value, `snapshot()`, or error) when both logs/warnings and the return payload are large, preventing noisy page console logs from squeezing returned snapshots down to 40%.
- Include a digit-folded text hash, control/ARIA state hash (`disabled`, `hidden`, `readOnly`, `open`, inline `style`, `aria-*`), and open shadow-DOM counts in `missing-control.ts` `look()` (2.11 ms vs 1.63 ms per 1,000 ms poll on an 8,405-element DOM) so SPA transitions that swap same-length text or toggle control states reset the early-stop quiet timer while ticking clocks still settle.
