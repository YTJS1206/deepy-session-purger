/**
 * Deepy 会话删除辅助进程。
 *
 * 浏览器里的插件不能直接删文件，DSH 宿主插件又不热重载，所以需要一个独立小进程：
 *   GET  http://127.0.0.1:18768/ping
 *   POST http://127.0.0.1:18768/delete  {"sessionId":"session-..."}
 * 它负责直接删除会话日志目录和头部文件（不进回收站），并清掉投影缓存；
 * 侧边栏那一行由浏览器端插件调用 DSH 自带的移除接口移除。
 *
 * 常驻运行：DSH 启动时宿主插件会拉起它，已经有一个实例时新实例直接退出。
 * 手动启动：node helper.cjs
 */
const http = require('node:http')
const { existsSync, readdirSync, rmSync, statSync } = require('node:fs')
const { DatabaseSync } = require('node:sqlite')
const os = require('node:os')
const path = require('node:path')

const PORT = 18768
const HOST = '127.0.0.1'
const MAX_BODY = 1_000_000

const dshRoot = () => path.join(os.homedir(), '.dsh')

function longTermMemoryDbPath() {
  return path.join(process.env.DSH_HOME || dshRoot(), 'long-term-memory', 'memory.db')
}

/** 同步删除该会话的长期记忆记录，保留全局记忆（session_id 为空）。 */
function purgeLongTermMemory(sessionId) {
  const dbPath = longTermMemoryDbPath()
  if (!existsSync(dbPath)) return 0
  let db
  try {
    db = new DatabaseSync(dbPath)
    const result = db.prepare('DELETE FROM memories WHERE session_id = ?').run(sessionId)
    return Number(result.changes || 0)
  } catch {
    return 0
  } finally {
    try { db?.close() } catch { /* already closed */ }
  }
}

function findSessionEntries(sessionId) {
  const root = path.join(dshRoot(), 'sessions')
  const found = { dirs: [], headers: [] }
  if (existsSync(root)) {
    for (const workspaceDir of readdirSync(root)) {
      const base = path.join(root, workspaceDir)
      try {
        if (!statSync(base).isDirectory()) continue
      } catch {
        continue
      }
      const sessionDir = path.join(base, sessionId)
      if (existsSync(sessionDir)) found.dirs.push(sessionDir)
      const header = path.join(base, sessionId + '.json')
      if (existsSync(header)) found.headers.push(header)
    }
  }
  // 旧版宿主删过的会话会留在 .dsh/_deleted_sessions_backup/<日期>/，一起清掉
  const backupRoot = path.join(dshRoot(), '_deleted_sessions_backup')
  if (existsSync(backupRoot)) {
    for (const dayDir of readdirSync(backupRoot)) {
      const base = path.join(backupRoot, dayDir)
      try {
        if (!statSync(base).isDirectory()) continue
      } catch {
        continue
      }
      const sessionDir = path.join(base, sessionId)
      if (existsSync(sessionDir)) found.dirs.push(sessionDir)
      const header = path.join(base, sessionId + '.json')
      if (existsSync(header)) found.headers.push(header)
    }
  }
  return found
}

/** 直接删除这些路径（目录递归删掉），不进回收站。返回实际删掉的条目数。 */
function removePaths(paths) {
  let removed = 0
  for (const target of paths) {
    if (!existsSync(target)) continue
    rmSync(target, { recursive: true, force: true })
    removed += 1
  }
  return removed
}

function json(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'content-length': body.length,
  })
  response.end(body)
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

const server = http.createServer(async (request, response) => {
  if (request.method === 'OPTIONS') {
    response.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    })
    response.end()
    return
  }
  const url = new URL(request.url || '/', 'http://127.0.0.1')
  if (request.method === 'GET' && url.pathname === '/ping') {
    json(response, 200, {
      ok: true,
      app: 'deepy-session-purger-helper',
      recycle: false,
      direct: true,
      memory: existsSync(longTermMemoryDbPath()),
    })
    return
  }
  if (request.method === 'POST' && url.pathname === '/delete') {
    let payload
    try {
      payload = JSON.parse(await readBody(request))
    } catch {
      json(response, 400, { ok: false, error: 'invalid-json' })
      return
    }
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
    if (!/^session-[0-9a-f-]{8,}$/.test(sessionId)) {
      json(response, 400, { ok: false, error: 'invalid-session-id' })
      return
    }
    const entries = findSessionEntries(sessionId)
    let recycled = 0
    try {
      recycled = removePaths([...entries.dirs, ...entries.headers])
    } catch (error) {
      json(response, 500, { ok: false, error: 'delete-failed', detail: String(error?.message ?? error) })
      return
    }
    const cache = path.join(dshRoot(), 'storages', 'session_projcache', 'sessions', sessionId + '.json')
    try {
      if (existsSync(cache)) rmSync(cache, { force: true })
    } catch {
      // 忽略
    }
    const memories = purgeLongTermMemory(sessionId)
    json(response, 200, { ok: true, sessionId, recycled, memories })
    return
  }
  json(response, 404, { ok: false, error: 'not-found' })
})

server.on('error', (error) => {
  // 端口已被占用：说明已经有一个 helper 在跑，新实例安静退出。
  if (error && error.code === 'EADDRINUSE') process.exit(0)
  process.exit(1)
})
server.listen(PORT, HOST)
