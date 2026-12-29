/**
 * Deepy 彻底删除会话：Client 半边。
 *
 * 右键会话行 → 「彻底删除会话」→ 确认：
 *   1) 直接把这一行从会话列表里标记移除（handleSessionRemoved），再删日志
 *   2) 日志由独立辅助进程 127.0.0.1:18768 直接删除（不进回收站），
 *      然后让 Host 插件 127.0.0.1:18767 把会话从工作区摘掉
 *   3) 删的是当前正在看的会话时，自动切到新会话界面
 */
window.__ModuleLoader__.load({
  id: '@local/deepy-session-purger',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'deepy.purge'
    const HELPER_DELETE = 'http://127.0.0.1:18768/delete'
    const HELPER_PING = 'http://127.0.0.1:18768/ping'
    const HOST_DELETE = 'http://127.0.0.1:18767/delete'
    const HOST_PING = 'http://127.0.0.1:18767/ping'

    /** 右键菜单里的垃圾桶图标。 */
    function PurgeTrashIcon() {
      return h('svg', {
        viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('path', { d: 'M4 7h16' }),
      h('path', { d: 'M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2' }),
      h('path', { d: 'M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12' }),
      h('path', { d: 'M10 11v6' }),
      h('path', { d: 'M14 11v6' }))
    }

    const LOCALES = {
      zh: {
        menu: '彻底删除会话',
        menuRunning: '彻底删除会话（运行中不可删）',
        confirm: '确定要彻底删除这个会话吗？\n\n会话会先从侧边栏移除，再把日志直接删掉（不进回收站，无法恢复）。如果删除失败，刷新后它可能会重新出现。',
        confirmMemory: '确定要彻底删除这个会话吗？\n\n会话会先从侧边栏移除，再把日志直接删掉（不进回收站，无法恢复）；同时会删除这个会话对应的长期记忆。如果删除失败，刷新后它可能会重新出现。',
        done: '已彻底删除，日志已永久删除',
        doneEmpty: '已彻底删除（没有找到可清理的日志文件）',
        doneBackup: '已删除，日志被旧宿主移进了 .dsh 的备份目录',
        archivedOnly: '会话已从列表移除，但日志没删干净；刷新后它可能会重新出现',
        failed: '删除失败：日志没能删除',
        archiveFailed: '删除失败：会话没能从列表移除',
        running: '会话正在运行，先停止再删除',
      },
      en: {
        menu: 'Delete session forever',
        menuRunning: 'Delete session (running)',
        confirm: 'Delete this session forever?\n\nIt leaves the sidebar immediately, then its log is deleted directly (not to the Recycle Bin, cannot be restored). If cleanup fails, the row may reappear after a refresh.',
        confirmMemory: 'Delete this session forever?\n\nIt leaves the sidebar immediately, then its log is deleted directly (not to the Recycle Bin, cannot be restored). Its long-term memory records are also deleted. If cleanup fails, the row may reappear after a refresh.',
        done: 'Deleted; the log is permanently removed',
        doneEmpty: 'Deleted (no session log files were found to clean up)',
        doneBackup: 'Deleted; the log was moved to the .dsh backup folder by the old host',
        archivedOnly: 'Session removed from the list, but the log was not fully cleaned up; the row may reappear after a refresh',
        failed: 'Delete failed: the log could not be removed',
        archiveFailed: 'Delete failed: the session could not be removed from the list',
        running: 'The session is running; stop it first',
      },
    }

    async function fetchJson(url, options) {
      const response = await fetch(url, options)
      if (!response.ok) throw new Error('http ' + response.status)
      return response.json().catch(() => ({}))
    }

    async function helperAlive() {
      try {
        const data = await fetchJson(HELPER_PING, { cache: 'no-store' })
        return data && data.ok === true
      } catch {
        return false
      }
    }

    /** 宿主或辅助进程是否检测到长期记忆插件/数据库。 */
    async function memoryPresent() {
      for (const url of [HOST_PING, HELPER_PING]) {
        try {
          const data = await fetchJson(url, { cache: 'no-store' })
          if (data && data.memory === true) return true
        } catch {
          // 探测失败就继续试另一个端点
        }
      }
      return false
    }

    /** 宿主是不是「会 detach 的新版」：新版 /ping 带 recycle:true 或 direct:true。 */
    async function hostIsCurrent() {
      try {
        const response = await fetch(HOST_PING, { cache: 'no-store' })
        if (!response.ok) return false
        const data = await response.json().catch(() => ({}))
        return data?.recycle === true || data?.direct === true
      } catch {
        return false
      }
    }

    async function hostDelete(sessionId) {
      const response = await fetch(HOST_DELETE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      })
      if (response.status === 409) return { ok: false, recycled: 0, via: 'running' }
      if (!response.ok) throw new Error('host http ' + response.status)
      const data = await response.json().catch(() => ({}))
      return { ok: data?.ok === true, recycled: data?.recycled ?? 0, via: 'host-delete' }
    }

    /** 让辅助进程直接删日志（不进回收站）。 */
    async function helperDelete(sessionId) {
      try {
        const data = await fetchJson(HELPER_DELETE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        })
        return { ok: data?.ok === true, recycled: data?.recycled ?? 0, via: 'helper' }
      } catch {
        return { ok: false, recycled: 0, via: 'helper' }
      }
    }

    async function disposeLog(sessionId) {
      // 旧宿主只会把文件挪进备份目录，不碰工作区引用，所以这里只走辅助进程直接删
      if (await helperAlive()) return await helperDelete(sessionId)
      return { ok: false, recycled: 0, via: 'none' }
    }

    /** 这条会话现在是不是正显示在主视图里。 */
    function isViewingSession(ctx, sessionId) {
      try {
        const row = ctx.sessions.list.getSnapshot().byId[sessionId]
        return !!row && ((row.retainedBy && row.retainedBy.mainView) || 0) > 0
      } catch {
        return false
      }
    }

    /** 当前会话被删后，切到新会话界面，别停在已经删掉的会话里。 */
    function leaveCurrentSession(ctx) {
      try {
        ctx.uiWorkspace.startSession()
      } catch {
        // 切不过去不影响删除结果
      }
    }

    async function purgeSession(ctx, sessionId, t, notify) {
      if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        const hasMemory = await memoryPresent()
        if (!window.confirm(t(hasMemory ? 'confirmMemory' : 'confirm'))) return
      }
      // 删除前先记住：这条会话是不是正显示在主视图里
      const wasCurrent = isViewingSession(ctx, sessionId)
      // 1) 先把这一行从会话列表里移除：点了就有反馈，不用等磁盘操作
      let removed = false
      try {
        if (typeof ctx.sessions.handleSessionRemoved === 'function') {
          ctx.sessions.handleSessionRemoved(sessionId)
          removed = true
        }
      } catch (error) {
        removed = false
      }
      // 兜底：拿不到列表操作能力时才退回归档
      if (!removed) {
        try {
          await ctx.workspaces.archiveSession(sessionId, { stopActivity: true })
          removed = true
        } catch (error) {
          removed = false
        }
      }
      if (!removed) {
        notify(t('archiveFailed'), false)
        return
      }
      // 删的是当前正在看的会话：删完离开它，切到新会话
      const finish = (text, success) => {
        notify(text, success)
        if (wasCurrent) leaveCurrentSession(ctx)
      }
      // 2) 新版宿主：先让辅助进程把日志直接删掉（不进回收站），再让宿主
      //    把会话从工作区摘掉。宿主再找文件时已经没有了，不会再动回收站。
      if (await hostIsCurrent()) {
        if (await helperAlive()) {
          const deletion = await helperDelete(sessionId)
          if (!deletion.ok) {
            finish(t('failed'), false)
            return
          }
          try {
            const result = await hostDelete(sessionId)
            if (result.ok) {
              finish(deletion.recycled > 0 ? t('done') : t('doneEmpty'), true)
              return
            }
            if (result.via === 'running') {
              finish(t('running'), false)
              return
            }
          } catch {
            // 宿主没摘干净，但文件已经删了
          }
          finish(t('archivedOnly'), false)
          return
        }
        // 辅助进程不在：新版宿主自己会直接删 + 摘掉
        try {
          const result = await hostDelete(sessionId)
          if (result.ok) {
            finish(result.recycled > 0 ? t('done') : t('doneEmpty'), true)
            return
          }
          if (result.via === 'running') {
            finish(t('running'), false)
            return
          }
        } catch {
          // 落到下面提示
        }
        finish(t('archivedOnly'), false)
        return
      }
      // 3) 旧宿主：先让宿主把这条会话归档隐藏（否则列表过一会会从
      //    workspace 的 sessionIds 同步回来），再让辅助进程把日志直接删掉
      let hidden = false
      try {
        await ctx.workspaces.archiveSession(sessionId, { stopActivity: true })
        hidden = true
      } catch {
        hidden = false
      }
      const disposal = await disposeLog(sessionId)
      if (!disposal.ok) {
        finish(hidden ? t('archivedOnly') : t('failed'), false)
        return
      }
      if (disposal.via === 'helper') finish(disposal.recycled > 0 ? t('done') : t('doneEmpty'), true)
      else finish(t('doneBackup'), true)
    }

    return {
      inject: ['contextMenus', 'locale', 'slots', 'sessions', 'workspaces', 'uiWorkspace'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, LOCALES), 'deepy-session-purger: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('contextMenu.icon', function* () {
          yield ctx.slots.register({ name: 'contextMenu.icon', key: 'deepy.purge.trash' }, PurgeTrashIcon)
        })
        ctx.effect(() => ctx.contextMenus.register({
          id: 'deepy.purge.session',
          target: 'session',
          order: 900,
          observe: () => [ctx.sessions.list, ctx.locale],
          resolve: (target) => {
            const row = ctx.sessions.list.getSnapshot().byId[target.sessionId]
            const running = row ? row.running === true : false
            return [{
              id: 'purge',
              label: running ? t('menuRunning') : t('menu'),
              icon: { key: 'deepy.purge.trash' },
              danger: true,
              separatorBefore: true,
              disabled: running,
              run: () => {
                void purgeSession(ctx, target.sessionId, t, (text, success) => {
                  ctx.contextMenus.notify(text, success)
                })
              },
            }]
          },
        }), 'deepy-session-purger: session menu')
      },
    }
  },
})
