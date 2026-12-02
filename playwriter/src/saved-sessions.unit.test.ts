import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { readSavedSessions, writeSavedSessions, type SavedSession } from './saved-sessions.js'

test('a saved session keeps its human input choice, and an absent or invalid one stays undecided', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saved-sessions-'))
  const file = path.join(dir, 'sessions.json')
  const base: SavedSession = {
    id: '1',
    ownerKey: '00000000-0000-0000-0000-000000000000:1',
    extensionKey: 'install:Chrome:one',
    browser: 'Chrome',
    cwd: null,
    tabGroup: null,
    tabGroupColor: null,
    patchright: false,
  }
  writeSavedSessions(file, [
    { ...base, humanInput: false },
    { ...base, id: '2', ownerKey: '00000000-0000-0000-0000-000000000000:2' },
    { ...base, id: '3', ownerKey: '00000000-0000-0000-0000-000000000000:3', humanInput: 'yes' as unknown as boolean },
  ])
  const sessions = readSavedSessions(file)
  expect([...sessions.values()].map((session) => session.humanInput)).toEqual([false, undefined, undefined])
  fs.rmSync(dir, { recursive: true, force: true })
})
