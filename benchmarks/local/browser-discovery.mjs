import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function getCacheDir(env, platform) {
  if (env.PLAYWRIGHT_BROWSERS_PATH) {
    return env.PLAYWRIGHT_BROWSERS_PATH
  }
  const home = os.homedir()
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Caches', 'ms-playwright')
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    return path.join(localAppData, 'ms-playwright')
  }
  return path.join(home, '.cache', 'ms-playwright')
}

function getCandidateRelativePaths(platform) {
  if (platform === 'darwin') {
    return [
      path.join('chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      path.join('chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      path.join('chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      path.join('chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    ]
  }
  if (platform === 'win32') {
    return [path.join('chrome-win64', 'chrome.exe'), path.join('chrome-win', 'chrome.exe')]
  }
  return [path.join('chrome-linux64', 'chrome'), path.join('chrome-linux', 'chrome')]
}

function parseRevision(entryName) {
  const match = /^chromium-(\d+)$/.exec(entryName)
  return match ? Number(match[1]) : -1
}

export function resolveBenchmarkBrowser(chromium, env = process.env, platform = process.platform) {
  if (env.PLAYWRITER_TEST_BROWSER && fs.existsSync(env.PLAYWRITER_TEST_BROWSER)) {
    return env.PLAYWRITER_TEST_BROWSER
  }
  if (chromium && typeof chromium.executablePath === 'function') {
    try {
      const playwrightPath = chromium.executablePath()
      if (playwrightPath && fs.existsSync(playwrightPath)) {
        return playwrightPath
      }
    } catch {
      // Ignore missing Playwright browser metadata and fall through to cache scan.
    }
  }
  const cacheDir = getCacheDir(env, platform)
  if (!fs.existsSync(cacheDir)) {
    return undefined
  }
  let entries
  try {
    entries = fs.readdirSync(cacheDir, { withFileTypes: true })
  } catch {
    return undefined
  }
  const candidateDirs = entries
    .filter((entry) => entry.isDirectory() && parseRevision(entry.name) >= 0)
    .sort((a, b) => parseRevision(b.name) - parseRevision(a.name))
    .map((entry) => entry.name)
  const relativePaths = getCandidateRelativePaths(platform)
  for (const dirName of candidateDirs) {
    for (const relPath of relativePaths) {
      const candidate = path.join(cacheDir, dirName, relPath)
      if (fs.existsSync(candidate)) {
        return candidate
      }
    }
  }
  return undefined
}
