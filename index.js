/**
 * Deepy 彻底删除会话：Host 半边。
 *
 * 浏览器的侧边栏没有真正的删除接口，只有归档。这里在 DSH 进程里做两件事：
 *   1) 把会话的持久化日志和头部文件直接删掉（不进回收站），顺带删投影缓存
 *   2) 把会话从工作区的 sessionIds 里摘掉，列表里那一行才会消失
 *
 * 对外只有一个本机端点，供浏览器端插件调用：
 *   POST http://127.0.0.1:18767/delete  {"sessionId":"session-..."}
 *   GET  http://127.0.0.1:18767/ping
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PORT = 18767
const HOST = '127.0.0.1'
const HELPER_PORT = 18768
const HELPER_PATH = fileURLToPath(new URL('./helper.cjs', import.meta.url))

function dshRoot() {
  return join(homedir(), '.dsh')
}

/** 长期记忆数据库路径，与 dsh-long-term-memory 插件保持一致。 */
function longTermMemoryDbPath() {
  return join(process.env.DSH_HOME || dshRoot(), 'long-term-memory', 'memory.db')
}

/** 删除该会话写入长期记忆数据库的记录；全局记忆（session_id 为空）保留。 */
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

/** 在 .dsh/sessions 下找某个会话的目录和头部文件（工作区目录名是编码过的，逐个看）。 */
function findSessionEntries(sessionId) {
  const root = join(dshRoot(), 'sessions')
  const found = { dirs: [], headers: [] }
  if (existsSync(root)) {
    for (const workspaceDir of readdirSync(root)) {
      const base = join(root, workspaceDir)
      try {
        if (!statSync(base).isDirectory()) continue
      } catch {
        continue
      }
      const sessionDir = join(base, sessionId)
      if (existsSync(sessionDir)) found.dirs.push(sessionDir)
      const header = join(base, sessionId + '.json')
      if (existsSync(header)) found.headers.push(header)
    }
  }
  // 旧版宿主删过的会话会留在 .dsh/_deleted_sessions_backup/<日期>/，一起清掉
  const backupRoot = join(dshRoot(), '_deleted_sessions_backup')
  if (existsSync(backupRoot)) {
    for (const dayDir of readdirSync(backupRoot)) {
      const base = join(backupRoot, dayDir)
      try {
        if (!statSync(base).isDirectory()) continue
      } catch {
        continue
      }
      const sessionDir = join(base, sessionId)
      if (existsSync(sessionDir)) found.dirs.push(sessionDir)
      const header = join(base, sessionId + '.json')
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
      if (size > 1_000_000) {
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

function ensureServer(ctx) {
  if (globalThis.__deepySessionPurger) return globalThis.__deepySessionPurger
  const server = createServer(async (request, response) => {
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      })
      response.end()
      return
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/ping') {
      let memory = false
      try {
        memory = Boolean(ctx?.tools?.get?.('memory_remember')) || existsSync(longTermMemoryDbPath())
      } catch {
        memory = existsSync(longTermMemoryDbPath())
      }
      json(response, 200, { ok: true, app: 'deepy-session-purger', recycle: true, direct: true, memory })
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
      let running = false
      try {
        running = ctx?.agents?.get?.(sessionId)?.status === 'running'
      } catch {
        running = false
      }
      if (running) {
        json(response, 409, { ok: false, error: 'session-running' })
        return
      }
      // 先把日志直接删掉，成功后再从工作区摘掉这条会话；
      // 反过来做的话，删除失败会留下「行没了、文件还在」。
      const entries = findSessionEntries(sessionId)
      let recycled = 0
      try {
        recycled = removePaths([...entries.dirs, ...entries.headers])
      } catch (error) {
        json(response, 500, { ok: false, error: 'delete-failed', detail: String(error?.message ?? error) })
        return
      }
      // 侧边栏的行就是按工作区的 sessionIds 画的，摘掉后刷新一次就消失。
      let detached = 0
      try {
        const workspaces = ctx?.workspaceRegistry?.list?.() ?? []
        for (const workspace of workspaces) {
          try {
            if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) {
              await workspace.detachSession(sessionId)
              detached += 1
            }
          } catch {
            // 单个工作区失败不影响其它
          }
        }
      } catch {
        detached = 0
      }
      // 投影缓存是可再生的，直接删掉
      const cache = join(dshRoot(), 'storages', 'session_projcache', 'sessions', sessionId + '.json')
      try {
        if (existsSync(cache)) rmSync(cache, { force: true })
      } catch {
        // 缓存清不掉不影响主流程
      }
      // 如果安装了 dsh-long-term-memory，同步删除该会话的记忆记录。
      const memories = purgeLongTermMemory(sessionId)
      json(response, 200, { ok: true, sessionId, detached, recycled, memories })
      return
    }
    json(response, 404, { ok: false, error: 'not-found' })
  })
  server.on('error', () => {
    globalThis.__deepySessionPurger = null
  })
  server.listen(PORT, HOST)
  server.unref?.()
  globalThis.__deepySessionPurger = server
  return server
}

/**
 * 启动清理：归档列表里那些日志文件已经不在的会话，取消归档。
 * 这样用「删除」留下过的灰行（已归档但文件已被删）不会一直挂着。
 */
async function pruneStaleArchives(ctx) {
  try {
    const archived = ctx?.workspaceRegistry?.archivedSessionIds
    if (!Array.isArray(archived) || archived.length === 0) return
    for (const sessionId of archived) {
      const entries = findSessionEntries(sessionId)
      if (entries.dirs.length > 0 || entries.headers.length > 0) continue
      try {
        await ctx.workspaceRegistry.unarchiveSession(sessionId)
      } catch {
        // 单个失败不影响其它
      }
    }
  } catch {
    // 记不住就算了
  }
}

/** 删除辅助进程是否在跑。 */
async function helperAlive() {
  try {
    const response = await fetch('http://127.0.0.1:' + HELPER_PORT + '/ping', {
      signal: AbortSignal.timeout(1500),
    })
    return response.ok
  } catch {
    return false
  }
}

/** 确保辅助进程在跑；已经有一个实例就不重复拉起。 */
async function ensureHelper() {
  if (await helperAlive()) return
  try {
    const child = spawn(process.execPath, [HELPER_PATH], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    child.unref()
  } catch {
    // 拉不起来就由宿主自己直接删
  }
}

/** Host 插件入口。 */
export const inject = ['workspaceRegistry', 'agents', 'tools']

export function apply(ctx) {
  ensureServer(ctx)
  void ensureHelper()
  void pruneStaleArchives(ctx)
}
