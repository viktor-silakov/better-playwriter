import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildSanitizedUnzipEnv,
  extractZip,
  parseZipCentralDirectory,
  resolveSymlinkTargetWithinDir,
} from './browser-install.js'

const tempDirs: string[] = []
const envBackup: Record<string, string | undefined> = {}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function setTempEnv(key: string, value: string): void {
  if (!(key in envBackup)) {
    envBackup[key] = process.env[key]
  }
  process.env[key] = value
}

interface RawZipEntry {
  name: string
  content: Buffer
  kind?: 'file' | 'symlink' | 'dir'
  hostOs?: number
  flags?: number
}

function buildRawZipBuffer(
  entries: RawZipEntry[],
  options?: { zip64?: boolean; comment?: string },
): Buffer {
  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    crcTable[i] = c >>> 0
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    }
    return (c ^ 0xffffffff) >>> 0
  }

  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const crc = crc32(entry.content)
    const unixMode =
      entry.kind === 'symlink'
        ? 0o120777
        : entry.kind === 'dir'
          ? 0o040755
          : 0o100644
    const externalAttr = (unixMode << 16) >>> 0
    const hostOs = entry.hostOs ?? 3 // Unix default
    const flags = entry.flags ?? 0

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(flags, 6)
    localHeader.writeUInt16LE(0, 8) // stored
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(entry.content.length, 18)
    localHeader.writeUInt32LE(entry.content.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, entry.content)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(((hostOs & 0xff) << 8) | 20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(flags, 8)
    centralHeader.writeUInt16LE(0, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(entry.content.length, 20)
    centralHeader.writeUInt32LE(entry.content.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(externalAttr, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + entry.content.length
  }

  const centralDirSize = centralParts.reduce((acc, part) => acc + part.length, 0)
  const commentBuf = Buffer.from(options?.comment ?? '', 'utf8')
  const tailParts: Buffer[] = []

  if (options?.zip64) {
    const zip64EocdOffset = offset + centralDirSize
    const zip64Eocd = Buffer.alloc(56)
    zip64Eocd.writeUInt32LE(0x06064b50, 0)
    zip64Eocd.writeBigUInt64LE(44n, 4)
    zip64Eocd.writeUInt16LE((3 << 8) | 45, 12)
    zip64Eocd.writeUInt16LE(45, 14)
    zip64Eocd.writeUInt32LE(0, 16)
    zip64Eocd.writeUInt32LE(0, 20)
    zip64Eocd.writeBigUInt64LE(BigInt(entries.length), 24)
    zip64Eocd.writeBigUInt64LE(BigInt(entries.length), 32)
    zip64Eocd.writeBigUInt64LE(BigInt(centralDirSize), 40)
    zip64Eocd.writeBigUInt64LE(BigInt(offset), 48)

    const zip64Locator = Buffer.alloc(20)
    zip64Locator.writeUInt32LE(0x07064b50, 0)
    zip64Locator.writeUInt32LE(0, 4)
    zip64Locator.writeBigUInt64LE(BigInt(zip64EocdOffset), 8)
    zip64Locator.writeUInt32LE(1, 16)

    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0xffff, 4)
    eocd.writeUInt16LE(0xffff, 6)
    eocd.writeUInt16LE(0xffff, 8)
    eocd.writeUInt16LE(0xffff, 10)
    eocd.writeUInt32LE(0xffffffff, 12)
    eocd.writeUInt32LE(0xffffffff, 16)
    eocd.writeUInt16LE(commentBuf.length, 20)

    tailParts.push(zip64Eocd, zip64Locator, eocd, commentBuf)
  } else {
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(entries.length, 8)
    eocd.writeUInt16LE(entries.length, 10)
    eocd.writeUInt32LE(centralDirSize, 12)
    eocd.writeUInt32LE(offset, 16)
    eocd.writeUInt16LE(commentBuf.length, 20)
    tailParts.push(eocd, commentBuf)
  }

  return Buffer.concat([...localParts, ...centralParts, ...tailParts])
}

afterEach(() => {
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
    delete envBackup[key]
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('R3-S5-P1-1: segment-by-segment symlink containment resolver', () => {
  it.skipIf(process.platform === 'win32')(
    'rejects dangling chained symlink (a/b/c -> ../.. and a/b/d -> c/../outside-nonexistent) in extractZip',
    () => {
      const work = makeTempDir('bp-r3-dangling-chain-')
      const destDir = path.join(work, 'dest')
      const zipPath = path.join(work, 'dangling-chain.zip')

      fs.writeFileSync(
        zipPath,
        buildRawZipBuffer([
          { name: 'a/b/c', content: Buffer.from('../..'), kind: 'symlink' },
          { name: 'a/b/d', content: Buffer.from('c/../outside-nonexistent'), kind: 'symlink' },
        ]),
      )

      expect(() => extractZip(zipPath, destDir)).toThrow(/Unsafe symlink target/)
      expect(fs.readdirSync(destDir)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'resolveSymlinkTargetWithinDir rejects dangling chained escapes, boomerangs, loops, and unsafe targets on disk',
    () => {
      const work = makeTempDir('bp-r3-resolver-')
      const destDir = path.join(work, 'dest')
      fs.mkdirSync(path.join(destDir, 'a/b'), { recursive: true })
      const realDest = fs.realpathSync(destDir)

      // 1. Dangling chained escape on disk: a/b/c -> ../.. and a/b/d -> c/../outside-nonexistent
      const linkC = path.join(realDest, 'a/b/c')
      const linkD = path.join(realDest, 'a/b/d')
      fs.symlinkSync('../..', linkC)
      fs.symlinkSync('c/../outside-nonexistent', linkD)

      expect(resolveSymlinkTargetWithinDir(linkC, '../..', realDest)).toBe(realDest)
      expect(() =>
        resolveSymlinkTargetWithinDir(linkD, 'c/../outside-nonexistent', realDest),
      ).toThrow(/Unsafe symlink target/)

      // 2. Boomerang escape that leaves realDest via .. and re-enters by directory name
      const linkBoomerang = path.join(realDest, 'boomerang')
      fs.symlinkSync('../dest/a', linkBoomerang)
      expect(() => resolveSymlinkTargetWithinDir(linkBoomerang, '../dest/a', realDest)).toThrow(
        /Unsafe symlink target/,
      )

      // 3. Symlink loop exceeds MAX_SYMLINK_HOPS (40)
      const loop1 = path.join(realDest, 'loop1')
      const loop2 = path.join(realDest, 'loop2')
      fs.symlinkSync('loop2', loop1)
      fs.symlinkSync('loop1', loop2)
      expect(() => resolveSymlinkTargetWithinDir(loop1, 'loop2', realDest)).toThrow(
        /too many symlink hops/,
      )

      // 4. Empty, absolute, backslash-rooted, and Windows drive targets
      for (const badTarget of ['', '/etc/passwd', '\\Windows\\System32', 'C:evil', 'a\0b']) {
        expect(() => resolveSymlinkTargetWithinDir(linkBoomerang, badTarget, realDest)).toThrow(
          /Unsafe symlink target/,
        )
      }

      // 5. Valid chained relative symlink inside realDest resolves cleanly
      fs.mkdirSync(path.join(realDest, 'versions/1'), { recursive: true })
      fs.writeFileSync(path.join(realDest, 'versions/1/bin'), 'ok')
      const currentLink = path.join(realDest, 'versions/current')
      fs.symlinkSync('1', currentLink)
      const binLink = path.join(realDest, 'bin')
      fs.symlinkSync('versions/current/bin', binLink)
      expect(resolveSymlinkTargetWithinDir(binLink, 'versions/current/bin', realDest)).toBe(
        path.join(realDest, 'versions/1/bin'),
      )
    },
  )
})

describe('R3-S5-P1-2: Central Directory parsing, sanitized unzip env, and backslash rejection', () => {
  it('buildSanitizedUnzipEnv strips UNZIP/UNZIPOPT/ZIPINFO/ZIPINFOOPT case-insensitively', () => {
    const sanitized = buildSanitizedUnzipEnv({
      PATH: '/usr/bin',
      UNZIP: '-C',
      unzipopt: '-o',
      ZIPINFO: '-l',
      ZipInfoOpt: '-1',
      KEEP_ME: 'yes',
    })
    expect(sanitized.PATH).toBe('/usr/bin')
    expect(sanitized.KEEP_ME).toBe('yes')
    expect(sanitized.UNZIP).toBeUndefined()
    expect(sanitized.unzipopt).toBeUndefined()
    expect(sanitized.ZIPINFO).toBeUndefined()
    expect(sanitized.ZipInfoOpt).toBeUndefined()
  })

  it('parseZipCentralDirectory parses VMS, OSX, and ZIP64 archives and detects S_IFLNK regardless of hostOs', () => {
    const work = makeTempDir('bp-r3-cd-parse-')

    const vmsZip = path.join(work, 'vms-osx.zip')
    fs.writeFileSync(
      vmsZip,
      buildRawZipBuffer(
        [
          { name: 'vms-link', content: Buffer.from('../../outside'), kind: 'symlink', hostOs: 2 },
          { name: 'osx-link', content: Buffer.from('target'), kind: 'symlink', hostOs: 19 },
          { name: 'regular.txt', content: Buffer.from('hello'), kind: 'file', hostOs: 3 },
        ],
        { comment: 'archive comment' },
      ),
    )
    const entries = parseZipCentralDirectory(vmsZip)
    expect(entries.map((e) => ({ name: e.name, hostOs: e.hostOs, isSymlink: e.isSymlink }))).toEqual([
      { name: 'vms-link', hostOs: 2, isSymlink: true },
      { name: 'osx-link', hostOs: 19, isSymlink: true },
      { name: 'regular.txt', hostOs: 3, isSymlink: false },
    ])

    const zip64Path = path.join(work, 'zip64.zip')
    fs.writeFileSync(
      zip64Path,
      buildRawZipBuffer(
        [
          { name: 'dir/file.txt', content: Buffer.from('zip64-ok'), kind: 'file', flags: 0x0800 },
          { name: 'dir/link', content: Buffer.from('file.txt'), kind: 'symlink', hostOs: 2 },
        ],
        { zip64: true },
      ),
    )
    const z64Entries = parseZipCentralDirectory(zip64Path)
    expect(z64Entries.map((e) => ({ name: e.name, isSymlink: e.isSymlink }))).toEqual([
      { name: 'dir/file.txt', isSymlink: false },
      { name: 'dir/link', isSymlink: true },
    ])
  })

  it.skipIf(process.platform === 'win32')(
    'rejects VMS (hostOs=2) escaping symlink BEFORE extraction so nothing is written to disk',
    () => {
      const work = makeTempDir('bp-r3-vms-')
      const outsideDir = path.join(work, 'outside')
      fs.mkdirSync(outsideDir, { recursive: true })
      const destDir = path.join(work, 'nested', 'dest')
      const zipPath = path.join(work, 'vms-escape.zip')

      fs.writeFileSync(
        zipPath,
        buildRawZipBuffer([
          {
            name: 'vms-evil',
            content: Buffer.from('../../outside'),
            kind: 'symlink',
            hostOs: 2, // VMS: version_made_by = (2 << 8) | 20
          },
          {
            name: 'vms-evil/pwned.txt',
            content: Buffer.from('escaped-via-vms'),
            kind: 'file',
          },
        ]),
      )

      expect(() => extractZip(zipPath, destDir)).toThrow(/Unsafe symlink target/)
      expect(fs.existsSync(path.join(outsideDir, 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destDir)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'inherited ZIPINFO=-l and UNZIP=-C env vars do NOT disable symlink validation',
    () => {
      setTempEnv('ZIPINFO', '-l')
      setTempEnv('UNZIP', '-C')
      setTempEnv('UNZIPOPT', '-C')
      setTempEnv('ZIPINFOOPT', '-v')

      const work = makeTempDir('bp-r3-env-')
      const outsideDir = path.join(work, 'outside')
      fs.mkdirSync(outsideDir, { recursive: true })
      const destDir = path.join(work, 'nested', 'dest')
      const zipPath = path.join(work, 'env-attack.zip')

      fs.writeFileSync(
        zipPath,
        buildRawZipBuffer([
          { name: 'evil', content: Buffer.from('../../outside'), kind: 'symlink' },
          { name: 'evil/pwned.txt', content: Buffer.from('escaped-via-env'), kind: 'file' },
        ]),
      )

      expect(() => extractZip(zipPath, destDir)).toThrow(/Unsafe symlink target/)
      expect(fs.existsSync(path.join(outsideDir, 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destDir)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'rejects Unix backslash symlink (a\\b\\c -> ../..) BEFORE extraction',
    () => {
      const work = makeTempDir('bp-r3-backslash-')
      const destDir = path.join(work, 'nested', 'dest')
      const zipPath = path.join(work, 'backslash-symlink.zip')

      fs.writeFileSync(
        zipPath,
        buildRawZipBuffer([
          { name: 'a\\b\\c', content: Buffer.from('../..'), kind: 'symlink' },
        ]),
      )

      expect(() => extractZip(zipPath, destDir)).toThrow(/Unsafe zip entry path/)
      expect(fs.readdirSync(destDir)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'rejects duplicate and case-colliding symlink entries BEFORE extraction',
    () => {
      const work = makeTempDir('bp-r3-dup-sym-')
      const destDir = path.join(work, 'dest')
      const zipPath = path.join(work, 'case-dup.zip')

      fs.writeFileSync(
        zipPath,
        buildRawZipBuffer([
          { name: 'Link', content: Buffer.from('safe.txt'), kind: 'file' },
          { name: 'link', content: Buffer.from('safe.txt'), kind: 'symlink' },
          { name: 'safe.txt', content: Buffer.from('ok'), kind: 'file' },
        ]),
      )

      expect(() => extractZip(zipPath, destDir)).toThrow(/Unsafe symlink entry/)
      expect(fs.readdirSync(destDir)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'extracts a valid macOS .app archive with internal symlinks cleanly even under hostile UNZIP/ZIPINFO env vars',
    () => {
      setTempEnv('ZIPINFO', '-l')
      setTempEnv('UNZIP', '-C')

      const work = makeTempDir('bp-r3-valid-app-')
      const destDir = path.join(work, 'dest')
      const zipPath = path.join(work, 'valid-app.zip')

      const frameworkBase =
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/Frameworks/Google Chrome for Testing Framework.framework'
      fs.writeFileSync(
        zipPath,
        buildRawZipBuffer([
          { name: 'chrome-mac-arm64/', content: Buffer.alloc(0), kind: 'dir' },
          { name: `${frameworkBase}/Versions/135.0.7049.95/`, content: Buffer.alloc(0), kind: 'dir' },
          {
            name: `${frameworkBase}/Versions/135.0.7049.95/Google Chrome for Testing Framework`,
            content: Buffer.from('framework-binary'),
            kind: 'file',
          },
          {
            name: `${frameworkBase}/Versions/135.0.7049.95/Resources/Info.plist`,
            content: Buffer.from('<plist/>'),
            kind: 'file',
          },
          {
            name: `${frameworkBase}/Versions/Current`,
            content: Buffer.from('135.0.7049.95'),
            kind: 'symlink',
          },
          {
            name: `${frameworkBase}/Google Chrome for Testing Framework`,
            content: Buffer.from('Versions/Current/Google Chrome for Testing Framework'),
            kind: 'symlink',
          },
          {
            name: `${frameworkBase}/Resources`,
            content: Buffer.from('Versions/Current/Resources'),
            kind: 'symlink',
          },
        ]),
      )

      expect(() => extractZip(zipPath, destDir)).not.toThrow()
      expect(
        fs.readFileSync(
          path.join(destDir, frameworkBase, 'Google Chrome for Testing Framework'),
          'utf8',
        ),
      ).toBe('framework-binary')
      expect(
        fs.readFileSync(path.join(destDir, frameworkBase, 'Resources', 'Info.plist'), 'utf8'),
      ).toBe('<plist/>')
    },
  )
})
