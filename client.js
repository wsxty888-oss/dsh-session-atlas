window.__ModuleLoader__.load({
  id: '@local/dsh-session-atlas',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useSyncExternalStore } = React

    const ZH = (() => {
      try {
        return (navigator.language || 'zh').toLowerCase().startsWith('zh')
      } catch {
        return true
      }
    })()

    const T = ZH
      ? {
          trigger: '会话检索',
          triggerHint: '在所有历史会话里搜索关键词（Ctrl+K）',
          placeholder: '搜索以前聊过什么：关键词，比如 摄像头 / worker.js / 官网',
          searching: '搜索中…',
          indexing: '正在建立索引',
          empty: '没有找到匹配的会话',
          emptyHint: '换个关键词试试，或者只输入一部分，比如「摄像」。',
          recentTitle: '最近的会话',
          matches: '处匹配',
          hint: '↑↓ 选择 · Enter 打开会话 · Esc 关闭',
          close: '关闭',
          navUnavailable: '无法自动跳转，请从左侧会话列表里打开',
          failed: '搜索失败',
          unitSessions: '个会话',
          unitItems: '条记录',
          sortRelevant: '按相关',
          sortRecent: '按最近',
          truncated: '仅显示前 40 个',
          indexFailed: '索引建立失败',
          retry: '重试',
          kbd: 'Ctrl K',
          indexingTip: '正在读取历史会话，完成前只能看到部分结果',
          editsLabel: '动过的文件',
          runsLabel: '跑过的命令',
          recapLabel: '当时在说',
          untitled: '未命名会话',
        }
      : {
          trigger: 'Session search',
          triggerHint: 'Search every past session (Ctrl+K)',
          placeholder: 'Search what you did before: camera, worker.js, landing page…',
          searching: 'Searching…',
          indexing: 'Indexing sessions',
          empty: 'No matching session',
          emptyHint: 'Try a shorter keyword.',
          recentTitle: 'Recent sessions',
          matches: 'matches',
          hint: '↑↓ select · Enter open · Esc close',
          close: 'Close',
          navUnavailable: 'Cannot navigate automatically — open it from the session list',
          failed: 'Search failed',
          unitSessions: 'sessions',
          unitItems: 'entries',
          sortRelevant: 'Relevance',
          sortRecent: 'Recent',
          truncated: 'top 40 only',
          indexFailed: 'Indexing failed',
          retry: 'Retry',
          kbd: 'Ctrl K',
          indexingTip: 'Reading past sessions — results are partial until it finishes',
          editsLabel: 'files touched',
          runsLabel: 'commands run',
          recapLabel: 'said',
          untitled: 'Untitled session',
        }

    /* ------------------------------------------------------------ store --- */

    const state = {
      open: false,
      query: '',
      hits: [],
      status: null,
      loading: false,
      error: '',
      notice: '',
      truncated: false,
      sort: 'relevant',
      active: 0,
      hover: -1,
    }
    const listeners = new Set()
    let snapshot = 0

    function emit() {
      snapshot += 1
      for (const listener of [...listeners]) {
        try {
          listener()
        } catch (error) {
          console.error('[session-atlas]', error)
        }
      }
    }

    function subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }

    function useStore() {
      useSyncExternalStore(subscribe, () => snapshot)
      return state
    }

    /* --------------------------------------------------------------- api --- */

    const apiUrl = (leaf) => new URL('session-atlas/api/' + leaf, document.baseURI).href
    let searchToken = 0
    let searchTimer = null
    let lastFocus = null
    let nav = null
    let lastPhase = ''

    async function fetchStatus() {
      try {
        const response = await fetch(apiUrl('status'), { cache: 'no-store' })
        const payload = await response.json()
        if (payload && payload.ok) {
          const phase = payload.data && payload.data.phase
          state.status = payload.data
          emit()
          if (phase === 'ready' && lastPhase && lastPhase !== 'ready' && state.open) {
            lastPhase = phase
            runSearch(state.query)
          } else {
            lastPhase = phase || ''
          }
        }
      } catch {
        /* keep the last known status */
      }
    }

    async function runSearch(rawQuery) {
      const token = (searchToken += 1)
      state.loading = true
      state.error = ''
      emit()
      try {
        const response = await fetch(apiUrl('search'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: rawQuery, limit: 40, sort: state.sort }),
        })
        const payload = await response.json()
        if (token !== searchToken) return
        if (!payload || !payload.ok) {
          throw new Error((payload && payload.error && payload.error.message) || 'search failed')
        }
        state.hits = payload.data.hits || []
        state.truncated = Boolean(payload.data.truncated)
        state.status = payload.data.status || state.status
        state.loading = false
        state.active = 0
        emit()
      } catch (error) {
        if (token !== searchToken) return
        state.loading = false
        state.error = String((error && error.message) || error)
        emit()
      }
    }

    async function rebuildIndex() {
      try {
        await fetch(apiUrl('refresh'), { method: 'POST', cache: 'no-store' })
      } catch {
        /* the next status poll reports the failure */
      }
      fetchStatus()
    }

    function openPalette() {
      if (state.open) return
      try {
        lastFocus = document.activeElement
      } catch {
        lastFocus = null
      }
      state.open = true
      state.notice = ''
      emit()
      fetchStatus()
      runSearch(state.query)
    }

    function scheduleSearch() {
      if (searchTimer) clearTimeout(searchTimer)
      searchTimer = setTimeout(() => {
        searchTimer = null
        if (state.open) runSearch(state.query)
      }, 220)
    }

    function closePalette() {
      if (!state.open) return
      state.open = false
      state.active = 0
      state.hover = -1
      emit()
      try {
        if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus()
      } catch {
        /* the trigger may have been unmounted with its session */
      }
      lastFocus = null
    }

    function openSession(id) {
      if (!id) return
      state.notice = ''
      try {
        if (nav && typeof nav.openSession === 'function') {
          nav.openSession(id)
          closePalette()
          return
        }
      } catch (error) {
        console.error('[session-atlas] openSession failed', error)
      }
      state.notice = T.navUnavailable
      emit()
    }

    /* ------------------------------------------------------------ format --- */

    function fmtTime(ms) {
      if (!ms) return ''
      const diff = Date.now() - ms
      if (diff < 60 * 1000) return ZH ? '刚刚' : 'just now'
      if (diff < 60 * 60 * 1000) return Math.round(diff / 60000) + (ZH ? ' 分钟前' : ' min ago')
      if (diff < 24 * 60 * 60 * 1000) return Math.round(diff / 3600000) + (ZH ? ' 小时前' : ' h ago')
      if (diff < 7 * 24 * 60 * 60 * 1000) return Math.round(diff / 86400000) + (ZH ? ' 天前' : ' d ago')
      const date = new Date(ms)
      const pad = (value) => String(value).padStart(2, '0')
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    }

    function shortCwd(cwd) {
      if (!cwd) return ''
      const parts = String(cwd).replace(/\\/g, '/').split('/').filter(Boolean)
      return parts.slice(-2).join('/')
    }

    const KIND_LABEL = { u: ZH ? '你问' : 'you', a: ZH ? '回答' : 'reply', t: ZH ? '操作' : 'tool' }

    /* ------------------------------------------------------------ styles --- */

    const token = {
      bgBase: 'var(--dsw-alias-bg-base)',
      layer1: 'var(--dsw-alias-bg-layer-1)',
      layer2: 'var(--dsw-alias-bg-layer-2)',
      overlay: 'var(--dsw-alias-bg-overlay)',
      border1: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      brand: 'var(--dsw-alias-brand-primary)',
      label1: 'var(--dsw-alias-label-primary)',
      label2: 'var(--dsw-alias-label-secondary)',
      error: 'var(--dsw-alias-state-error-primary)',
    }

    const triggerStyle = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      height: 28,
      padding: '0 9px',
      marginRight: 8,
      border: '1px solid ' + token.border1,
      borderRadius: 8,
      background: 'transparent',
      color: token.label2,
      font: 'inherit',
      fontSize: 12.5,
      lineHeight: 1,
      cursor: 'pointer',
      flex: '0 0 auto',
      transition: 'background 120ms ease, color 120ms ease, border-color 120ms ease',
    }

    const kbdStyle = {
      fontSize: 10.5,
      lineHeight: 1,
      padding: '2px 4px',
      borderRadius: 4,
      border: '1px solid ' + token.border1,
      color: token.label2,
      opacity: 0.8,
    }

    const sortButtonStyle = {
      border: '1px solid ' + token.border1,
      background: 'transparent',
      color: token.label2,
      fontSize: 11,
      lineHeight: 1,
      padding: '2px 6px',
      borderRadius: 5,
      cursor: 'pointer',
      font: 'inherit',
    }

    const backdropStyle = {
      position: 'fixed',
      inset: 0,
      zIndex: 900,
      display: 'flex',
      alignItems: 'flex-start',
      justifyContent: 'center',
      padding: '9vh 16px 16px',
      background: 'rgba(0, 0, 0, 0.45)',
      pointerEvents: 'auto',
      fontFamily: 'inherit',
    }

    const panelStyle = {
      width: 'min(780px, 94vw)',
      maxHeight: '76vh',
      display: 'flex',
      flexDirection: 'column',
      background: token.bgBase,
      color: token.label1,
      border: '1px solid ' + token.border2,
      borderRadius: 14,
      overflow: 'hidden',
      boxShadow: '0 18px 48px rgba(0, 0, 0, 0.28)',
      fontSize: 13.5,
    }

    const inputRowStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: 10,
      padding: '0 14px',
      height: 54,
      borderBottom: '1px solid ' + token.border1,
      flex: '0 0 auto',
    }

    const inputStyle = {
      flex: 1,
      height: '100%',
      border: 'none',
      outline: 'none',
      background: 'transparent',
      color: token.label1,
      font: 'inherit',
      fontSize: 15,
    }

    const closeStyle = {
      border: 'none',
      background: 'transparent',
      color: token.label2,
      fontSize: 20,
      lineHeight: 1,
      cursor: 'pointer',
      padding: '0 4px',
    }

    const statusRowStyle = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      padding: '7px 14px',
      fontSize: 11.5,
      color: token.label2,
      borderBottom: '1px solid ' + token.border1,
      flex: '0 0 auto',
      minHeight: 30,
    }

    const progressTrack = {
      flex: 1,
      height: 3,
      borderRadius: 2,
      background: token.border1,
      overflow: 'hidden',
      marginLeft: 10,
    }

    const listStyle = {
      flex: '1 1 auto',
      minHeight: 0,
      overflowY: 'auto',
      padding: '8px 10px 10px',
      display: 'flex',
      flexDirection: 'column',
      gap: 6,
    }

    const cardStyle = {
      border: '1px solid ' + token.border1,
      borderRadius: 10,
      padding: '9px 11px',
      background: token.layer1,
      display: 'flex',
      flexDirection: 'column',
      gap: 5,
      cursor: 'pointer',
    }

    const hitHeadStyle = {
      display: 'flex',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: 10,
    }

    const titleStyle = {
      fontSize: 13.5,
      fontWeight: 600,
      color: token.label1,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }

    const metaStyle = {
      fontSize: 11.5,
      color: token.label2,
      whiteSpace: 'nowrap',
      flex: '0 0 auto',
    }

    const pathStyle = {
      fontSize: 11.5,
      color: token.label2,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }

    const snippetStyle = {
      display: 'flex',
      alignItems: 'baseline',
      gap: 7,
      fontSize: 12.5,
      color: token.label2,
      lineHeight: 1.5,
      padding: '3px 0',
      borderTop: '1px solid ' + token.border1,
    }

    const recapRowStyle = {
      display: 'flex',
      alignItems: 'baseline',
      gap: 7,
      fontSize: 11.5,
      lineHeight: 1.5,
      minWidth: 0,
    }

    const recapLabelStyle = {
      flex: '0 0 auto',
      fontSize: 10.5,
      padding: '1px 5px',
      borderRadius: 4,
      background: token.layer2,
      color: token.label2,
    }

    const recapValueStyle = {
      flex: '1 1 auto',
      minWidth: 0,
      color: token.label1,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }

    const kindStyle = {
      flex: '0 0 auto',
      fontSize: 10.5,
      padding: '1px 5px',
      borderRadius: 4,
      border: '1px solid ' + token.border1,
      color: token.label2,
    }

    const markStyle = {
      background: token.layer2,
      color: token.brand,
      borderRadius: 3,
      padding: '0 2px',
      fontWeight: 600,
    }

    const footerStyle = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      padding: '6px 14px',
      borderTop: '1px solid ' + token.border1,
      fontSize: 11,
      color: token.label2,
      flex: '0 0 auto',
    }

    const emptyStyle = {
      padding: '26px 16px',
      textAlign: 'center',
      color: token.label2,
      fontSize: 12.5,
      lineHeight: 1.7,
    }

    /* -------------------------------------------------------- components -- */

    function Trigger() {
      useStore()
      return h(
        'button',
        {
          type: 'button',
          title: T.triggerHint,
          'aria-label': T.triggerHint,
          onClick: () => (state.open ? closePalette() : openPalette()),
          style: triggerStyle,
          onMouseEnter: (event) => {
            event.currentTarget.style.background = token.layer2
            event.currentTarget.style.color = token.label1
          },
          onMouseLeave: (event) => {
            event.currentTarget.style.background = 'transparent'
            event.currentTarget.style.color = token.label2
          },
        },
        h(
          'svg',
          {
            key: 'icon',
            width: 13,
            height: 13,
            viewBox: '0 0 16 16',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.7,
            'aria-hidden': 'true',
          },
          h('circle', { key: 'c', cx: 7, cy: 7, r: 4.4 }),
          h('path', { key: 'l', d: 'M10.4 10.4 L14 14', strokeLinecap: 'round' }),
        ),
        h('span', { key: 'label' }, T.trigger),
        h('span', { key: 'kbd', style: kbdStyle }, T.kbd),
      )
    }

    function progressNode() {
      const status = state.status
      if (!status) return null
      if (status.phase === 'error') {
        return h(
          'span',
          { key: 'error', style: { display: 'flex', alignItems: 'center', gap: 8, flex: 1, color: token.error } },
          h('span', { key: 'label' }, T.indexFailed + (status.error ? '：' + status.error : '')),
          h('button', { key: 'retry', type: 'button', style: sortButtonStyle, onClick: rebuildIndex }, T.retry),
        )
      }
      if (status.phase === 'indexing') {
        const pct = status.total ? Math.min(100, Math.round((status.done / status.total) * 100)) : 0
        return h(
          'span',
          { key: 'progress', style: { display: 'flex', alignItems: 'center', flex: 1 }, title: T.indexingTip },
          h('span', { key: 'label' }, T.indexing + ' ' + status.done + '/' + status.total),
          h('span', { key: 'track', style: progressTrack }, h('span', {
            style: { display: 'block', height: '100%', width: pct + '%', background: token.brand, transition: 'width 200ms ease' },
          })),
        )
      }
      const agg = status.sessions + ' ' + T.unitSessions
      const items = status.items + ' ' + T.unitItems
      return h(
        'span',
        { key: 'summary', style: { display: 'flex', alignItems: 'center', gap: 8, flex: 1 } },
        h('span', { key: 'counts' }, agg + ' · ' + items),
        h(
          'button',
          {
            key: 'sort',
            type: 'button',
            style: sortButtonStyle,
            onClick: () => {
              state.sort = state.sort === 'relevant' ? 'recent' : 'relevant'
              emit()
              runSearch(state.query)
            },
          },
          state.sort === 'recent' ? T.sortRecent : T.sortRelevant,
        ),
      )
    }

    function snippetNode(hit, snippet, index) {
      const text = snippet.text || ''
      const start = Math.max(0, Math.min(snippet.start || 0, text.length))
      const end = Math.max(start, Math.min(snippet.end || 0, text.length))
      return h(
        'div',
        {
          key: 's' + index,
          style: snippetStyle,
          onClick: () => openSession(hit.id),
        },
        h('span', { key: 'kind', style: kindStyle }, KIND_LABEL[snippet.kind] || snippet.kind),
        h(
          'span',
          { key: 'text', style: { flex: 1 } },
          text.slice(0, start),
          h('mark', { key: 'mark', style: markStyle }, text.slice(start, end)),
          text.slice(end),
        ),
      )
    }

    function shortPath(value) {
      const text = String(value || '')
      const parts = text.split(/[\\/]+/).filter(Boolean)
      if (parts.length <= 2) return text
      return '…/' + parts.slice(-2).join('/')
    }

    // 命令行原文对用户没意义，只留第一行并压短（不剥掉开头的 $，那是 PowerShell 变量）。
    function shortCommand(value) {
      const text = String(value || '')
        .split(/\r?\n/)[0]
        .replace(/^\s*>\s+/, '')
        .replace(/\s+/g, ' ')
        .trim()
      if (text.length <= 46) return text
      return text.slice(0, 46) + '…'
    }

    function titleText(hit) {
      const title = String(hit.title || '').trim()
      if (title && !/session-[0-9a-f]{6,}/i.test(title)) return title
      return T.untitled
    }

    function recapRows(hit) {
      const rows = []
      const edits = Array.isArray(hit.edits) ? hit.edits : []
      const runs = Array.isArray(hit.runs) ? hit.runs : []
      const recap = Array.isArray(hit.recap) ? hit.recap : []
      if (edits.length) {
        rows.push(
          h(
            'div',
            { key: 'edits', style: recapRowStyle },
            h('span', { key: 'label', style: recapLabelStyle }, T.editsLabel),
            h(
              'span',
              { key: 'value', style: recapValueStyle },
              edits.map((row) => shortPath(row.path)).join('   ·   '),
            ),
          ),
        )
      }
      if (runs.length) {
        rows.push(
          h(
            'div',
            { key: 'runs', style: recapRowStyle },
            h('span', { key: 'label', style: recapLabelStyle }, T.runsLabel),
            h(
              'span',
              { key: 'value', style: recapValueStyle },
              runs.map((row) => shortCommand(row.command)).join('   ·   '),
            ),
          ),
        )
      }
      if (!edits.length && !runs.length && recap.length) {
        rows.push(
          h(
            'div',
            { key: 'hint', style: recapRowStyle },
            h('span', { key: 'label', style: recapLabelStyle }, T.recapLabel),
            h('span', { key: 'value', style: recapValueStyle }, recap[0].text.slice(0, 160)),
          ),
        )
      }
      return rows
    }

    function hitNode(hit, index) {
      const active = index === state.active
      const hovered = index === state.hover
      return h(
        'div',
        {
          key: hit.id,
          id: 'session-atlas-option-' + index,
          role: 'option',
          'aria-selected': active,
          'data-idx': index,
          style: Object.assign({}, cardStyle, {
            borderColor: active ? token.brand : token.border1,
            background: active ? token.layer2 : hovered ? token.layer2 : token.layer1,
          }),
          onMouseEnter: () => {
            if (state.hover !== index) {
              state.hover = index
              emit()
            }
          },
          onClick: () => openSession(hit.id),
        },
        h(
          'div',
          { key: 'head', style: hitHeadStyle },
          h('span', { key: 'title', style: titleStyle }, titleText(hit)),
          h(
            'span',
            { key: 'meta', style: metaStyle },
            (state.query.trim() ? hit.count + ' ' + T.matches : hit.count + ' ' + T.unitItems) +
              ' · ' +
              fmtTime(hit.activityAt || hit.lastAt),
          ),
        ),
        ...(shortCwd(hit.cwd)
          ? [h('div', { key: 'path', style: pathStyle }, shortCwd(hit.cwd))]
          : []),
        ...recapRows(hit),
        ...(hit.snippets || []).slice(0, 3).map((snippet, sIndex) => snippetNode(hit, snippet, sIndex)),
      )
    }

    function Palette() {
      useStore()
      const inputRef = useRef(null)
      const listRef = useRef(null)
      const panelRef = useRef(null)
      const listEndRef = useRef(0)

      useEffect(() => {
        if (!state.open) return undefined
        const node = panelRef.current
        if (!node || typeof node.querySelectorAll !== 'function') return undefined
        const onTab = (event) => {
          if (event.key !== 'Tab') return
          const items = node.querySelectorAll('input,button,[tabindex]:not([tabindex="-1"])')
          if (!items.length) return
          const first = items[0]
          const last = items[items.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            if (typeof last.focus === 'function') last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            if (typeof first.focus === 'function') first.focus()
          }
        }
        node.addEventListener('keydown', onTab)
        return () => node.removeEventListener('keydown', onTab)
      }, [state.open])

      useEffect(() => {
        const onKey = (event) => {
          const modifier = event.metaKey || event.ctrlKey
          if (modifier && (event.key === 'k' || event.key === 'K')) {
            event.preventDefault()
            if (state.open) closePalette()
            else openPalette()
          }
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [])

      useEffect(() => {
        if (!state.open) return undefined
        const timer = setTimeout(() => {
          if (inputRef.current) {
            inputRef.current.focus()
            inputRef.current.select()
          }
        }, 10)
        return () => clearTimeout(timer)
      }, [state.open])

      useEffect(() => {
        if (!state.open) return undefined
        const status = state.status
        if (!status || status.phase !== 'indexing') return undefined
        const timer = setTimeout(fetchStatus, 600)
        return () => clearTimeout(timer)
      }, [state.open, state.status && state.status.phase, state.status && state.status.done])

      useEffect(() => {
        if (!state.open) return
        const container = listRef.current
        if (!container) return
        const node = container.querySelector('[data-idx="' + state.active + '"]')
        if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
      }, [state.active, state.open])

      if (!state.open) return null

      const hits = state.hits || []
      const status = state.status
      const indexing = Boolean(status && status.phase === 'indexing')

      const move = (delta) => {
        if (!hits.length) return
        const next = (state.active + delta + hits.length) % hits.length
        state.active = next
        emit()
      }

      const onKeyDown = (event) => {
        if (event.isComposing) return
        if (event.key === 'Escape') {
          event.preventDefault()
          closePalette()
          return
        }
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          move(1)
          return
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          move(-1)
          return
        }
        if (event.key === 'Enter') {
          const hit = hits[state.active]
          if (hit) {
            event.preventDefault()
            openSession(hit.id)
          }
        }
      }

      let body
      if (indexing && !hits.length) {
        body = h('div', { key: 'indexing', style: emptyStyle }, T.indexing + '…')
      } else if (state.error) {
        body = h('div', { key: 'error', style: Object.assign({}, emptyStyle, { color: token.error }) }, state.error)
      } else if (!hits.length) {
        body = h(
          'div',
          { key: 'empty', style: emptyStyle },
          state.query ? T.empty : T.recentTitle,
          h('div', { key: 'hint', style: { marginTop: 6 } }, state.query ? T.emptyHint : ''),
        )
      } else {
        body = hits.map((hit, index) => hitNode(hit, index))
      }

      return h(
        'div',
        {
          style: backdropStyle,
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) closePalette()
          },
        },
        h(
          'div',
          { ref: panelRef, style: panelStyle, role: 'dialog', 'aria-modal': 'true', 'aria-label': T.trigger },
          h(
            'div',
            { key: 'input', style: inputRowStyle },
            h(
              'svg',
              {
                key: 'icon',
                width: 15,
                height: 15,
                viewBox: '0 0 16 16',
                fill: 'none',
                stroke: token.label2,
                strokeWidth: 1.7,
                'aria-hidden': 'true',
              },
              h('circle', { key: 'c', cx: 7, cy: 7, r: 4.4 }),
              h('path', { key: 'l', d: 'M10.4 10.4 L14 14', strokeLinecap: 'round' }),
            ),
            h('input', {
              key: 'field',
              ref: inputRef,
              value: state.query,
              placeholder: T.placeholder,
              spellCheck: false,
              autoComplete: 'off',
              role: 'combobox',
              'aria-expanded': true,
              'aria-controls': 'session-atlas-list',
              'aria-activedescendant': hits.length ? 'session-atlas-option-' + state.active : undefined,
              onChange: (event) => {
                state.query = event.target.value
                emit()
                scheduleSearch()
              },
              onKeyDown,
              style: inputStyle,
            }),
            h(
              'button',
              { key: 'close', type: 'button', style: closeStyle, title: T.close, onClick: closePalette },
              '×',
            ),
          ),
          h(
            'div',
            { key: 'status', style: statusRowStyle },
            h(
              'span',
              { key: 'left', style: { flex: '0 0 auto' } },
              state.loading ? T.searching : hits.length ? hits.length + ' ' + T.unitSessions : '',
            ),
            progressNode(),
          ),
          h(
            'div',
            {
              key: 'list',
              ref: listRef,
              id: 'session-atlas-list',
              role: 'listbox',
              'aria-label': T.trigger,
              style: listStyle,
            },
            body,
          ),
          state.notice
            ? h(
                'div',
                { key: 'notice', style: Object.assign({}, footerStyle, { color: token.error, borderTop: 'none' }) },
                h('span', { key: 'text' }, state.notice),
                h(
                  'button',
                  {
                    key: 'dismiss',
                    type: 'button',
                    style: sortButtonStyle,
                    onClick: () => {
                      state.notice = ''
                      emit()
                    },
                  },
                  T.close,
                ),
              )
            : null,
          h(
            'div',
            { key: 'footer', style: footerStyle },
            h('span', { key: 'hint' }, T.hint),
            h(
              'span',
              { key: 'meta', style: { display: 'flex', alignItems: 'center', gap: 10 } },
              state.truncated ? h('span', { key: 'trunc' }, T.truncated) : null,
            ),
          ),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        try {
          nav = ctx.get('uiWorkspace')
        } catch (error) {
          nav = null
          console.warn('[session-atlas] uiWorkspace unavailable; navigation disabled', error)
        }
        ctx.slots.inject('conversation.header.leading', () =>
          ctx.slots.register({ name: 'conversation.header.leading', id: 'session-atlas.trigger', order: -20 }, Trigger),
        )
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'session-atlas.palette', order: 40 }, Palette),
        )
      },
    }
  },
})
