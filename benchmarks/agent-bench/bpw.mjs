#!/usr/bin/env node
// better-playwriter with logging: the code, output and time of every call go to BPW_DIR (NNN.call.txt, calls.jsonl).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'

const started = Date.now()
const args = process.argv.slice(2)
const run = spawnSync('better-playwriter', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
const out = (run.stdout || '') + (run.stderr || '')
process.stdout.write(out)
const ci = args.indexOf('-e')
const fi = args.indexOf('-f')
let code = ci >= 0 ? args[ci + 1] || '' : ''
try {
  if (fi >= 0) code = fs.readFileSync(args[fi + 1], 'utf8')
} catch {}
const isExec = ci >= 0 || fi >= 0
const failed = run.status !== 0 || /(^|\n)Error executing code/.test(out)
const dir = process.env.BPW_DIR
if (dir) {
  fs.mkdirSync(dir, { recursive: true })
  const n = fs.readdirSync(dir).filter((f) => f.endsWith('.call.txt')).length + 1
  const ms = Date.now() - started
  const { countTokens } = await import('gpt-tokenizer/encoding/o200k_base')
  fs.writeFileSync(`${dir}/${String(n).padStart(3, '0')}.call.txt`, `$ ${args.map((a) => (a.length > 80 ? '<arg>' : a)).join(' ')}\n--- code ---\n${code}\n--- output (${ms} ms, exit ${run.status}) ---\n${out}`)
  fs.appendFileSync(`${dir}/calls.jsonl`, JSON.stringify({ n, t: new Date().toISOString(), ms, cmd: isExec ? 'execute' : args.slice(0, 2).join(' '), codeChars: code.length, outChars: out.length, inputTokens: countTokens(code), outputTokens: countTokens(out), ok: !failed, kind: failed ? (out.match(/Error executing code: ([A-Za-z.]+(?:: Timeout)?)/) || [])[1] || 'error' : '' }) + '\n')
}
process.exit(run.status ?? 1)
