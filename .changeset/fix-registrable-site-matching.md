---
"better-playwriter": patch
---

Fix same-site hostname comparison for country-code second-level domains, IP literals, and FQDNs:

- Distinguish separate sites under two-letter country-code second-level suffixes (such as `*.co.uk`, `*.com.au`, `*.co.jp`, `*.com.br`, `*.govt.nz`), IPv4/IPv6 literals, single-label hosts, and trailing-dot FQDNs across `network-requests.ts`, `wait-for-page-load.ts`, and `challenge-detection.ts` (cutting post-load cross-site `.co.uk` pixel waits from 5,000+ ms to 162 ms and fixing cross-site challenge iframe detection).
