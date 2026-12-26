import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractZip, validateZipEntryPaths } from './browser-install.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

interface RawZipEntry {
  name: string
  content: Buffer
  kind?: 'file' | 'symlink' | 'dir'
}

/**
 * Build a minimal stored ZIP buffer with arbitrary raw entry names and Unix file modes
 * (supports crafting symlink, leading-space, option-like, case-variant, and unnormalized entries).
 */
function buildRawUnixZipBuffer(entries: RawZipEntry[]): Buffer {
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

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0, 6)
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
    centralHeader.writeUInt16LE((3 << 8) | 20, 4) // version made by: Unix (3), ZIP 2.0
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0, 8)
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
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDirSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, ...centralParts, eocd])
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('R2-S5-P0-1: pre-extraction Unix symlink zip-slip bypass regressions', () => {
  it('rejects dot segments and empty internal segments in validateZipEntryPaths', () => {
    const dest = makeTempDir('bp-r2-val-')

    // Valid paths including trailing slash for directory entries and hidden dotfiles
    expect(() =>
      validateZipEntryPaths(
        [
          'chrome-mac/',
          'chrome-mac/Google Chrome for Testing.app/',
          'chrome-mac/.hidden',
          'chrome-mac/..not-parent',
          'chrome-mac/Contents/Info.plist',
        ],
        dest,
      ),
    ).not.toThrow()

    for (const badEntry of [
      '',
      '.',
      './',
      './a/b',
      'a/./b',
      'a/b/.',
      'a/b/./',
      'a//b',
      'a//b/c',
      'dir//',
      'a\\\\b',
    ]) {
      expect(() => validateZipEntryPaths([badEntry], dest)).toThrow(/Unsafe zip entry path/)
    }
  })

  it.skipIf(process.platform === 'win32')(
    'blocks symlink with leading space before extraction so nothing is written outside destDir',
    () => {
      const work = makeTempDir('bp-r2-leading-space-')
      const outsideDir = path.join(work, 'outside')
      fs.mkdirSync(outsideDir, { recursive: true })
      const destDir = path.join(work, 'nested', 'dest')

      const zipPath = path.join(work, 'leading-space.zip')
      fs.writeFileSync(
        zipPath,
        buildRawUnixZipBuffer([
          { name: 'link', content: Buffer.from('safe'), kind: 'file' },
          { name: ' link', content: Buffer.from('../../outside'), kind: 'symlink' },
          { name: ' link/pwned.txt', content: Buffer.from('escaped!'), kind: 'file' },
        ]),
      )

      expect(() => extractZip(zipPath, destDir)).toThrow(/Unsafe symlink target/)
      expect(fs.existsSync(path.join(outsideDir, 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destDir)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'blocks symlink chain bypasses via case variants, ./ segments, and // segments before extraction',
    () => {
      const work = makeTempDir('bp-r2-chain-')

      // Vector 2a: macOS APFS case-variant symlink chain (a/b -> .., A/B/c -> .., a/B/C/pwned.txt)
      const destCase = path.join(work, 'case-parent', 'dest')
      const caseZip = path.join(work, 'case-chain.zip')
      fs.writeFileSync(
        caseZip,
        buildRawUnixZipBuffer([
          { name: 'a/b', content: Buffer.from('..'), kind: 'symlink' },
          { name: 'A/B/c', content: Buffer.from('..'), kind: 'symlink' },
          { name: 'a/B/C/pwned.txt', content: Buffer.from('escaped-via-case!'), kind: 'file' },
        ]),
      )
      expect(() => extractZip(caseZip, destCase)).toThrow(/Unsafe zip entry traverses through symlink/)
      expect(fs.existsSync(path.join(work, 'case-parent', 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destCase)).toEqual([])

      // Vector 2b: double-slash segment traversal (a//b/c)
      const destSlash = path.join(work, 'slash-parent', 'dest')
      const slashZip = path.join(work, 'double-slash.zip')
      fs.writeFileSync(
        slashZip,
        buildRawUnixZipBuffer([
          { name: 'a/b', content: Buffer.from('..'), kind: 'symlink' },
          { name: 'a//b/c', content: Buffer.from('..'), kind: 'symlink' },
          { name: 'a//b/c/pwned.txt', content: Buffer.from('escaped-via-slash!'), kind: 'file' },
        ]),
      )
      expect(() => extractZip(slashZip, destSlash)).toThrow(/Unsafe zip entry path/)
      expect(fs.existsSync(path.join(work, 'slash-parent', 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destSlash)).toEqual([])

      // Vector 2c: dot segment traversal (a/./b/c and ./a/b/c)
      const destDot = path.join(work, 'dot-parent', 'dest')
      const dotZip = path.join(work, 'dot-segment.zip')
      fs.writeFileSync(
        dotZip,
        buildRawUnixZipBuffer([
          { name: 'a/b', content: Buffer.from('..'), kind: 'symlink' },
          { name: 'a/./b/c', content: Buffer.from('..'), kind: 'symlink' },
          { name: './a/b/c/pwned.txt', content: Buffer.from('escaped-via-dot!'), kind: 'file' },
        ]),
      )
      expect(() => extractZip(dotZip, destDot)).toThrow(/Unsafe zip entry path/)
      expect(fs.existsSync(path.join(work, 'dot-parent', 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destDot)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'blocks option-like symlink named -x before extraction instead of passing -x as an unzip option',
    () => {
      const work = makeTempDir('bp-r2-dash-x-')
      const outsideDir = path.join(work, 'outside')
      fs.mkdirSync(outsideDir, { recursive: true })
      const destDir = path.join(work, 'nested', 'dest')

      const zipPath = path.join(work, 'dash-x.zip')
      fs.writeFileSync(
        zipPath,
        buildRawUnixZipBuffer([
          { name: 'a', content: Buffer.from('safe'), kind: 'file' },
          { name: '-x', content: Buffer.from('../../outside'), kind: 'symlink' },
          { name: '-x/pwned.txt', content: Buffer.from('escaped-via-dash-x!'), kind: 'file' },
        ]),
      )

      expect(() => extractZip(zipPath, destDir)).toThrow(/Unsafe symlink target/)
      expect(fs.existsSync(path.join(outsideDir, 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destDir)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'extracts valid macOS .app relative internal symlinks cleanly',
    () => {
      const work = makeTempDir('bp-r2-valid-app-')
      const destDir = path.join(work, 'dest')
      const zipPath = path.join(work, 'valid-app.zip')

      const frameworkBase =
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/Frameworks/Google Chrome for Testing Framework.framework'
      fs.writeFileSync(
        zipPath,
        buildRawUnixZipBuffer([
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
        fs.readFileSync(path.join(destDir, frameworkBase, 'Google Chrome for Testing Framework'), 'utf8'),
      ).toBe('framework-binary')
      expect(
        fs.readFileSync(path.join(destDir, frameworkBase, 'Resources', 'Info.plist'), 'utf8'),
      ).toBe('<plist/>')
    },
  )
})
