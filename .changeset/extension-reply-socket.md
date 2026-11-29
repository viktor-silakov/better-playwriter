---
'better-playwriter': patch
---

The extension sends a command's reply only on the connection the command came from. After a reconnect, a late reply could reach the new connection and answer another command with the same id.
