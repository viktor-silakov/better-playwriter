---
"better-playwriter": patch
---

Keep Chrome tab groups scoped per browser window and filter target window lookups to normal browser windows:

- Filter extension window selection and active-tab lookups to `normal` browser windows (`windowTypes: ['normal']` / `windowType: 'normal'`) so focused DevTools, popup, or app windows never intercept `Target.createTarget` or menu actions, while preferring a session's existing normal window when creating new session tabs.
- Scope `computeTabGroupSyncPlan` and `syncTabGroup` by `(windowId, title)` and pass `createProperties: { windowId }` when creating tab groups so tabs in separate Chrome windows stay in their own windows instead of being pulled across windows.
