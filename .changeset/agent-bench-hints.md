---
'better-playwriter': patch
---

Fixes from a local agent benchmark (five small apps with the spots agents lost calls on):

- Snapshots show a sortable header's direction on its button (`[sort=descending]`), a field's placeholder when it differs from its name (`[placeholder="MM/DD/YYYY"]`), a combobox that is a text field with suggestions (`[text field: type, then click an option]`), and the icon class of an unnamed button (`class "remove icon-trash"`), so two icon buttons in one row are told apart.
- A frame's note lists the frames inside it with their page.frames() index; a draggable list of up to 12 items is listed in full, in page order; options of a listbox, menu or radio group are placed by that list, not by the section around it.
- The after-actions line counts a step shown with the hidden attribute, a style or aria state change, and a change inside an open shadow root as a change (it said "nothing on the page changed" after a wizard's Continue), leaves the tool's own cursor out, and reports a bar drawn with CSS: `div.fill width 20% → 40%`.
- A role query that misses a control under an overlay's aria-hidden, and a click an overlay covers, name the overlay's close button, inside its frame too, with a ready frameLocator; removing the overlay is offered only when it has no close control.
- selectOption on a combobox that is a text field says to type and click the suggestion.
- The note of a long virtual list gives its row pitch and row count, and scrollRegion({ to }) jumps to a position: row n of 5,000 in one call.
- The skill says to set a dialog handler before a click that may open one.
- A snapshot of a small page (up to 40 controls and 15 lines of text) shows its text at once, as compact mode does; a page of text only (a result after a submit) is shown without waiting for a control. A snapshot waits out a busy mark (aria-busy, a progress bar without a value), and, right after a click, a request the page sent.
- Snapshots note bars drawn with CSS (an empty element with a percent width), leave out empty text lines, and the after-actions line counts a reordered table as a change.
- A button that opens a list, menu or dialog says so (`[opens listbox]`) while it is closed. A multi-select (`<select multiple>`) is a listbox line with a ref; sliders show their range and step (`[range=0–100 step 5]`); snapshot({ locator: 'main' }) takes a CSS selector string.
- locator.evaluate on an element that is not there (removing an overlay that shows only sometimes) stops after a few seconds like a click, instead of waiting 15 s; a read given a long timeout of its own right after an action waits for its result; a role guess whose name the page has under another role in other letter case stops at once; a busy layer drawn only with a class (busy, loading, spinner) over a large part of the window counts as busy; the select-all warning leads with fill().
- "nothing on the page changed" now also shows after the first click on a page (the tool's own cursor appearing counted as a change) and beside a running clock (digits are left out of the text check); the after-actions line names an alertdialog by its role; waitForURL waits a moment for a single-page app to draw the new view; the CSS bars note leaves out inputs; a slider line says fill('n') sets it; an overlay in a frame from another site gets its removal as the second way out.
- The after-actions line says how the agent's own dialog handler answered (`confirm "Sure?" accepted`); a timed-out waitForURL says which invalid fields and errors the page shows; an overlay's hint names its root, not an inner box.
