#!/usr/bin/env node
// Local pages for the agent benchmark. Each page reports what the user did to POST /api/event;
// the run log (BENCH_LOG) is what checks.mjs scores, so a score never depends on an agent's own report.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import url from 'node:url'

const dir = path.dirname(url.fileURLToPath(import.meta.url))
const port = Number(process.env.BENCH_PORT || 18080)
const log = process.env.BENCH_LOG || path.join(dir, 'events.jsonl')
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' }

http
  .createServer((req, res) => {
    const address = new URL(req.url || '/', 'http://localhost')
    if (req.method === 'POST' && address.pathname === '/api/event') {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        try {
          fs.appendFileSync(log, JSON.stringify({ t: Date.now(), ...JSON.parse(body) }) + '\n')
        } catch {}
        res.writeHead(204).end()
      })
      return
    }
    if (address.pathname === '/api/slow') {
      setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'), Number(address.searchParams.get('ms') || 1500))
      return
    }
    let name = address.pathname === '/' ? '/index' : address.pathname
    if (!path.extname(name)) name += '.html'
    const file = path.join(dir, 'pages', path.normalize(name).replace(/^([.][.][/\\])+/, ''))
    fs.readFile(file, (error, data) => {
      if (error) return void res.writeHead(404).end('not found')
      res.writeHead(200, { 'content-type': types[path.extname(file)] || 'text/plain', 'cache-control': 'no-store' }).end(data)
    })
  })
  .listen(port, '127.0.0.1', () => console.error(`agent-bench on http://127.0.0.1:${port}/`))
