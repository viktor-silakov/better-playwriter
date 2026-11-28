---
'better-playwriter': patch
---

**Snapshot search tests the name too.** An anchored pattern such as `search: /^To$/` now finds `textbox "To"`; before, it tested only the whole line, which starts with the role, and silently found nothing.
