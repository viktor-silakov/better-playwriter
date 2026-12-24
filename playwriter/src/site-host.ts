/**
 * Standard functional second-level registry labels under two-letter ISO country-code TLDs
 * (e.g. co.uk, com.au, co.jp, com.br, govt.nz). Contains only generic DNS registry categories,
 * never vendor or service domains.
 */
export const CC_SLD_RE =
  /^(?:ac|asn|biz|co|com|ed|edu|firm|gen|go|gob|gouv|gov|govt|gr|id|idv|ind|info|k12|lg|ltd|me|med|mi|mil|muni|ne|net|nic|nom|or|org|pe|per|plc|pro|re|res|sch|school|sld|tur|web)$/

/**
 * Registrable site key of a hostname for same-site vs cross-site comparisons.
 * Preserves IPv4/IPv6 literals and single-label hosts as-is, strips trailing FQDN dots,
 * and keeps three labels for country-code second-level delegations (e.g. "mail.shop.co.uk" -> "shop.co.uk").
 */
export function siteOfHost(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!clean || clean.includes(':')) return clean
  const parts = clean.split('.')
  if (parts.length < 2) return clean
  const tld = parts[parts.length - 1]!
  if (/^\d+$/.test(tld)) return clean
  const sld = parts[parts.length - 2]!
  const isCcSld = /^[a-z]{2}$/.test(tld) && parts.length >= 3 && CC_SLD_RE.test(sld)
  return parts.slice(isCcSld ? -3 : -2).join('.')
}
