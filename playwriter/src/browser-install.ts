import { dataPath } from './runtime-config.js'
/**
 * Download and install Chrome for Testing into ~/.better-playwriter/browsers/.
 * Similar to agent-browser's install command: fetches the latest stable
 * Chrome for Testing build from Google's official automation channel.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { execFileSync } from 'node:child_process'

const LAST_KNOWN_GOOD_URL =
  'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json'

export function getBrowsersDir(): string {
  return dataPath('browsers')
}

function getPlatformKey(): string {
  const platform = os.platform()
  const arch = os.arch()
  if (platform === 'darwin' && arch === 'arm64') {
    return 'mac-arm64'
  }
  if (platform === 'darwin' && arch === 'x64') {
    return 'mac-x64'
  }
  if (platform === 'linux' && arch === 'x64') {
    return 'linux64'
  }
  if (platform === 'win32' && arch === 'x64') {
    return 'win64'
  }
  throw new Error(
    `Unsupported platform for Chrome for Testing download: ${platform}/${arch}. ` +
      `Install Chromium manually and use BETTER_PLAYWRITER_BROWSER_PATH to point to it.`,
  )
}

/**
 * Find the Chrome binary inside a downloaded Chrome for Testing directory.
 */
function findChromeBinaryInDir(dir: string): string | null {
  const platform = os.platform()

  if (platform === 'darwin') {
    const candidates = [
      path.join(dir, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
      path.join(dir, `chrome-${getPlatformKey()}/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`),
    ]
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate
      }
    }
  }

  if (platform === 'linux') {
    const candidates = [
      path.join(dir, 'chrome'),
      path.join(dir, 'chrome-linux64/chrome'),
    ]
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate
      }
    }
  }

  if (platform === 'win32') {
    const candidates = [
      path.join(dir, 'chrome.exe'),
      path.join(dir, 'chrome-win64/chrome.exe'),
    ]
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate
      }
    }
  }

  return null
}

/**
 * Find Chrome installed by `better-playwriter install` in ~/.better-playwriter/browsers/.
 * Returns the path to the Chrome binary, or null if not found.
 */
export function findInstalledChrome(): string | null {
  const browsersDir = getBrowsersDir()
  if (!fs.existsSync(browsersDir)) {
    return null
  }

  const entries = fs.readdirSync(browsersDir, { withFileTypes: true })
    .filter((e) => {
      return e.isDirectory() && e.name.startsWith('chrome-')
    })
    .sort((a, b) => {
      // Sort descending so newest version is first
      return b.name.localeCompare(a.name)
    })

  for (const entry of entries) {
    const dir = path.join(browsersDir, entry.name)
    const binary = findChromeBinaryInDir(dir)
    if (binary) {
      return binary
    }
  }

  return null
}

interface VersionInfo {
  version: string
  downloadUrl: string
}

const CHROME_VERSION_PATTERN = /^\d+(?:\.\d+){0,3}$/

export function validateChromeVersion(version: unknown): string {
  if (typeof version !== 'string' || !CHROME_VERSION_PATTERN.test(version)) {
    throw new Error(`Invalid Chrome for Testing version: ${String(version)}`)
  }
  return version
}

export function validateDownloadUrl(url: unknown): string {
  if (typeof url !== 'string' || !url.trim()) {
    throw new Error(`Invalid Chrome for Testing download URL: ${String(url)}`)
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`Invalid Chrome for Testing download URL: ${url}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Chrome for Testing download URL must use https: ${url}`)
  }
  return url
}

function isPathWithinDir(targetPath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir)
  const resolvedTarget = path.resolve(targetPath)
  const prefix = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`
  if (process.platform === 'win32') {
    const lowerTarget = resolvedTarget.toLowerCase()
    return lowerTarget === resolvedBase.toLowerCase() || lowerTarget.startsWith(prefix.toLowerCase())
  }
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(prefix)
}

export function validateZipEntryPaths(entries: string[], destDir: string): void {
  const resolvedDest = path.resolve(destDir)
  for (const rawEntry of entries) {
    if (rawEntry.includes('\0')) {
      throw new Error(`Unsafe zip entry path: ${rawEntry}`)
    }
    const normalized = rawEntry.replace(/\\/g, '/')
    if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
      throw new Error(`Unsafe zip entry path: ${rawEntry}`)
    }
    const withoutTrailingSlash = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
    if (
      withoutTrailingSlash.length === 0 ||
      withoutTrailingSlash.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
      throw new Error(`Unsafe zip entry path: ${rawEntry}`)
    }
    const targetPath = path.resolve(resolvedDest, normalized)
    if (!isPathWithinDir(targetPath, resolvedDest)) {
      throw new Error(`Unsafe zip entry path: ${rawEntry}`)
    }
  }
}

async function fetchDownloadUrl(): Promise<VersionInfo> {
  const response = await fetch(LAST_KNOWN_GOOD_URL, {
    signal: AbortSignal.timeout(30000),
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch Chrome version info: HTTP ${response.status}`)
  }

  const data = (await response.json()) as {
    channels: {
      Stable: {
        version: string
        downloads: {
          chrome: Array<{ platform: string; url: string }>
        }
      }
    }
  }

  const channel = data.channels?.Stable
  if (!channel) {
    throw new Error('No Stable channel found in Chrome for Testing version info')
  }

  const platformKey = getPlatformKey()
  const download = channel.downloads?.chrome?.find((d) => {
    return d.platform === platformKey
  })
  if (!download) {
    throw new Error(`No Chrome for Testing download found for platform: ${platformKey}`)
  }

  const version = validateChromeVersion(channel.version)
  const downloadUrl = validateDownloadUrl(download.url)
  return { version, downloadUrl }
}

async function downloadFile(url: string, destPath: string): Promise<void> {
  // 5-minute timeout per attempt, 3 retries for transient errors
  const maxAttempts = 3
  let lastError: Error | null = null

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await downloadFileAttempt(url, destPath)
      return
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      // Don't retry on 4xx (permanent errors)
      if (lastError.message.includes('HTTP 4')) {
        throw lastError
      }
      if (attempt < maxAttempts) {
        const delay = attempt * 2000
        console.log(`  Download attempt ${attempt} failed, retrying in ${delay / 1000}s...`)
        await new Promise((resolve) => {
          return setTimeout(resolve, delay)
        })
      }
    }
  }
  throw lastError!
}

async function downloadFileAttempt(url: string, destPath: string): Promise<void> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(300_000), // 5 minute timeout
  })
  if (!response.ok) {
    throw new Error(`Download failed: HTTP ${response.status} for ${url}`)
  }
  if (!response.body) {
    throw new Error('Download failed: no response body')
  }

  const totalBytes = Number(response.headers.get('content-length') || 0)
  let downloadedBytes = 0
  let lastPct = 0

  const progressStream = new TransformStream({
    transform(chunk, controller) {
      downloadedBytes += chunk.byteLength
      if (totalBytes > 0) {
        const pct = Math.floor((downloadedBytes / totalBytes) * 100)
        if (pct >= lastPct + 5) {
          lastPct = pct
          const mb = (downloadedBytes / 1_048_576).toFixed(0)
          const totalMb = (totalBytes / 1_048_576).toFixed(0)
          process.stderr.write(`\r  ${mb}/${totalMb} MB (${pct}%)`)
        }
      }
      controller.enqueue(chunk)
    },
  })

  const readableStream = response.body.pipeThrough(progressStream)
  const nodeReadable = Readable.fromWeb(readableStream as any)
  const writeStream = fs.createWriteStream(destPath)
  await pipeline(nodeReadable, writeStream)
  process.stderr.write('\n')
}

const WINDOWS_EXTRACT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.IO.Compression.FileSystem',
  '$destRoot = [System.IO.Path]::GetFullPath($env:PW_DEST)',
  'if (-not $destRoot.EndsWith([System.IO.Path]::DirectorySeparatorChar)) { $destRootWithSep = $destRoot + [System.IO.Path]::DirectorySeparatorChar } else { $destRootWithSep = $destRoot }',
  '$archive = [System.IO.Compression.ZipFile]::OpenRead($env:PW_ZIP)',
  'try {',
  '  foreach ($entry in $archive.Entries) {',
  '    $raw = $entry.FullName',
  '    if ($raw.Contains([char]0)) { throw "Unsafe zip entry path: $raw" }',
  "    $norm = $raw -replace '\\\\', '/'",
  "    if ($norm.StartsWith('/') -or $norm -match '^[A-Za-z]:') { throw \"Unsafe zip entry path: $raw\" }",
  "    foreach ($seg in $norm.Split('/')) { if ($seg -eq '..') { throw \"Unsafe zip entry path: $raw\" } }",
  '    $targetPath = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destRoot, $raw))',
  '    if ($targetPath -ne $destRoot -and -not $targetPath.StartsWith($destRootWithSep, [System.StringComparison]::OrdinalIgnoreCase)) {',
  '      throw "Unsafe zip entry path: $raw"',
  '    }',
  '  }',
  '  foreach ($entry in $archive.Entries) {',
  '    $raw = $entry.FullName',
  '    $targetPath = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destRoot, $raw))',
  "    if ($raw.EndsWith('/') -or $raw.EndsWith('\\')) {",
  '      if ($targetPath -ne $destRoot) { [System.IO.Directory]::CreateDirectory($targetPath) | Out-Null }',
  '      continue',
  '    }',
  '    $parentDir = [System.IO.Path]::GetDirectoryName($targetPath)',
  '    if ($parentDir) { [System.IO.Directory]::CreateDirectory($parentDir) | Out-Null }',
  '    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $targetPath, $true)',
  '  }',
  '} finally {',
  '  $archive.Dispose()',
  '}',
].join('\n')

const UNZIP_ENV_BLOCKLIST = new Set(['UNZIP', 'UNZIPOPT', 'ZIPINFO', 'ZIPINFOOPT'])
const MAX_SYMLINK_HOPS = 40
const MAX_CENTRAL_DIRECTORY_BYTES = 128 * 1024 * 1024
const ZIP_EOCD_SIGNATURE = 0x06054b50
const ZIP_CD_HEADER_SIGNATURE = 0x02014b50
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const POSIX_FILE_TYPE_MASK = 0o170000
const POSIX_SYMLINK_TYPE = 0o120000
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

export interface ZipCentralDirectoryEntry {
  name: string
  hostOs: number
  externalAttr: number
  isSymlink: boolean
}

export function buildSanitizedUnzipEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (UNZIP_ENV_BLOCKLIST.has(key.toUpperCase())) {
      continue
    }
    sanitized[key] = value
  }
  return sanitized
}

function readExactSync(fd: number, buffer: Buffer, fileOffset: number): void {
  let bytesReadTotal = 0
  while (bytesReadTotal < buffer.length) {
    const bytesRead = fs.readSync(
      fd,
      buffer,
      bytesReadTotal,
      buffer.length - bytesReadTotal,
      fileOffset + bytesReadTotal,
    )
    if (bytesRead <= 0) {
      throw new Error('Invalid zip archive: unexpected end of file')
    }
    bytesReadTotal += bytesRead
  }
}

function bigIntToSafeNumber(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Invalid zip archive: ${label} out of range`)
  }
  return Number(value)
}

function decodeZipEntryName(nameBuf: Buffer, generalPurposeBitFlag: number): string {
  if ((generalPurposeBitFlag & 0x0800) !== 0) {
    return nameBuf.toString('utf8')
  }
  try {
    return utf8FatalDecoder.decode(nameBuf)
  } catch {
    return nameBuf.toString('latin1')
  }
}

export function parseZipCentralDirectory(zipPath: string): ZipCentralDirectoryEntry[] {
  const fd = fs.openSync(zipPath, 'r')
  try {
    const { size: fileSize } = fs.fstatSync(fd)
    if (fileSize < 22) {
      throw new Error('Invalid zip archive: file too small')
    }

    const tailLen = Math.min(fileSize, 65535 + 22)
    const tailStart = fileSize - tailLen
    const tail = Buffer.alloc(tailLen)
    readExactSync(fd, tail, tailStart)

    let eocdPos = -1
    for (let pos = tailLen - 22; pos >= 0; pos--) {
      if (tail.readUInt32LE(pos) === ZIP_EOCD_SIGNATURE) {
        const commentLen = tail.readUInt16LE(pos + 20)
        if (pos + 22 + commentLen === tailLen) {
          eocdPos = pos
          break
        }
      }
    }
    if (eocdPos === -1) {
      throw new Error('Invalid zip archive: End of Central Directory not found')
    }

    const eocdFileOffset = tailStart + eocdPos
    const classicDiskNumber = tail.readUInt16LE(eocdPos + 4)
    const classicCdDiskNumber = tail.readUInt16LE(eocdPos + 6)
    const classicEntriesOnDisk = tail.readUInt16LE(eocdPos + 8)
    const classicTotalEntries = tail.readUInt16LE(eocdPos + 10)
    const classicCdSize = tail.readUInt32LE(eocdPos + 12)
    const classicCdOffset = tail.readUInt32LE(eocdPos + 16)

    let diskNumber = classicDiskNumber
    let cdDiskNumber = classicCdDiskNumber
    let entriesOnDisk = classicEntriesOnDisk
    let totalEntries = classicTotalEntries
    let cdSize = classicCdSize
    let cdOffset = classicCdOffset

    const needsZip64 =
      classicDiskNumber === 0xffff ||
      classicCdDiskNumber === 0xffff ||
      classicEntriesOnDisk === 0xffff ||
      classicTotalEntries === 0xffff ||
      classicCdSize === 0xffffffff ||
      classicCdOffset === 0xffffffff

    let locator: Buffer | null = null
    if (eocdFileOffset >= 20) {
      const candidateLocator = Buffer.alloc(20)
      readExactSync(fd, candidateLocator, eocdFileOffset - 20)
      if (candidateLocator.readUInt32LE(0) === ZIP64_EOCD_LOCATOR_SIGNATURE) {
        locator = candidateLocator
      }
    }

    if (needsZip64 || locator !== null) {
      if (eocdFileOffset < 20) {
        throw new Error('Invalid zip archive: missing ZIP64 End of Central Directory locator')
      }
      if (locator === null) {
        throw new Error('Invalid zip archive: invalid ZIP64 End of Central Directory locator')
      }
      const zip64Disk = locator.readUInt32LE(4)
      const zip64EocdOffset = bigIntToSafeNumber(locator.readBigUInt64LE(8), 'ZIP64 EOCD offset')
      const totalDisks = locator.readUInt32LE(16)
      if (zip64Disk !== 0 || totalDisks !== 1) {
        throw new Error('Invalid zip archive: multi-disk ZIP64 archives are not supported')
      }
      if (zip64EocdOffset + 56 > eocdFileOffset - 20) {
        throw new Error('Invalid zip archive: truncated ZIP64 End of Central Directory record')
      }

      const z64 = Buffer.alloc(56)
      readExactSync(fd, z64, zip64EocdOffset)
      if (z64.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE) {
        throw new Error('Invalid zip archive: invalid ZIP64 End of Central Directory signature')
      }
      const z64RecordSize = z64.readBigUInt64LE(4)
      if (z64RecordSize < 44n) {
        throw new Error('Invalid zip archive: malformed ZIP64 End of Central Directory record')
      }
      const z64RecordSizeNum = bigIntToSafeNumber(z64RecordSize, 'ZIP64 EOCD record size')
      const z64DiskNumber = z64.readUInt32LE(16)
      const z64CdDiskNumber = z64.readUInt32LE(20)
      const z64EntriesOnDisk = bigIntToSafeNumber(z64.readBigUInt64LE(24), 'ZIP64 entries on disk')
      const z64TotalEntries = bigIntToSafeNumber(z64.readBigUInt64LE(32), 'ZIP64 total entries')
      const z64CdSize = bigIntToSafeNumber(z64.readBigUInt64LE(40), 'ZIP64 central directory size')
      const z64CdOffset = bigIntToSafeNumber(z64.readBigUInt64LE(48), 'ZIP64 central directory offset')

      if (
        (classicDiskNumber !== 0xffff && classicDiskNumber !== z64DiskNumber) ||
        (classicCdDiskNumber !== 0xffff && classicCdDiskNumber !== z64CdDiskNumber) ||
        (classicEntriesOnDisk !== 0xffff && classicEntriesOnDisk !== z64EntriesOnDisk) ||
        (classicTotalEntries !== 0xffff && classicTotalEntries !== z64TotalEntries) ||
        (classicCdSize !== 0xffffffff && classicCdSize !== z64CdSize) ||
        (classicCdOffset !== 0xffffffff && classicCdOffset !== z64CdOffset)
      ) {
        throw new Error('Invalid zip archive: ZIP64 and classic End of Central Directory mismatch')
      }

      if (
        BigInt(zip64EocdOffset) + 12n + z64RecordSize !== BigInt(eocdFileOffset - 20) ||
        zip64EocdOffset + 12 + z64RecordSizeNum !== eocdFileOffset - 20
      ) {
        throw new Error(
          'Invalid zip archive: ZIP64 End of Central Directory does not abut ZIP64 locator',
        )
      }
      if (
        z64CdOffset > zip64EocdOffset ||
        z64CdSize > zip64EocdOffset ||
        z64CdOffset + z64CdSize !== zip64EocdOffset
      ) {
        throw new Error(
          'Invalid zip archive: central directory does not abut ZIP64 End of Central Directory',
        )
      }

      diskNumber = z64DiskNumber
      cdDiskNumber = z64CdDiskNumber
      entriesOnDisk = z64EntriesOnDisk
      totalEntries = z64TotalEntries
      cdSize = z64CdSize
      cdOffset = z64CdOffset
    } else if (cdOffset + cdSize !== eocdFileOffset) {
      throw new Error(
        'Invalid zip archive: central directory does not abut End of Central Directory',
      )
    }

    if (diskNumber !== 0 || cdDiskNumber !== 0 || entriesOnDisk !== totalEntries) {
      throw new Error('Invalid zip archive: multi-disk archives are not supported')
    }
    if (cdSize > MAX_CENTRAL_DIRECTORY_BYTES) {
      throw new Error(`Invalid zip archive: central directory too large (${cdSize} bytes)`)
    }
    if (cdOffset + cdSize > eocdFileOffset) {
      throw new Error('Invalid zip archive: central directory extends past End of Central Directory')
    }

    const cdBuf = Buffer.alloc(cdSize)
    readExactSync(fd, cdBuf, cdOffset)

    const entries: ZipCentralDirectoryEntry[] = []
    let cursor = 0
    for (let i = 0; i < totalEntries; i++) {
      if (cursor + 46 > cdBuf.length) {
        throw new Error('Invalid zip archive: truncated central directory header')
      }
      if (cdBuf.readUInt32LE(cursor) !== ZIP_CD_HEADER_SIGNATURE) {
        throw new Error('Invalid zip archive: invalid central directory header signature')
      }

      const versionMadeBy = cdBuf.readUInt16LE(cursor + 4)
      const hostOs = (versionMadeBy >>> 8) & 0xff
      const generalPurposeBitFlag = cdBuf.readUInt16LE(cursor + 8)
      const fileNameLength = cdBuf.readUInt16LE(cursor + 28)
      const extraFieldLength = cdBuf.readUInt16LE(cursor + 30)
      const fileCommentLength = cdBuf.readUInt16LE(cursor + 32)
      const externalAttr = cdBuf.readUInt32LE(cursor + 38)

      const headerTotalLength = 46 + fileNameLength + extraFieldLength + fileCommentLength
      if (cursor + headerTotalLength > cdBuf.length) {
        throw new Error('Invalid zip archive: central directory entry exceeds central directory size')
      }

      const nameBuf = cdBuf.subarray(cursor + 46, cursor + 46 + fileNameLength)
      const name = decodeZipEntryName(nameBuf, generalPurposeBitFlag)
      const isSymlink = ((externalAttr >>> 16) & POSIX_FILE_TYPE_MASK) === POSIX_SYMLINK_TYPE

      entries.push({
        name,
        hostOs,
        externalAttr,
        isSymlink,
      })

      cursor += headerTotalLength
    }

    if (cursor !== cdBuf.length) {
      throw new Error('Invalid zip archive: unexpected trailing data in central directory')
    }

    return entries
  } finally {
    fs.closeSync(fd)
  }
}

function escapeUnzipPattern(entryName: string): string {
  const escaped = entryName.replace(/([*?[\]\\])/g, '\\$1')
  return escaped.startsWith('-') ? `[-]${escaped.slice(1)}` : escaped
}

function isUnsafeSymlinkTargetString(target: string): boolean {
  return (
    target.length === 0 ||
    target.includes('\0') ||
    path.isAbsolute(target) ||
    target.startsWith('/') ||
    target.startsWith('\\') ||
    /^[a-zA-Z]:/.test(target)
  )
}

function validateLexicalSymlinkTarget(
  linkEntry: string,
  linkTarget: string,
  resolvedDest: string,
): void {
  if (isUnsafeSymlinkTargetString(linkTarget)) {
    throw new Error(`Unsafe symlink target in zip archive: ${linkEntry} -> ${linkTarget}`)
  }
  const linkAbsPath = path.resolve(resolvedDest, linkEntry)
  let current = path.dirname(linkAbsPath)
  if (!isPathWithinDir(current, resolvedDest)) {
    throw new Error(`Unsafe symlink target in zip archive: ${linkEntry} -> ${linkTarget}`)
  }
  for (const segment of linkTarget.split('/')) {
    if (segment === '' || segment === '.') {
      continue
    }
    if (segment === '..') {
      current = path.dirname(current)
      if (!isPathWithinDir(current, resolvedDest)) {
        throw new Error(`Unsafe symlink target in zip archive: ${linkEntry} -> ${linkTarget}`)
      }
    } else {
      current = path.join(current, segment)
      if (!isPathWithinDir(current, resolvedDest)) {
        throw new Error(`Unsafe symlink target in zip archive: ${linkEntry} -> ${linkTarget}`)
      }
    }
  }
}

function canonicalArchiveKey(p: string): string {
  return path.posix.normalize(p).replace(/\/+$/, '').normalize('NFC').toLowerCase().normalize('NFC')
}

function validateArchiveSymlinkChain(
  canonicalLink: string,
  linkTarget: string,
  symlinkTargets: Map<string, string>,
): void {
  if (isUnsafeSymlinkTargetString(linkTarget)) {
    throw new Error(`Unsafe symlink target in zip archive: ${canonicalLink} -> ${linkTarget}`)
  }
  const currentSegments = canonicalLink.split('/').slice(0, -1)
  const queue = linkTarget.split('/')
  let hops = 0

  while (queue.length > 0) {
    const segment = queue.shift()!
    if (segment === '' || segment === '.') {
      continue
    }
    if (segment === '..') {
      if (currentSegments.length === 0) {
        throw new Error(`Unsafe symlink target in zip archive: ${canonicalLink} -> ${linkTarget}`)
      }
      currentSegments.pop()
      continue
    }

    const candidateSegments = [...currentSegments, segment]
    const candidateKey = canonicalArchiveKey(candidateSegments.join('/'))
    const nestedTarget = symlinkTargets.get(candidateKey)
    if (nestedTarget !== undefined) {
      hops += 1
      if (hops > MAX_SYMLINK_HOPS) {
        throw new Error(
          `Unsafe symlink target in zip archive (too many symlink hops): ${canonicalLink} -> ${linkTarget}`,
        )
      }
      if (isUnsafeSymlinkTargetString(nestedTarget)) {
        throw new Error(`Unsafe symlink target in zip archive: ${canonicalLink} -> ${linkTarget}`)
      }
      queue.unshift(...nestedTarget.split('/'))
    } else {
      currentSegments.push(segment)
    }
  }
}

function validateUnixZipArchive(zipPath: string, destDir: string): number {
  const sanitizedEnv = buildSanitizedUnzipEnv()
  const cdEntries = parseZipCentralDirectory(zipPath)
  if (cdEntries.length === 0) {
    return 0
  }
  const cdNames = cdEntries.map((entry) => entry.name)

  // On Unix, backslash is never a path separator and enables backslash depth spoofing.
  for (const name of cdNames) {
    if (name.includes('\\')) {
      throw new Error(`Unsafe zip entry path: ${name}`)
    }
  }
  validateZipEntryPaths(cdNames, destDir)

  const listOutput = execFileSync('unzip', ['-Z1', zipPath], {
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
    env: sanitizedEnv,
  })
  const unzipEntries = listOutput
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
  if (unzipEntries.length !== cdEntries.length) {
    throw new Error(
      `Zip archive entry count mismatch between central directory (${cdEntries.length}) and unzip (${unzipEntries.length})`,
    )
  }
  for (let i = 0; i < unzipEntries.length; i++) {
    if (unzipEntries[i].includes('\\')) {
      throw new Error(`Unsafe zip entry path: ${unzipEntries[i]}`)
    }
    if (unzipEntries[i] !== cdEntries[i].name) {
      throw new Error(
        `Zip archive entry mismatch between central directory and unzip: ${cdEntries[i].name} vs ${unzipEntries[i]}`,
      )
    }
  }
  validateZipEntryPaths(unzipEntries, destDir)

  const canonicalLowerCounts = new Map<string, number>()
  for (const entry of cdEntries) {
    const canonicalKey = canonicalArchiveKey(entry.name)
    canonicalLowerCounts.set(canonicalKey, (canonicalLowerCounts.get(canonicalKey) ?? 0) + 1)
  }

  // Detect symlink entries directly from the ZIP Central Directory before extraction:
  // validate their targets up front and reject any entry that traverses through a symlink.
  const resolvedDest = path.resolve(destDir)
  const symlinkPrefixes: string[] = []
  const symlinkTargets = new Map<string, string>()
  const symlinkEntries: Array<{ canonicalLink: string; linkTarget: string }> = []
  for (const entry of cdEntries) {
    if (!entry.isSymlink) {
      continue
    }
    if (entry.name.endsWith('/')) {
      throw new Error(`Unsafe symlink entry in zip archive: ${entry.name}`)
    }
    const canonicalLink = path.posix.normalize(entry.name).replace(/\/+$/, '')
    const canonicalLinkKey = canonicalArchiveKey(entry.name)
    if ((canonicalLowerCounts.get(canonicalLinkKey) ?? 0) !== 1) {
      throw new Error(`Unsafe symlink entry in zip archive: ${entry.name}`)
    }
    const linkTarget = execFileSync('unzip', ['-p', zipPath, escapeUnzipPattern(entry.name)], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      env: sanitizedEnv,
    })
    validateLexicalSymlinkTarget(canonicalLink, linkTarget, resolvedDest)
    symlinkTargets.set(canonicalLinkKey, linkTarget)
    symlinkEntries.push({ canonicalLink, linkTarget })
    if (canonicalLinkKey) {
      symlinkPrefixes.push(`${canonicalLinkKey}/`)
    }
  }

  for (const { canonicalLink, linkTarget } of symlinkEntries) {
    validateArchiveSymlinkChain(canonicalLink, linkTarget, symlinkTargets)
  }

  if (symlinkPrefixes.length > 0) {
    for (const entry of cdEntries) {
      const canonicalEntry = canonicalArchiveKey(entry.name)
      if (symlinkPrefixes.some((prefix) => canonicalEntry.startsWith(prefix))) {
        throw new Error(`Unsafe zip entry traverses through symlink: ${entry.name}`)
      }
    }
  }

  return cdEntries.length
}

export function resolveSymlinkTargetWithinDir(
  linkEntryPath: string,
  linkTarget: string,
  realDestDir: string,
): string {
  if (isUnsafeSymlinkTargetString(linkTarget)) {
    throw new Error(`Unsafe symlink target in zip archive: ${linkEntryPath} -> ${linkTarget}`)
  }

  let current = path.dirname(linkEntryPath)
  if (!isPathWithinDir(current, realDestDir)) {
    throw new Error(`Unsafe symlink target in zip archive: ${linkEntryPath} -> ${linkTarget}`)
  }

  const queue: string[] = linkTarget.split('/')
  let hops = 0

  while (queue.length > 0) {
    const segment = queue.shift()!
    if (segment === '' || segment === '.') {
      continue
    }
    if (segment === '..') {
      const parent = path.dirname(current)
      if (!isPathWithinDir(parent, realDestDir)) {
        throw new Error(`Unsafe symlink target in zip archive: ${linkEntryPath} -> ${linkTarget}`)
      }
      current = parent
      continue
    }

    const candidate = path.join(current, segment)
    if (!isPathWithinDir(candidate, realDestDir)) {
      throw new Error(`Unsafe symlink target in zip archive: ${linkEntryPath} -> ${linkTarget}`)
    }

    let stat: fs.Stats
    try {
      stat = fs.lstatSync(candidate)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        current = candidate
        continue
      }
      throw error
    }

    if (stat.isSymbolicLink()) {
      hops += 1
      if (hops > MAX_SYMLINK_HOPS) {
        throw new Error(
          `Unsafe symlink target in zip archive (too many symlink hops): ${linkEntryPath} -> ${linkTarget}`,
        )
      }
      const nextTarget = fs.readlinkSync(candidate)
      if (isUnsafeSymlinkTargetString(nextTarget)) {
        throw new Error(`Unsafe symlink target in zip archive: ${linkEntryPath} -> ${linkTarget}`)
      }
      current = path.dirname(candidate)
      if (!isPathWithinDir(current, realDestDir)) {
        throw new Error(`Unsafe symlink target in zip archive: ${linkEntryPath} -> ${linkTarget}`)
      }
      queue.unshift(...nextTarget.split('/'))
    } else {
      current = candidate
    }
  }

  if (!isPathWithinDir(current, realDestDir)) {
    throw new Error(`Unsafe symlink target in zip archive: ${linkEntryPath} -> ${linkTarget}`)
  }
  return current
}

function validateExtractedSymlinks(destDir: string): void {
  const realDestDir = fs.realpathSync(destDir)
  const stack: string[] = [realDestDir]

  while (stack.length > 0) {
    const currentDir = stack.pop()!
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const entryPath = path.join(currentDir, entry.name)
      if (entry.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(entryPath)
        validateLexicalSymlinkTarget(path.relative(realDestDir, entryPath), linkTarget, realDestDir)
        resolveSymlinkTargetWithinDir(entryPath, linkTarget, realDestDir)
      } else if (entry.isDirectory()) {
        stack.push(entryPath)
      }
    }
  }
}

export function extractZip(zipPath: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true })
  const platform = os.platform()

  if (platform === 'win32') {
    execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_EXTRACT_SCRIPT],
      {
        stdio: 'pipe',
        env: {
          ...process.env,
          PW_ZIP: zipPath,
          PW_DEST: destDir,
        },
      },
    )
  } else {
    const entryCount = validateUnixZipArchive(zipPath, destDir)
    if (entryCount === 0) {
      return
    }
    execFileSync('unzip', ['-o', '-q', zipPath, '-d', destDir], {
      stdio: 'pipe',
      env: buildSanitizedUnzipEnv(),
    })
    validateExtractedSymlinks(destDir)
  }
}

export async function installChrome(): Promise<{ version: string; binaryPath: string }> {
  console.log('Fetching latest Chrome for Testing version...')
  const { version, downloadUrl } = await fetchDownloadUrl()

  const browsersDir = getBrowsersDir()
  const destDir = path.join(browsersDir, `chrome-${version}`)

  // Check if already installed
  const existingBinary = findChromeBinaryInDir(destDir)
  if (existingBinary) {
    console.log(`Chrome ${version} is already installed.`)
    console.log(`  Location: ${existingBinary}`)
    return { version, binaryPath: existingBinary }
  }

  console.log(`Downloading Chrome ${version} for ${getPlatformKey()}...`)
  console.log(`  ${downloadUrl}`)

  fs.mkdirSync(browsersDir, { recursive: true })
  // Private random folder: a fixed /tmp path lets other users on the machine swap the zip
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'playwriter-chrome-'))
  const tmpZip = path.join(tmpDir, `chrome-${version}.zip`)
  // Extract into a staging directory inside browsersDir so renameSync to destDir is atomic.
  const stagingDir = fs.mkdtempSync(path.join(browsersDir, '.staging-'))
  try {
    await downloadFile(downloadUrl, tmpZip)
    console.log('Extracting...')
    extractZip(tmpZip, stagingDir)

    const stagedBinary = findChromeBinaryInDir(stagingDir)
    if (!stagedBinary) {
      throw new Error('Chrome was downloaded but the binary could not be found in the extracted archive.')
    }

    // Ensure binary is executable on Unix before moving into place
    if (os.platform() !== 'win32') {
      fs.chmodSync(stagedBinary, 0o755)
    }

    try {
      // Clear any incomplete leftover directory from an older non-atomic install
      if (fs.existsSync(destDir) && !findChromeBinaryInDir(destDir)) {
        fs.rmSync(destDir, { recursive: true, force: true })
      }
      fs.renameSync(stagingDir, destDir)
    } catch (renameError) {
      const concurrentBinary = findChromeBinaryInDir(destDir)
      if (concurrentBinary) {
        console.log(`Chrome ${version} is already installed.`)
        console.log(`  Location: ${concurrentBinary}`)
        return { version, binaryPath: concurrentBinary }
      }
      throw renameError
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true })
    }
  }

  const binaryPath = findChromeBinaryInDir(destDir)
  if (!binaryPath) {
    throw new Error('Chrome was installed but the binary could not be found in the destination directory.')
  }

  console.log(`Chrome ${version} installed successfully.`)
  console.log(`  Location: ${binaryPath}`)
  return { version, binaryPath }
}
