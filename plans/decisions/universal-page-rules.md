# The tool works the same on every site (human asked)

- User, 2026-12-01: "Почему мы вообще подстраиваемся под поведение конкретных сайтов? Такого быть не должно … мы сделаем универсальное приложение для любого сайта."
- Product code, its tests and the skill never single out a site, service, vendor or library. A page is judged only by its own properties: roles and ARIA attributes, labels, computed style, layout, and what the page and its requests do.
- Not allowed in product code: names or domains of sites, services or vendors (lists of ad, analytics or captcha hosts); class names, ids or internals of particular libraries and frameworks; guesses from words in class names or ids (`loading`, `error`, `active`); recognition by interface words of one language (`close`, `Loading…`).
- A finding on one site is first reduced to a page property. If it cannot be, it stays out of the product; advice for one app goes into a separate skill outside this repository.
- (agent) Replaced on 2026-12-01:
  - ad-network hosts that hid frames from the frame note: frames are now judged by size only;
  - analytics host lists for network quiet and page load: another site's pixels, beacons and fonts are ignored by request type;
  - analytics hosts dropped from recordings: another site's replies that carry nothing (204, empty) are dropped;
  - busy and load-more detection from class words and "Loading…" text: only `aria-busy` and a progress bar without a value;
  - field errors from `error` / `invalid-feedback` classes: text tied by `aria-errormessage` / `aria-describedby`, else the browser's validation message;
  - icon-library prefixes and English action words for icon buttons: the first class of the control and of its icon, as written;
  - state classes of role-less clickables: the drawn state (`not-allowed` cursor, dimmed, struck through);
  - the close control of an overlay found by English words: a control without letters or digits, else the one at the top right corner;
  - the `.modal` class among dialog selectors.
- (agent) Still in the code, from the original project, waiting for the user's decision: vendor checks in `challenge-detection.ts` (bot-challenge pages) and the site list in `human-input.ts` (sites where input is humanized without Patchright).
