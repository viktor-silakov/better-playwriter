import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFileLogger } from './create-logger.js'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('createFileLogger', () => {
  it('flushes asynchronously and recovers if a flush fails', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-logger-test-'))
    tempDirs.push(dir)
    const logPath = path.join(dir, 'relay.log')

    const logger = createFileLogger({ logFilePath: logPath })
    void logger.log('first line')
    await logger.flush()
    expect(fs.readFileSync(logPath, 'utf8')).toContain('first line')

    // Remove the parent directory so the next flush fails, then restore it and verify the queue is not poisoned.
    fs.rmSync(dir, { recursive: true, force: true })
    void logger.log('dropped line')
    await expect(logger.flush()).resolves.toBeUndefined()

    fs.mkdirSync(dir, { recursive: true })
    void logger.log('recovered line')
    await logger.flush()
    expect(fs.readFileSync(logPath, 'utf8')).toContain('recovered line')
  })
})
