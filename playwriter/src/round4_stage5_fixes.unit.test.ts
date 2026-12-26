import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractZip, parseZipCentralDirectory } from './browser-install.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

interface RawZipEntry {
  name: string
  content: Buffer
  kind?: 'file' | 'symlink' | 'dir'
  hostOs?: number
  flags?: number
  comment?: Buffer
}

function buildLocalEntry(entry: RawZipEntry): { buf: Buffer; crc: number; nameBuf: Buffer } {
  const nameBuf = Buffer.from(entry.name, 'utf8')
  const crc = crc32(entry.content)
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

  return {
    buf: Buffer.concat([localHeader, nameBuf, entry.content]),
    crc,
    nameBuf,
  }
}

function buildCentralHeader(entry: RawZipEntry, localOffset: number, crc: number): Buffer {
  const nameBuf = Buffer.from(entry.name, 'utf8')
  const commentBuf = entry.comment ?? Buffer.alloc(0)
  const unixMode =
    entry.kind === 'symlink'
      ? 0o120777
      : entry.kind === 'dir'
        ? 0o040755
        : 0o100644
  const externalAttr = (unixMode << 16) >>> 0
  const hostOs = entry.hostOs ?? 3
  const flags = entry.flags ?? 0

  const header = Buffer.alloc(46)
  header.writeUInt32LE(0x02014b50, 0)
  header.writeUInt16LE(((hostOs & 0xff) << 8) | 20, 4)
  header.writeUInt16LE(20, 6)
  header.writeUInt16LE(flags, 8)
  header.writeUInt16LE(0, 10)
  header.writeUInt16LE(0, 12)
  header.writeUInt16LE(0, 14)
  header.writeUInt32LE(crc, 16)
  header.writeUInt32LE(entry.content.length, 20)
  header.writeUInt32LE(entry.content.length, 24)
  header.writeUInt16LE(nameBuf.length, 28)
  header.writeUInt16LE(0, 30)
  header.writeUInt16LE(commentBuf.length, 32)
  header.writeUInt16LE(0, 34)
  header.writeUInt16LE(0, 36)
  header.writeUInt32LE(externalAttr, 38)
  header.writeUInt32LE(localOffset, 42)

  return Buffer.concat([header, nameBuf, commentBuf])
}

function buildZip64Eocd(params: {
  entriesOnDisk: number
  totalEntries: number
  cdSize: number
  cdOffset: number
  diskNumber?: number
  cdDiskNumber?: number
}): Buffer {
  const buf = Buffer.alloc(56)
  buf.writeUInt32LE(0x06064b50, 0)
  buf.writeBigUInt64LE(44n, 4)
  buf.writeUInt16LE((3 << 8) | 45, 12)
  buf.writeUInt16LE(45, 14)
  buf.writeUInt32LE(params.diskNumber ?? 0, 16)
  buf.writeUInt32LE(params.cdDiskNumber ?? 0, 20)
  buf.writeBigUInt64LE(BigInt(params.entriesOnDisk), 24)
  buf.writeBigUInt64LE(BigInt(params.totalEntries), 32)
  buf.writeBigUInt64LE(BigInt(params.cdSize), 40)
  buf.writeBigUInt64LE(BigInt(params.cdOffset), 48)
  return buf
}

function buildZip64Locator(params: {
  zip64EocdOffset: number
  zip64Disk?: number
  totalDisks?: number
}): Buffer {
  const buf = Buffer.alloc(20)
  buf.writeUInt32LE(0x07064b50, 0)
  buf.writeUInt32LE(params.zip64Disk ?? 0, 4)
  buf.writeBigUInt64LE(BigInt(params.zip64EocdOffset), 8)
  buf.writeUInt32LE(params.totalDisks ?? 1, 16)
  return buf
}

function buildClassicEocd(params: {
  diskNumber?: number
  cdDiskNumber?: number
  entriesOnDisk: number
  totalEntries: number
  cdSize: number
  cdOffset: number
  comment?: Buffer
}): Buffer {
  const commentBuf = params.comment ?? Buffer.alloc(0)
  const buf = Buffer.alloc(22)
  buf.writeUInt32LE(0x06054b50, 0)
  buf.writeUInt16LE(params.diskNumber ?? 0, 4)
  buf.writeUInt16LE(params.cdDiskNumber ?? 0, 6)
  buf.writeUInt16LE(params.entriesOnDisk, 8)
  buf.writeUInt16LE(params.totalEntries, 10)
  buf.writeUInt32LE(params.cdSize, 12)
  buf.writeUInt32LE(params.cdOffset, 16)
  buf.writeUInt16LE(commentBuf.length, 20)
  return Buffer.concat([buf, commentBuf])
}

function buildStandardZip(
  entries: RawZipEntry[],
  options?: {
    zip64?: boolean
    zip64TotalDisks?: number
    partialClassicSentinels?: boolean
    classicGapBytes?: number
  },
): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const local = buildLocalEntry(entry)
    localParts.push(local.buf)
    centralParts.push(buildCentralHeader(entry, offset, local.crc))
    offset += local.buf.length
  }

  const cdBuf = Buffer.concat(centralParts)
  const localBuf = Buffer.concat(localParts)

  if (options?.zip64) {
    const zip64EocdOffset = localBuf.length + cdBuf.length
    const z64Eocd = buildZip64Eocd({
      entriesOnDisk: entries.length,
      totalEntries: entries.length,
      cdSize: cdBuf.length,
      cdOffset: localBuf.length,
    })
    const z64Locator = buildZip64Locator({
      zip64EocdOffset,
      totalDisks: options.zip64TotalDisks ?? 1,
    })
    const classicEocd = options.partialClassicSentinels
      ? buildClassicEocd({
          diskNumber: 0,
          cdDiskNumber: 0,
          entriesOnDisk: entries.length,
          totalEntries: entries.length,
          cdSize: cdBuf.length,
          cdOffset: 0xffffffff,
        })
      : buildClassicEocd({
          diskNumber: 0xffff,
          cdDiskNumber: 0xffff,
          entriesOnDisk: 0xffff,
          totalEntries: 0xffff,
          cdSize: 0xffffffff,
          cdOffset: 0xffffffff,
        })
    return Buffer.concat([localBuf, cdBuf, z64Eocd, z64Locator, classicEocd])
  }

  const gap = options?.classicGapBytes ? Buffer.alloc(options.classicGapBytes, 0x00) : Buffer.alloc(0)
  const classicEocd = buildClassicEocd({
    entriesOnDisk: entries.length,
    totalEntries: entries.length,
    cdSize: cdBuf.length,
    cdOffset: localBuf.length,
  })
  return Buffer.concat([localBuf, cdBuf, gap, classicEocd])
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('R4-S5-P0-1: ZIP64 / Classic EOCD dual-central-directory desync and abutment', () => {
  it.skipIf(process.platform === 'win32')(
    'rejects Variant A (0-entry CD_FAKE + hidden symlink CD_REAL via ZIP64) BEFORE extraction',
    () => {
      const work = makeTempDir('bp-r4-dual-cd-a-')
      const outsideDir = path.join(work, 'outside')
      fs.mkdirSync(outsideDir, { recursive: true })
      const destDir = path.join(work, 'nested', 'dest')

      const e1: RawZipEntry = {
        name: 'evil',
        content: Buffer.from('../../outside'),
        kind: 'symlink',
      }
      const e2: RawZipEntry = {
        name: 'evil/pwned.txt',
        content: Buffer.from('escaped-variant-a'),
        kind: 'file',
      }

      const l1 = buildLocalEntry(e1)
      const l2 = buildLocalEntry(e2)
      const localBuf = Buffer.concat([l1.buf, l2.buf])
      const cdRealOffset = localBuf.length
      const cdReal = Buffer.concat([
        buildCentralHeader(e1, 0, l1.crc),
        buildCentralHeader(e2, l1.buf.length, l2.crc),
      ])
      const zip64EocdOffset = cdRealOffset + cdReal.length
      const z64Eocd = buildZip64Eocd({
        entriesOnDisk: 2,
        totalEntries: 2,
        cdSize: cdReal.length,
        cdOffset: cdRealOffset,
      })
      const z64Locator = buildZip64Locator({ zip64EocdOffset, totalDisks: 1 })

      // Variant A1: classic EOCD claims 0 entries with NO sentinels (pure desync relying on locator)
      const classicEocdNoSentinels = buildClassicEocd({
        entriesOnDisk: 0,
        totalEntries: 0,
        cdSize: 0,
        cdOffset: 0,
      })
      const zipPathA1 = path.join(work, 'variant-a-no-sentinels.zip')
      fs.writeFileSync(
        zipPathA1,
        Buffer.concat([localBuf, cdReal, z64Eocd, z64Locator, classicEocdNoSentinels]),
      )

      expect(() => parseZipCentralDirectory(zipPathA1)).toThrow(/ZIP64 and classic End of Central Directory mismatch/)
      expect(() => extractZip(zipPathA1, destDir)).toThrow(/ZIP64 and classic End of Central Directory mismatch/)
      expect(fs.existsSync(path.join(outsideDir, 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destDir)).toEqual([])

      // Variant A2: classic EOCD claims 0 entries with partial sentinel (cdOffset = 0xffffffff)
      const classicEocdPartialSentinel = buildClassicEocd({
        entriesOnDisk: 0,
        totalEntries: 0,
        cdSize: 0,
        cdOffset: 0xffffffff,
      })
      const zipPathA2 = path.join(work, 'variant-a-partial-sentinel.zip')
      fs.writeFileSync(
        zipPathA2,
        Buffer.concat([localBuf, cdReal, z64Eocd, z64Locator, classicEocdPartialSentinel]),
      )

      expect(() => parseZipCentralDirectory(zipPathA2)).toThrow(/ZIP64 and classic End of Central Directory mismatch/)
      expect(() => extractZip(zipPathA2, destDir)).toThrow(/ZIP64 and classic End of Central Directory mismatch/)
      expect(fs.existsSync(path.join(outsideDir, 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destDir)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'rejects Variant B (2-entry non-symlink CD_FAKE with ZIP64 locator in Entry 2 comment + hidden symlink CD_REAL) BEFORE extraction',
    () => {
      const work = makeTempDir('bp-r4-dual-cd-b-')
      const outsideDir = path.join(work, 'outside')
      fs.mkdirSync(outsideDir, { recursive: true })
      const destDir = path.join(work, 'nested', 'dest')

      const realE1: RawZipEntry = {
        name: 'evil',
        content: Buffer.from('../../outside'),
        kind: 'symlink',
      }
      const realE2: RawZipEntry = {
        name: 'evil/pwned.txt',
        content: Buffer.from('escaped-variant-b'),
        kind: 'file',
      }

      const l1 = buildLocalEntry(realE1)
      const l2 = buildLocalEntry(realE2)
      const localBuf = Buffer.concat([l1.buf, l2.buf])
      const cdRealOffset = localBuf.length
      const cdReal = Buffer.concat([
        buildCentralHeader(realE1, 0, l1.crc),
        buildCentralHeader(realE2, l1.buf.length, l2.crc),
      ])
      const zip64EocdOffset = cdRealOffset + cdReal.length
      const z64Eocd = buildZip64Eocd({
        entriesOnDisk: 2,
        totalEntries: 2,
        cdSize: cdReal.length,
        cdOffset: cdRealOffset,
      })
      const z64Locator = buildZip64Locator({ zip64EocdOffset, totalDisks: 1 })

      // CD_FAKE has 2 non-symlink entries with the SAME names; Entry 2's comment embeds the 20-byte ZIP64 locator!
      const fakeE1: RawZipEntry = {
        name: 'evil',
        content: realE1.content,
        kind: 'file',
      }
      const fakeE2: RawZipEntry = {
        name: 'evil/pwned.txt',
        content: realE2.content,
        kind: 'file',
        comment: z64Locator,
      }
      const cdFakeOffset = zip64EocdOffset + z64Eocd.length
      const cdFake = Buffer.concat([
        buildCentralHeader(fakeE1, 0, l1.crc),
        buildCentralHeader(fakeE2, l1.buf.length, l2.crc),
      ])

      // Variant B1: classic EOCD points to CD_FAKE with exact classic abutment and NO sentinels
      const classicEocdNoSentinels = buildClassicEocd({
        entriesOnDisk: 2,
        totalEntries: 2,
        cdSize: cdFake.length,
        cdOffset: cdFakeOffset,
      })
      const zipPathB1 = path.join(work, 'variant-b-no-sentinels.zip')
      fs.writeFileSync(
        zipPathB1,
        Buffer.concat([localBuf, cdReal, z64Eocd, cdFake, classicEocdNoSentinels]),
      )

      expect(() => parseZipCentralDirectory(zipPathB1)).toThrow(/ZIP64 and classic End of Central Directory mismatch/)
      expect(() => extractZip(zipPathB1, destDir)).toThrow(/ZIP64 and classic End of Central Directory mismatch/)
      expect(fs.existsSync(path.join(outsideDir, 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destDir)).toEqual([])

      // Variant B2: classic EOCD uses all sentinels, but ZIP64 EOCD does not abut the smuggled locator in Entry 2's comment
      const classicEocdAllSentinels = buildClassicEocd({
        diskNumber: 0xffff,
        cdDiskNumber: 0xffff,
        entriesOnDisk: 0xffff,
        totalEntries: 0xffff,
        cdSize: 0xffffffff,
        cdOffset: 0xffffffff,
      })
      const zipPathB2 = path.join(work, 'variant-b-sentinels.zip')
      fs.writeFileSync(
        zipPathB2,
        Buffer.concat([localBuf, cdReal, z64Eocd, cdFake, classicEocdAllSentinels]),
      )

      expect(() => parseZipCentralDirectory(zipPathB2)).toThrow(/ZIP64 End of Central Directory does not abut ZIP64 locator/)
      expect(() => extractZip(zipPathB2, destDir)).toThrow(/ZIP64 End of Central Directory does not abut ZIP64 locator/)
      expect(fs.existsSync(path.join(outsideDir, 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destDir)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'rejects ZIP64 totalDisks === 0 and non-abutting classic CD gap BEFORE extraction',
    () => {
      const work = makeTempDir('bp-r4-abutment-')
      const destDir = path.join(work, 'dest')

      const totalDisksZeroZip = path.join(work, 'z64-total-disks-0.zip')
      fs.writeFileSync(
        totalDisksZeroZip,
        buildStandardZip([{ name: 'a.txt', content: Buffer.from('ok'), kind: 'file' }], {
          zip64: true,
          zip64TotalDisks: 0,
        }),
      )
      expect(() => parseZipCentralDirectory(totalDisksZeroZip)).toThrow(/multi-disk ZIP64 archives are not supported/)
      expect(() => extractZip(totalDisksZeroZip, destDir)).toThrow(/multi-disk ZIP64 archives are not supported/)
      expect(fs.readdirSync(destDir)).toEqual([])

      const classicGapZip = path.join(work, 'classic-gap.zip')
      fs.writeFileSync(
        classicGapZip,
        buildStandardZip([{ name: 'a.txt', content: Buffer.from('ok'), kind: 'file' }], {
          classicGapBytes: 16,
        }),
      )
      expect(() => parseZipCentralDirectory(classicGapZip)).toThrow(
        /central directory does not abut End of Central Directory/,
      )
      expect(() => extractZip(classicGapZip, destDir)).toThrow(
        /central directory does not abut End of Central Directory/,
      )
      expect(fs.readdirSync(destDir)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'parses and extracts valid ZIP64 archives (exact abutment + matching fields) and empty classic archives cleanly',
    () => {
      const work = makeTempDir('bp-r4-valid-z64-')

      const entries: RawZipEntry[] = [
        { name: 'dir/file.txt', content: Buffer.from('zip64-hello'), kind: 'file', flags: 0x0800 },
        { name: 'dir/link', content: Buffer.from('file.txt'), kind: 'symlink', flags: 0x0800 },
      ]

      // 1. All-sentinel valid ZIP64 archive
      const z64AllSentinelPath = path.join(work, 'valid-z64-all-sentinels.zip')
      fs.writeFileSync(z64AllSentinelPath, buildStandardZip(entries, { zip64: true }))
      const parsed1 = parseZipCentralDirectory(z64AllSentinelPath)
      expect(parsed1.map((e) => ({ name: e.name, isSymlink: e.isSymlink }))).toEqual([
        { name: 'dir/file.txt', isSymlink: false },
        { name: 'dir/link', isSymlink: true },
      ])
      const dest1 = path.join(work, 'dest1')
      expect(() => extractZip(z64AllSentinelPath, dest1)).not.toThrow()
      expect(fs.readFileSync(path.join(dest1, 'dir/link'), 'utf8')).toBe('zip64-hello')

      // 2. Partial-sentinel valid ZIP64 archive where non-sentinel classic fields match ZIP64
      const z64PartialPath = path.join(work, 'valid-z64-partial-sentinels.zip')
      fs.writeFileSync(
        z64PartialPath,
        buildStandardZip(entries, { zip64: true, partialClassicSentinels: true }),
      )
      const parsed2 = parseZipCentralDirectory(z64PartialPath)
      expect(parsed2.map((e) => ({ name: e.name, isSymlink: e.isSymlink }))).toEqual([
        { name: 'dir/file.txt', isSymlink: false },
        { name: 'dir/link', isSymlink: true },
      ])
      const dest2 = path.join(work, 'dest2')
      expect(() => extractZip(z64PartialPath, dest2)).not.toThrow()
      expect(fs.readFileSync(path.join(dest2, 'dir/link'), 'utf8')).toBe('zip64-hello')

      // 3. Valid empty classic archive returns early without invoking unzip
      const emptyZipPath = path.join(work, 'empty.zip')
      fs.writeFileSync(emptyZipPath, buildStandardZip([]))
      expect(parseZipCentralDirectory(emptyZipPath)).toEqual([])
      const destEmpty = path.join(work, 'dest-empty')
      expect(() => extractZip(emptyZipPath, destEmpty)).not.toThrow()
      expect(fs.readdirSync(destEmpty)).toEqual([])
    },
  )
})

describe('R4-S5-P1-1: macOS APFS NFC/NFD Unicode normalization in pre-extraction symlink validation', () => {
  it.skipIf(process.platform === 'win32')(
    'rejects NFC/NFD symlink chain (a/b/caf\\u00e9 -> ../.., a/b/l\\u00e9nk -> cafe\\u0301/.., a/b/le\\u0301nk/pwned.txt) BEFORE extraction',
    () => {
      const work = makeTempDir('bp-r4-nfc-nfd-chain-')

      // 1. Direct symlink-chain check with NFC entry names + NFD target (passes unzip -Z1 on macOS and Linux)
      const destDirect = path.join(work, 'nested-direct', 'dest')
      const zipDirect = path.join(work, 'nfc-nfd-chain-target.zip')
      fs.writeFileSync(
        zipDirect,
        buildStandardZip([
          { name: 'a/b/caf\u00e9', content: Buffer.from('../..'), kind: 'symlink', flags: 0x0800 },
          { name: 'a/b/l\u00e9nk', content: Buffer.from('cafe\u0301/..'), kind: 'symlink', flags: 0x0800 },
        ]),
      )
      expect(() => extractZip(zipDirect, destDirect)).toThrow(/Unsafe symlink target/)
      expect(fs.readdirSync(destDirect)).toEqual([])

      // 2. Full 3-entry chain with NFD entry name a/b/le\u0301nk/pwned.txt (rejected before extraction on all platforms)
      const destFull = path.join(work, 'nested-full', 'dest')
      const zipFull = path.join(work, 'nfc-nfd-chain-full.zip')
      fs.writeFileSync(
        zipFull,
        buildStandardZip([
          { name: 'a/b/caf\u00e9', content: Buffer.from('../..'), kind: 'symlink', flags: 0x0800 },
          { name: 'a/b/l\u00e9nk', content: Buffer.from('cafe\u0301/..'), kind: 'symlink', flags: 0x0800 },
          {
            name: 'a/b/le\u0301nk/pwned.txt',
            content: Buffer.from('escaped-via-nfc-nfd'),
            kind: 'file',
            flags: 0x0800,
          },
        ]),
      )
      expect(() => extractZip(zipFull, destFull)).toThrow(
        /Unsafe symlink target|Zip archive entry mismatch/,
      )
      expect(fs.existsSync(path.join(work, 'nested-full', 'pwned.txt'))).toBe(false)
      expect(fs.existsSync(path.join(work, 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destFull)).toEqual([])

      // 3. Full 3-entry NFC/NFD chain using U+00E7 / c+U+0327 (passes macOS Info-ZIP unzip -Z1 verbatim)
      const destCedilla = path.join(work, 'nested-cedilla', 'dest')
      const zipCedilla = path.join(work, 'nfc-nfd-cedilla-chain.zip')
      fs.writeFileSync(
        zipCedilla,
        buildStandardZip([
          { name: 'a/b/fa\u00e7ade', content: Buffer.from('../..'), kind: 'symlink', flags: 0x0800 },
          { name: 'a/b/l\u00e7nk', content: Buffer.from('fac\u0327ade/..'), kind: 'symlink', flags: 0x0800 },
          {
            name: 'a/b/lc\u0327nk/pwned.txt',
            content: Buffer.from('escaped-via-nfc-nfd-cedilla'),
            kind: 'file',
            flags: 0x0800,
          },
        ]),
      )
      expect(() => extractZip(zipCedilla, destCedilla)).toThrow(/Unsafe symlink target/)
      expect(fs.existsSync(path.join(work, 'nested-cedilla', 'pwned.txt'))).toBe(false)
      expect(fs.existsSync(path.join(work, 'pwned.txt'))).toBe(false)
      expect(fs.readdirSync(destCedilla)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'rejects NFD entry traversing NFC symlink prefix BEFORE extraction',
    () => {
      const work = makeTempDir('bp-r4-nfc-nfd-prefix-')
      const destDir = path.join(work, 'nested', 'dest')
      const zipPath = path.join(work, 'nfc-nfd-prefix.zip')

      // Uses U+00E7 (NFC) and c+U+0327 (NFD) so macOS unzip -Z1 passes both verbatim and hits symlinkPrefixes directly
      fs.writeFileSync(
        zipPath,
        buildStandardZip([
          { name: 'a/b/l\u00e7nk', content: Buffer.from('safe_sub'), kind: 'symlink', flags: 0x0800 },
          {
            name: 'a/b/lc\u0327nk/pwned.txt',
            content: Buffer.from('traversed-via-nfd'),
            kind: 'file',
            flags: 0x0800,
          },
        ]),
      )

      expect(() => extractZip(zipPath, destDir)).toThrow(/Unsafe zip entry traverses through symlink/)
      expect(fs.readdirSync(destDir)).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'rejects 2-entry NFC/NFD symlink+file collisions (caf\\u00e9 + cafe\\u0301 and fa\\u00e7ade + fac\\u0327ade) BEFORE extraction',
    () => {
      const work = makeTempDir('bp-r4-nfc-nfd-collision-')

      // 1. Direct canonicalLowerCounts collision using U+00E7 / c+U+0327 (passes macOS unzip -Z1 verbatim)
      const destCedilla = path.join(work, 'dest-cedilla')
      const zipCedilla = path.join(work, 'nfc-nfd-cedilla-collision.zip')
      fs.writeFileSync(
        zipCedilla,
        buildStandardZip([
          { name: 'fa\u00e7ade', content: Buffer.from('safe.txt'), kind: 'symlink', flags: 0x0800 },
          { name: 'fac\u0327ade', content: Buffer.from('colliding-file'), kind: 'file', flags: 0x0800 },
          { name: 'safe.txt', content: Buffer.from('ok'), kind: 'file', flags: 0x0800 },
        ]),
      )
      expect(() => extractZip(zipCedilla, destCedilla)).toThrow(/Unsafe symlink entry/)
      expect(fs.readdirSync(destCedilla)).toEqual([])

      // 2. caf\u00e9 + cafe\u0301 collision (rejected before extraction on all platforms)
      const destCafe = path.join(work, 'dest-cafe')
      const zipCafe = path.join(work, 'nfc-nfd-cafe-collision.zip')
      fs.writeFileSync(
        zipCafe,
        buildStandardZip([
          { name: 'caf\u00e9', content: Buffer.from('safe.txt'), kind: 'symlink', flags: 0x0800 },
          { name: 'cafe\u0301', content: Buffer.from('colliding-file'), kind: 'file', flags: 0x0800 },
          { name: 'safe.txt', content: Buffer.from('ok'), kind: 'file', flags: 0x0800 },
        ]),
      )
      expect(() => extractZip(zipCafe, destCafe)).toThrow(
        /Unsafe symlink entry|Zip archive entry mismatch/,
      )
      expect(fs.readdirSync(destCafe)).toEqual([])
    },
  )
})
