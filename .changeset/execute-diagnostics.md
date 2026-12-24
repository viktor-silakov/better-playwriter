---
"better-playwriter": minor
---

Add structured execute timeout attribution, extension command error grouping, and execution outcome reporting (`not_sent` / `unknown`) to local diagnostics, CLI, and MCP:

- Attribute execute timeouts by requested budget bucket and confirmed terminal stage (`connection`, `action`, `script_watchdog`, or `queue` cancellation) and include fixed action names without page content or selectors.
- Group extension command failures by allowed command name, protocol code, and outcome in `better-playwriter diagnostics`.
- Surface `executionOutcome` (`not_sent` / `unknown`) in CLI, MCP, and `execute status` responses so callers know whether an interrupted run ever started.
