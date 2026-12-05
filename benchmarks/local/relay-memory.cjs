// Preloaded only in the benchmark-owned relay. Node reports maxRSS in KiB on each platform.
process.on('message', (message) => {
  if (message === 'sample-relay-memory') {
    process.send({ peakRssBytes: process.resourceUsage().maxRSS * 1024, rssBytes: process.memoryUsage.rss() })
  }
})
