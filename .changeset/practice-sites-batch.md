---
'better-playwriter': patch
---

Fixes from end-to-end runs of agents on public UI practice sites through the extension:

- A drag that fails half way (its target covered, a timeout) no longer leaves the mouse button down: the tab used to take no keys afterwards and later clicks returned without reaching the page. A call whose clicks or keys reach none of the page now says so and lets go of the mouse.
- A snapshot of an iframe that is out of view no longer hangs until the execute timeout; a frame snapshot shows the frame's address.
- An interactive snapshot says how many lines of page text it leaves out and how to read them; prices split by the page ("$" and "29.99") are one line that a search finds; a select with a page of options shows its first few and a count; the page footer is cut first.
- Unnamed controls say where they are in words that cannot pass for a name (`(in row "…")`, `(no name, href "…")`, `name="…"`, `data-testid="…"`); fields marked read-only or `aria-invalid` and multi-select lists say so.
- A guessed role that the page has under another role, a clickable element without a role, or a field getByLabel misses is named in the error; a strict-mode error says how to pick the visible match; a waitForURL timeout says where the page is.
- fill() on a read-only or disabled field and a click on a target a modal covers stop after a few seconds with the reason; a fill the page undoes is reported; a wait no longer stops early while a reply the page asked for is still loading.
- The after-actions line reports new field errors and invalid fields, and says when a click changed nothing on the page.
- A blocked navigation (Chrome's "Always use secure connections" page, an extension) gets a hint that retrying will not help; several goto calls in one execute no longer warn that the first one ended on the last site; goBack() and goForward() return once a page restored from the back-forward cache is back.
- iframe notes leave out ad frames and name srcdoc and nested frames; draggable elements without a role are counted with a locator; the note on errors a page throws while it loads appears once per session; the first failed multi-step script says to log results as it goes; a snapshot of an app that draws itself after DOMContentLoaded waits for its first control.
- selectOption with an option the select lacks stops after a few seconds and lists the options it has; a field name a wrong role misses is listed from its label, never its value; a name that exists under another role or a role the page lacks entirely stops the wait early.
- Typing that leaves a field unchanged, a fill a widget undoes, a drag that leaves the page without input and a click that changes nothing are reported; class-only changes count as a change; settling waits while the page shows a busy mark; a slider shows its value; sleep() is available in scripts.
- A control inside a closed shadow root, which Playwright's locators cannot reach, is marked `[use ref]` in snapshots.
- dragTo between list items that are not on one screen works: it scrolls both into view, and when they are too far apart for one screen it drops an HTML5 draggable with the page's drag events and says so.
- A name shown in capitals by CSS text-transform: an early stop says to match it without case; the names it lists are the real ones. Typing into a code input that moves focus to the next box is no longer reported as ignored.
- A snapshot that finds no change in the accessibility tree names inline styles that changed since the last one (a bar or slider drawn with CSS, open shadow roots included).
- A role guess that finds nothing at all (a link taken for a button) lists the named controls of that frame or page.
- keyboard.type into code boxes that take one character each says when keys were lost and suggests typing one key at a time; the check leaves no mark on the page. A name in other letter case than CSS shows stops at once with the case-free pattern, without a hint about another role.
- The note for an iframe a page snapshot leaves out lists the frame's controls when it has eight or fewer (role and name), so its role need not be guessed.
- A control hidden by an open modal dialog: the early stop names the dialog and says to close it. Text typed next to a field's old text instead of over it, and keys a field drops, are reported.
- dragTo with an overlay over either end stops at once and says how to remove it, instead of waiting out its timeout. An overlay added straight to the page body is no longer taken for a part of the target's own control.
- Snapshots show a name that CSS draws in capitals (text-transform) as it is in the page ("Boost", not "BOOST"), the name getByRole matches.
- Enter that sends a form is reported with its script line and field ("Enter (line 7) in field "First Name" submitted its form"), so a result dialog that covers the next click has a known cause; the check leaves no global on the page.
- keyboard.type after Control+a that lands next to the old text is reported, with the macOS reason: there Control+a moves to the line start, select all is ControlOrMeta+a.
- The tool's own page scripts in Playwright sessions run in an isolated world, as in Patchright ones: pages no longer see its globals (__readability, __a11y, the input and move counters) in window.
- dragTo with a source or target the page does not have stops after a few seconds like a click, instead of waiting out its timeout.
- An error from page.frames()[n] right after goto says the frame may not be attached yet and points to frameLocator.
- A step covered by a dialog after an Enter in the same script sent a form names that Enter's line as the likely cause.
- A strict-mode error where one match is an option of a native select says so (Playwright counts it as visible while the select is closed) and how to reach each list.
- The relay no longer tells a client about the same frame or worker session twice (the extension's event and the setAutoAttach replay could both reach it under load); Playwright then answered calls on the wrong session object and threw "Assertion error".
- Text typed next to the old text is reported only after a select-all, so an append on purpose is quiet; it is also found in a rich text editor inside a frame.
- Two or more dialog handlers on a page (one left from an earlier call) are reported when a dialog opens; the frame hint also covers page.frame() that returned null.
- dragTo scrolls an end that sits under a fixed or sticky header or footer into the free part of the window, instead of stopping with "covered by header".
- A control that is on screen but under aria-hidden="true" set by a full-page overlay (an ad or popup between pages) is named with the overlay and how to get past it, instead of a hint about the field above.
