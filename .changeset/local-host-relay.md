---
'better-playwriter': patch
---

`--host 127.0.0.1` (or `localhost`, `::1`, or that address with the relay port) now counts as the relay on this machine: `session new --browser <profile name>` finds Chrome profiles by name and a stopped relay is started, as without `--host`. A loopback address with another port still counts as a remote relay.
