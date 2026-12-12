/**
 * Deepy 会话回收站辅助进程。
 *
 * 浏览器里的插件不能直接删文件，DSH 宿主插件又不热重载，所以需要一个独立小进程：
 *   GET  http://127.0.0.1:18768/ping
 *   POST http://127.0.0.1:18768/delete  {"sessionId":"session-..."}
 * 它只负责把会话日志目录和头部文件送进 Windows 回收站，并清掉投影缓存；
 * 侧边栏那一行由浏览器端插件调用 DSH 自带的归档接口移除。
 *
 * 常驻运行：DSH 启动时宿主插件会拉起它，已经有一个实例时新实例直接退出。
 * 手动启动：node helper.cjs
 */
const http = require('node:http')
const { execFile } = require('node:child_process')
const { existsSync, readdirSync, rmSync, statSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const PORT = 18768
const HOST = '127.0.0.1'
const MAX_BODY = 1_000_000

const dshRoot = () => path.join(os.homedir(), '.dsh')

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

function recyclePaths(paths) {
  return new Promise((resolve, reject) => {
    if (paths.length === 0) {
      resolve(0)
      return
    }
    const quote = (value) => "'" + String(value).replace(/'/g, "''") + "'"
    const script = [
      'Add-Type -AssemblyName Microsoft.VisualBasic',
      'foreach ($p in @(' + paths.map(quote).join(', ') + ')) {',
      '  if (-not (Test-Path -LiteralPath $p)) { continue }',
      '  if (Test-Path -LiteralPath $p -PathType Container) {',
      '    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
      '  } else {',
      '    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
      '  }',
      '}',
    ].join('\n')
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 20000,
    }, (error) => {
      if (error) reject(error)
      else resolve(paths.length)
    })
  })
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
    json(response, 200, { ok: true, app: 'deepy-session-purger-helper', recycle: true })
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
      recycled = await recyclePaths([...entries.dirs, ...entries.headers])
    } catch (error) {
      json(response, 500, { ok: false, error: 'recycle-failed', detail: String(error?.message ?? error) })
      return
    }
    const cache = path.join(dshRoot(), 'storages', 'session_projcache', 'sessions', sessionId + '.json')
    try {
      if (existsSync(cache)) rmSync(cache, { force: true })
    } catch {
      // 忽略
    }
    json(response, 200, { ok: true, sessionId, recycled })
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
