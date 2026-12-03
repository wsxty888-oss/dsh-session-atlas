/**
 * Session Atlas — host half.
 *
 * Builds a keyword index over every persisted session log under
 * `<dshHome>/sessions/<workspace>/<session-uuid>/session.v4.jsonl.zstd`, so the
 * Client palette can answer "which conversation was that, and what did I do
 * there?" without the agent re-reading logs with throw-away scripts.
 *
 * The log file is a concatenation of independently compressed zstd frames; each
 * frame carries whole JSONL rows. Frame boundaries are found by walking the zstd
 * container structure (no decompression needed), then every frame is inflated on
 * its own. Parsing yields to the event loop between frames so a cold full-library
 * scan never freezes the Host.
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

export const inject = ['webServer']

const ROUTE_PATH = '/session-atlas/api'
const SESSION_FILE = 'session.v4.jsonl.zstd'
const ZSTD_MAGIC = 0xfd2fb528

const SNIPPET_BEFORE = 60
const SNIPPET_AFTER = 170
const MAX_MATCHES_PER_ITEM = 4
const MAX_SNIPPETS_PER_HIT = 6
const MAX_TEXT_CHARS = 8000
const MAX_TOOL_ARGS_CHARS = 600
const MAX_COMMAND_CHARS = 220
const MAX_BODY_BYTES = 64 * 1024

const MAX_EDITS_PER_HIT = 5
const MAX_RUNS_PER_HIT = 3
const MAX_RECAP_ITEMS = 4
const MAX_RECAP_ITEM_CHARS = 220

const nowMs = () => Date.now()
const tick = () => new Promise((resolve) => setImmediate(resolve))

/* ------------------------------------------------------------------ zstd ---- */

/**
 * Length of the zstd frame starting at `at`, or -1 when no frame starts there.
 * Mirrors RFC 8878 framing: 4-byte magic, descriptor, window/dictionary/content
 * size fields, then 3-byte block headers with 1-byte payloads for RLE blocks.
 */
function frameEnd(buf, at) {
  const n = buf.length
  if (at + 5 > n) return -1
  if (buf.readUInt32LE(at) !== ZSTD_MAGIC) return -1
  const descriptor = buf[at + 4]
  const contentSizeFlag = descriptor >>> 6
  const singleSegment = (descriptor & 0x20) !== 0
  const checksum = (descriptor & 0x04) !== 0
  const dictionaryFlag = descriptor & 0x03
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
  const contentSizeBytes =
    contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
  let cursor =
    at + 5 + (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
  for (;;) {
    if (cursor + 3 > n) return -1
    const header =
      buf[cursor] | (buf[cursor + 1] << 8) | (buf[cursor + 2] << 16)
    cursor += 3
    const lastBlock = (header & 1) !== 0
    const blockType = (header >>> 1) & 0x03
    const blockSize = header >>> 3
    const payloadBytes = blockType === 0x01 ? 1 : blockSize
    if (cursor + payloadBytes > n) return -1
    cursor += payloadBytes
    if (lastBlock) break
  }
  if (checksum) {
    if (cursor + 4 > n) return -1
    cursor += 4
  }
  return cursor
}

function frameBounds(buf) {
  const bounds = []
  let at = 0
  while (at + 4 <= buf.length) {
    const end = frameEnd(buf, at)
    if (end < 0) {
      at += 1
      continue
    }
    bounds.push([at, end])
    at = end
  }
  return bounds
}

/* ------------------------------------------------------------- extraction -- */

function flatten(text) {
  return String(text).replace(/\s+/g, ' ').trim()
}

function textBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  let out = ''
  for (const block of blocks) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
    const value = flatten(block.text)
    if (!value) continue
    out += (out ? ' ' : '') + value
  }
  return out
}

function pushItem(record, kind, seq, time, raw) {
  const text = raw.length > MAX_TEXT_CHARS ? raw.slice(0, MAX_TEXT_CHARS) : raw
  if (!text) return
  record.items.push({ k: kind, seq: seq ?? 0, t: time ?? 0, text })
}

const WRITE_TOOLS = new Set([
  'write',
  'edit',
  'multiedit',
  'notebook_edit',
  'apply_patch',
  'str_replace_editor',
  'str_replace_based_edit_tool',
  'create_file',
  'delete_file',
  'office_render',
  'office_xlsx',
  'office_docx',
  'office_pptx',
])

function pickString(object, keys) {
  for (const key of keys) {
    const value = object[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/** Record what a tool call actually touched: a file path or a shell command. */
function noteActivity(record, name, rawArguments, seq, time) {
  const at = time ?? 0
  if (at > record.activityAt) record.activityAt = at
  let parsed = null
  if (rawArguments && typeof rawArguments === 'object') parsed = rawArguments
  else if (typeof rawArguments === 'string') {
    try {
      parsed = JSON.parse(rawArguments)
    } catch {
      parsed = null
    }
  }
  if (!parsed || typeof parsed !== 'object') return
  const lower = name.toLowerCase()
  const file = pickString(parsed, ['path', 'file_path', 'filePath', 'target_file', 'target'])
  if (WRITE_TOOLS.has(lower) || /write|edit|patch|create/.test(lower)) {
    if (file) record.edits.push({ p: file, t: at, s: seq ?? 0, tool: name })
    return
  }
  const command = pickString(parsed, ['command', 'cmd', 'script'])
  if (command) {
    const line = flatten(command.split('\n')[0] || command)
    if (line && !/^(echo|cd)\s/i.test(line)) {
      record.runs.push({
        c: line.slice(0, MAX_COMMAND_CHARS),
        t: at,
        s: seq ?? 0,
        tool: name,
      })
    }
  }
}

function applyEvent(record, row) {
  switch (row.type) {
    case 'session': {
      if (typeof row.cwd === 'string') record.cwd = row.cwd
      if (typeof row.createdAt === 'number') record.createdAt = row.createdAt
      if (typeof row.agentPreset === 'string') record.preset = row.agentPreset
      return
    }
    case 'user/message': {
      const data = row.data ?? {}
      pushItem(record, 'u', row.seq, row.time, textBlocks(data.content))
      return
    }
    case 'agent/inbox/spliced': {
      const data = row.data ?? {}
      if (Array.isArray(data.inserted)) {
        for (const message of data.inserted) {
          pushItem(record, 'u', row.seq, row.time, textBlocks(message?.content))
        }
      }
      return
    }
    case 'assistant/message': {
      const data = row.data ?? {}
      pushItem(
        record,
        'a',
        row.seq,
        row.time,
        textBlocks(data.message?.content ?? data.content),
      )
      return
    }
    case 'tool/call': {
      const data = row.data ?? {}
      const name = typeof data.name === 'string' ? data.name : 'tool'
      const args =
        typeof data.arguments === 'string'
          ? flatten(data.arguments)
          : flatten(JSON.stringify(data.arguments ?? ''))
      const bounded =
        args.length > MAX_TOOL_ARGS_CHARS ? args.slice(0, MAX_TOOL_ARGS_CHARS) : args
      pushItem(record, 't', row.seq, row.time, name + ' ' + bounded)
      noteActivity(record, name, data.arguments, row.seq, row.time)
      return
    }
    case 'session/title': {
      const data = row.data ?? {}
      if (typeof data.title === 'string' && data.title.trim()) {
        record.title = data.title.trim()
        record.titleAt = row.time ?? record.titleAt
      }
      return
    }
    default:
      return
  }
}

function cleanTitle(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  // 有些历史会话的「标题」被写成了裸 id（"session-6cd4…" / "1session-6cd4…"），对用户没有意义。
  if (/session-[0-9a-f]{6,}/i.test(text) && text.length <= 60) return ''
  return text
}

function titleOf(record) {
  const declared = cleanTitle(record.title)
  if (declared) return declared
  const readable = (item) => item.text.length > 3 && !/^<[a-z-]+>/i.test(item.text)
  const firstUser = record.items.find((item) => item.k === 'u' && readable(item))
  if (firstUser) return firstUser.text.slice(0, 40)
  const firstAny = record.items.find(readable)
  if (firstAny) return firstAny.text.slice(0, 40)
  return '未命名会话'
}

async function readSessionLog(file, id) {
  const buf = fs.readFileSync(file)
  const bounds = frameBounds(buf)
  const record = {
    id,
    file,
    cwd: '',
    title: '',
    titleAt: 0,
    createdAt: 0,
    lastAt: 0,
    preset: '',
    items: [],
    edits: [],
    runs: [],
    activityAt: 0,
    frames: bounds.length,
    bytes: buf.length,
  }
  let carry = ''
  for (let index = 0; index < bounds.length; index += 1) {
    const [start, end] = bounds[index]
    let chunk = ''
    try {
      chunk = zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8')
    } catch {
      continue
    }
    const lines = (carry + chunk).split('\n')
    carry = lines.pop() ?? ''
    for (const line of lines) {
      if (!line) continue
      let row
      try {
        row = JSON.parse(line)
      } catch {
        continue
      }
      if (typeof row.time === 'number' && row.time > record.lastAt) record.lastAt = row.time
      try {
        applyEvent(record, row)
      } catch {
        /* one malformed row must not drop the session */
      }
    }
    if ((index & 15) === 15) await tick()
  }
  if (carry) {
    try {
      const row = JSON.parse(carry)
      if (typeof row.time === 'number' && row.time > record.lastAt) record.lastAt = row.time
      applyEvent(record, row)
    } catch {
      /* ignore trailing partial row */
    }
  }
  if (!record.lastAt) record.lastAt = record.createdAt
  record.title = titleOf(record)
  record.count = record.items.length
  // 只有注入文本的空壳会话对用户没有意义，不放进索引。
  if (!record.count) return null
  return record
}

/* ----------------------------------------------------------------- files --- */

function dshHome() {
  const home = process.env.DSH_HOME
  if (home && home.trim()) return home.trim()
  return path.join(os.homedir(), '.dsh')
}

function listSessionFiles(root) {
  const out = []
  let groups
  try {
    groups = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const group of groups) {
    if (!group.isDirectory()) continue
    const groupPath = path.join(root, group.name)
    let sessions
    try {
      sessions = fs.readdirSync(groupPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const file = path.join(groupPath, session.name, SESSION_FILE)
      try {
        const stat = fs.statSync(file)
        if (!stat.isFile()) continue
        out.push({ file, id: session.name, size: stat.size, mtime: stat.mtimeMs })
      } catch {
        /* session without a v4 log */
      }
    }
  }
  return out
}

/* ------------------------------------------------------------------ index -- */

function createAtlas() {
  const records = new Map()
  const stamps = new Map()
  const state = {
    phase: 'idle',
    done: 0,
    total: 0,
    error: '',
    updatedAt: 0,
    buildMs: 0,
  }
  let building = null

  function totals() {
    let items = 0
    let chars = 0
    for (const record of records.values()) {
      items += record.items.length
      for (const item of record.items) chars += item.text.length
    }
    return { sessions: records.size, items, chars }
  }

  function status() {
    const agg = totals()
    return {
      ...state,
      sessions: agg.sessions,
      items: agg.items,
      chars: agg.chars,
      root: path.join(dshHome(), 'sessions'),
    }
  }

  async function build(force) {
    if (building) return building
    building = (async () => {
      state.phase = 'indexing'
      state.error = ''
      state.done = 0
      const started = nowMs()
      const files = listSessionFiles(path.join(dshHome(), 'sessions'))
      state.total = files.length
      const seen = new Set()
      for (const entry of files) {
        seen.add(entry.id)
        const stamp = stamps.get(entry.id)
        const cached = records.get(entry.id)
        if (!force && cached && stamp && stamp.size === entry.size && stamp.mtime === entry.mtime) {
          state.done += 1
          continue
        }
        try {
          const record = await readSessionLog(entry.file, entry.id)
          stamps.set(entry.id, { size: entry.size, mtime: entry.mtime })
          if (record) records.set(entry.id, record)
          else records.delete(entry.id)
        } catch (error) {
          state.error = String((error && error.message) || error)
        }
        state.done += 1
        await tick()
      }
      for (const id of [...records.keys()]) {
        if (!seen.has(id)) {
          records.delete(id)
          stamps.delete(id)
        }
      }
      state.buildMs = nowMs() - started
      state.updatedAt = nowMs()
      state.phase = 'ready'
    })()
      .catch((error) => {
        state.phase = 'error'
        state.error = String((error && error.message) || error)
      })
      .finally(() => {
        building = null
      })
    return building
  }

  function makeSnippet(item, position, length) {
    const from = Math.max(0, position - SNIPPET_BEFORE)
    const to = Math.min(item.text.length, position + length + SNIPPET_AFTER)
    const prefix = from > 0 ? '…' : ''
    const suffix = to < item.text.length ? '…' : ''
    const body = item.text.slice(from, to)
    return {
      kind: item.k,
      seq: item.seq,
      time: item.t,
      text: prefix + body + suffix,
      start: prefix.length + (position - from),
      end: prefix.length + (position - from) + length,
    }
  }

  function recapEdits(record, needle, limit) {
    const seen = new Set()
    const out = []
    const matching = needle ? record.edits.filter((row) => row.p.toLowerCase().includes(needle)) : []
    const pool = matching.length ? matching : record.edits
    for (let index = pool.length - 1; index >= 0 && out.length < limit; index -= 1) {
      const row = pool[index]
      const key = row.p.replace(/\\/g, '/').toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ path: row.p, time: row.t, tool: row.tool })
    }
    return out
  }

  function recapRuns(record, limit) {
    const out = []
    const seen = new Set()
    for (let index = record.runs.length - 1; index >= 0 && out.length < limit; index -= 1) {
      const row = record.runs[index]
      const key = String(row.c || '').replace(/\s+/g, ' ').trim().toLowerCase()
      if (!key || seen.has(key)) continue
      seen.add(key)
      out.push({ command: row.c, time: row.t })
    }
    return out
  }

  function recapLines(record, needle, matched, limit) {
    // 注入的模板文本（<system-reminder> 等）对用户没有意义，宁可少说也不说这些。
    const clean = (list) => list.filter((item) => !/^<[a-z-]+>/i.test(item.text))
    const pool = clean(matched && matched.length ? matched : record.items)
    const source = pool.length ? pool : clean(record.items)
    // 人话优先：先说助手/用户说的话，工具调用（一串命令/参数）排在后面垫底。
    const rank = (item) => (item.k === 'a' ? 0 : item.k === 'u' ? 1 : 2)
    return source
      .slice()
      .sort((a, b) => rank(a) - rank(b) || b.t - a.t)
      .slice(0, limit)
      .map((item) => ({
        kind: item.k,
        seq: item.seq,
        time: item.t,
        text: item.text.slice(0, MAX_RECAP_ITEM_CHARS),
      }))
  }

  function describe(record, needle, matched) {
    return {
      activityAt: record.activityAt || record.lastAt,
      edits: recapEdits(record, needle, MAX_EDITS_PER_HIT),
      runs: recapRuns(record, MAX_RUNS_PER_HIT),
      recap: recapLines(record, needle, matched, MAX_RECAP_ITEMS),
    }
  }

  function recent(limit) {
    const rows = [...records.values()]
    rows.sort((a, b) => (b.activityAt || b.lastAt) - (a.activityAt || a.lastAt))
    return rows.slice(0, limit).map((record) => ({
      id: record.id,
      title: record.title,
      cwd: record.cwd,
      createdAt: record.createdAt,
      lastAt: record.lastAt,
      count: record.items.length,
      snippets: [],
      ...describe(record, '', null),
    }))
  }

  function search(rawQuery, limit, sort) {
    const query = String(rawQuery ?? '').trim()
    const recentFirst = sort === 'recent'
    if (!query) {
      const rows = recent(Math.max(limit, 1))
      return { query, hits: rows, total: rows.length, truncated: false }
    }
    const needle = query.toLowerCase()
    const hits = []
    for (const record of records.values()) {
      const snippets = []
      const matched = []
      let count = 0
      for (const item of record.items) {
        const haystack = item.text.toLowerCase()
        let cursor = 0
        let perItem = 0
        while (perItem < MAX_MATCHES_PER_ITEM) {
          const found = haystack.indexOf(needle, cursor)
          if (found < 0) break
          if (snippets.length < MAX_SNIPPETS_PER_HIT) snippets.push(makeSnippet(item, found, needle.length))
          perItem += 1
          cursor = found + needle.length
        }
        if (perItem) matched.push(item)
        count += perItem
      }
      if (!count) continue
      hits.push({
        id: record.id,
        title: record.title,
        cwd: record.cwd,
        createdAt: record.createdAt,
        lastAt: record.lastAt,
        count,
        snippets,
        ...describe(record, needle, matched),
      })
    }
    if (recentFirst) hits.sort((a, b) => b.activityAt - a.activityAt)
    else hits.sort((a, b) => b.count - a.count || b.activityAt - a.activityAt)
    const total = hits.length
    return { query, hits: hits.slice(0, limit), total, truncated: total > limit }
  }

  return { build, search, status }
}

/* ------------------------------------------------------------------ http --- */

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

/* ---------------------------------------------------------------- plugin --- */

export function apply(ctx) {
  const atlas = createAtlas()
  let warmed = false

  const allowed = (req) => {
    try {
      const connection = ctx.connection
      if (connection && typeof connection.requestRejection === 'function') {
        return connection.requestRejection(req) === undefined
      }
    } catch {
      /* connection service absent: local-only route, stay permissive */
    }
    return true
  }

  const handler = async (req, res) => {
    if (!allowed(req)) {
      sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
      return
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const leaf = url.pathname.slice(ROUTE_PATH.length).replace(/^\/+/, '') || 'status'
    const started = nowMs()
    try {
      if (leaf === 'status') {
        sendJson(res, 200, { ok: true, data: atlas.status() })
        return
      }
      if (leaf === 'refresh' && req.method === 'POST') {
        await atlas.build(true)
        sendJson(res, 200, { ok: true, data: atlas.status() })
        return
      }
      if (leaf === 'search' && req.method === 'POST') {
        const body = await readJsonBody(req)
        const limit = clampInt(body.limit, 1, 100, 30)
        const sort = body.sort === 'recent' ? 'recent' : 'relevant'
        const phase = atlas.status().phase
        if (phase !== 'ready') {
          // Never hold the request for a cold full-library scan: answer from
          // whatever is already indexed and let the Client poll progress.
          atlas.build(false).catch(() => {})
          const partial = atlas.search(body.query, limit, sort)
          sendJson(res, 200, {
            ok: true,
            data: {
              query: partial.query,
              hits: partial.hits,
              total: partial.total,
              truncated: partial.truncated,
              status: atlas.status(),
              indexing: true,
              tookMs: nowMs() - started,
            },
          })
          return
        }
        await atlas.build(false)
        const found = atlas.search(body.query, limit, sort)
        sendJson(res, 200, {
          ok: true,
          data: {
            query: found.query,
            hits: found.hits,
            total: found.total,
            truncated: found.truncated,
            status: atlas.status(),
            tookMs: nowMs() - started,
          },
        })
        return
      }
      sendJson(res, 404, { ok: false, error: { code: 'not_found', message: leaf } })
    } catch (error) {
      sendJson(res, 500, {
        ok: false,
        error: { code: 'atlas_failed', message: String((error && error.message) || error) },
      })
    }
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: ROUTE_PATH, handler }),
    'session-atlas routes',
  )

  // Warm the index shortly after boot so the first palette open is instant.
  ctx.effect(() => {
    const timer = setTimeout(() => {
      if (warmed) return
      warmed = true
      atlas.build(false).catch(() => {})
    }, 1500)
    return () => clearTimeout(timer)
  }, 'session-atlas warmup')
}
