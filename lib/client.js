/**
 * Browser half of dsh-remote-panel-openssh.
 *
 * Three views, all switchable from the persistent tab bar (session tabs per
 * connected server, ">_"-marked terminal tabs per live SSH shell, "+" for the
 * server list):
 *  - host picker: Host aliases discovered from ~/.ssh/config, each with an
 *    inline settings editor (web port, profile, log path, install proxy);
 *  - session: the remote DSH embedded through the loopback gateway, with
 *    reload / maximize / disconnect and the two-pane SFTP transfer view;
 *  - terminal: a per-server interactive SSH shell (xterm.js) in its own tab,
 *    kept running server-side across tab/panel switches and reattached with
 *    replay when its tab becomes active again.
 *
 * A connect request only starts a host-side job; this page polls /state and
 * shows the current stage (SSH, environment check, side install, start,
 * gateway). When taking over the remote is unsafe the job lands in
 * 'manual-action-required' and this page shows a warning card with the reason
 * and a retry button — it never kills or restarts anything on its own.
 */
window.__ModuleLoader__.load({
  id: 'dsh-remote-panel-openssh',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'remote-dsh-openssh'
    const API = '/api/remote-dsh-openssh'

    const STAGE_TEXT = {
      idle: '未连接',
      connecting: '正在连接 SSH…',
      ssh: 'SSH 已连通',
      checking: '正在检查远端环境…',
      'resolving-node': '远端默认 Node 不可用，正在 nvm 等版本管理器中查找…',
      restarting: '正在重启远端 dsh web…',
      installing: '正在侧装远端 DSH（首次可能需要几分钟）…',
      starting: '正在启动远端 dsh web…',
      gateway: '正在建立会话通道…',
      ready: '已连接',
      failed: '连接失败',
      'manual-action-required': '需人工处理',
    }

    /** A connect job still running on the host (anything not settled). */
    const isInFlight = stage => stage !== 'idle' && stage !== 'ready' && stage !== 'failed' && stage !== 'manual-action-required'

    const s = {
      page: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, font: '13px/1.5 system-ui, "Segoe UI", sans-serif', color: 'var(--dsw-alias-label-primary, inherit)', background: 'var(--dsw-alias-bg-base, #fff)' },
      header: { display: 'flex', alignItems: 'center', gap: '10px', padding: '8px 12px', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2))', flex: '0 0 auto' },
      dot: (ok) => ({ width: '8px', height: '8px', borderRadius: '50%', background: ok === true ? 'var(--dsw-alias-state-success-primary, #3fb950)' : ok === false ? 'var(--dsw-alias-state-warn-primary, #d29922)' : 'var(--dsw-alias-state-idle-primary, #8b95a5)', flex: '0 0 auto' }),
      title: { fontWeight: 600 },
      muted: { color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '12px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      spacer: { flex: 1 },
      btn: { font: 'inherit', padding: '4px 10px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))', background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)', cursor: 'pointer', whiteSpace: 'nowrap' },
      primary: { font: 'inherit', padding: '4px 12px', borderRadius: '7px', border: '1px solid var(--dsw-alias-brand-primary, #2563eb)', background: 'var(--dsw-alias-brand-primary, #2563eb)', color: '#fff', cursor: 'pointer', whiteSpace: 'nowrap' },
      body: { position: 'relative', flex: 1, minHeight: 0, background: 'var(--dsw-alias-bg-base, #fff)', overflow: 'auto' },
      frame: { position: 'absolute', inset: 0, width: '100%', height: '100%', border: 0 },
      list: { padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '860px' },
      row: { display: 'flex', alignItems: 'center', gap: '12px', padding: '12px 14px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2))', background: 'var(--dsw-alias-bg-layer-1, transparent)' },
      rowMain: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' },
      badge: { fontSize: '11px', padding: '0 6px', borderRadius: '5px', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3))', color: 'var(--dsw-alias-label-secondary, inherit)' },
      form: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px 14px', padding: '14px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2))', background: 'var(--dsw-alias-bg-layer-1, transparent)' },
      field: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' },
      input: { font: 'inherit', padding: '6px 8px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))', background: 'var(--dsw-alias-bg-base, #fff)', color: 'var(--dsw-alias-label-primary, inherit)' },
      error: { padding: '10px 12px', borderRadius: '9px', background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #d29922) 14%, transparent)', color: 'var(--dsw-alias-state-error-primary, #f6b8b8)', border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #6b1e1e) 45%, transparent)', fontSize: '12.5px' },
      center: { position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: 'var(--dsw-alias-label-tertiary, #8b95a5)', fontSize: '12.5px', pointerEvents: 'none', textAlign: 'center', padding: '24px' },
      restore: { position: 'fixed', top: '52px', left: '50%', transform: 'translateX(-50%)', zIndex: 2147483000, padding: '6px 14px', borderRadius: '999px', background: 'var(--dsw-alias-bg-overlay, rgba(24,26,32,.78))', color: 'var(--dsw-alias-label-primary, #fff)', border: '1px solid var(--dsw-alias-border-l1, transparent)', font: 'inherit', fontSize: '12.5px', pointerEvents: 'none', boxShadow: '0 4px 16px rgba(0,0,0,.25)' },
      section: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px 14px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2))' },
      sectionTitle: { fontWeight: 600, fontSize: '12.5px', display: 'flex', alignItems: 'center', gap: '8px' },
      warn: { padding: '8px 10px', borderRadius: '8px', background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e7c27d) 14%, transparent)', color: 'var(--dsw-alias-state-warn-primary, #e7c27d)', border: '1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #6b551e) 45%, transparent)', fontSize: '12px' },
      okText: { color: 'var(--dsw-alias-state-success-primary, #3fb950)' },
      badText: { color: 'var(--dsw-alias-state-warn-primary, #e0a458)' },
      footer: { display: 'flex', alignItems: 'center', gap: '10px', paddingTop: '4px' },
      card: { pointerEvents: 'auto', display: 'flex', flexDirection: 'column', gap: '10px', maxWidth: '560px', width: '100%', textAlign: 'left', padding: '16px 18px', borderRadius: '12px', border: '1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #6b551e) 45%, transparent)', background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #fffaf0) 10%, var(--dsw-alias-bg-layer-1, #fffaf0))', color: 'var(--dsw-alias-label-primary, #5c4a1e)', boxShadow: '0 6px 24px rgba(0,0,0,.08)' },
      cardTitle: { fontWeight: 700, fontSize: '14px', display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--dsw-alias-state-warn-primary, #9a6b0f)' },
      cardText: { fontSize: '12.5px', lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      cardCode: { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: '11.5px', wordBreak: 'break-all' },
      // Top row only, mirroring the local conversation's collapsed-sidebar
      // style (dsh-client-ui-conversation .titleRow): while the sidebar is
      // collapsed the frame mounts the window-chrome seat (traffic lights +
      // shell.leading reopen/New Session buttons, y ≈ 11..39) over this
      // corner. The tabs line up AFTER those controls; everything below this
      // 40px row (session chrome, remote stage, picker) keeps the full width.
      // Sidebar open / no var published → falls back to the plain 8px.
      tabBar: {
        display: 'flex', alignItems: 'center', gap: '4px', padding: '6px 8px 0',
        paddingLeft: 'max(8px, var(--dsh-frame-leading-clearance, 0px))',
        minHeight: '40px',
        flex: '0 0 auto', overflowX: 'auto', overflowY: 'hidden',
        borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2))',
        background: 'var(--dsw-alias-bg-layer-1, transparent)',
      },
      tab: (active) => ({ display: 'flex', alignItems: 'center', gap: '6px', flex: '0 0 auto', padding: '5px 12px', borderRadius: '8px 8px 0 0', cursor: 'pointer', whiteSpace: 'nowrap', font: 'inherit', fontSize: '12.5px', fontWeight: active ? 600 : 400, color: active ? 'var(--dsw-alias-label-primary, inherit)' : 'var(--dsw-alias-label-secondary, inherit)', background: active ? 'var(--dsw-alias-bg-base, #fff)' : 'transparent', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2))', borderBottom: active ? '1px solid var(--dsw-alias-bg-base, #fff)' : '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2))', boxShadow: active ? 'inset 0 2px 0 var(--dsw-alias-brand-primary, #2563eb)' : 'none' }),
      tabDot: { width: '6px', height: '6px', borderRadius: '50%', flex: '0 0 auto', background: 'var(--dsw-alias-state-success-primary, #3fb950)' },
      // Terminal-tab marker: ">_" glyph in the brand color, sized to sit on
      // the tab's text baseline like the session dot sits on its center.
      tabTermMark: { flex: '0 0 auto', font: '700 10px/1 ui-monospace, SFMono-Regular, Consolas, monospace', color: 'var(--dsw-alias-brand-primary, #2563eb)', letterSpacing: '-0.5px', paddingTop: '2px' },
      tabAdd: (active) => ({ ...s.btn, flex: '0 0 auto', padding: '5px 11px', fontWeight: 600, borderRadius: '8px', color: active ? 'var(--dsw-alias-brand-primary, #2563eb)' : 'var(--dsw-alias-label-secondary, inherit)', borderColor: active ? 'var(--dsw-alias-brand-primary, #2563eb)' : 'var(--dsw-alias-border-l2, rgba(128,128,128,.35))' }),
      sessionRoot: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 },
      pickerRoot: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 },
      // Terminal view: fills a flex column (picker level) or a definite-height
      // body (session level), so flex:1 and height:100% cover both parents.
      termRoot: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, height: '100%' },
      termBody: { position: 'relative', flex: 1, minHeight: 0, background: 'var(--dsw-alias-bg-base, #16181d)', overflow: 'hidden' },
      termFill: { position: 'absolute', inset: 0 },
      // s.center with pointerEvents 'auto' (its buttons must stay clickable
      // over the live terminal surface) and raised above xterm's internals.
      termOverlay: { position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: 'var(--dsw-alias-label-tertiary, #8b95a5)', fontSize: '12.5px', pointerEvents: 'auto', textAlign: 'center', padding: '24px', zIndex: 2 },
      termBox: { display: 'flex', flexDirection: 'column', gap: '10px', alignItems: 'center', maxWidth: '480px' },
    }

    function RemoteDshIcon({ size }) {
      return h(
        'svg',
        {
          'data-dsh-panel-entry': PANEL_ID,
          viewBox: '0 0 16 16', width: size, height: size, fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('rect', { x: 1.75, y: 2.5, width: 12.5, height: 8.5, rx: 1.5 }),
        h('path', { d: 'M5.5 14h5' }),
        h('path', { d: 'M8 11v3' }),
        h('circle', { cx: 6.75, cy: 6.75, r: 1.25 }),
        h('path', { d: 'M8 6.75h2.75M9.75 6.75v1.5' }),
      )
    }

    function Field({ label, children }) {
      return h('label', { style: s.field }, h('span', { style: s.muted }, label), children)
    }

    /** Parse a JSON body with a readable failure for a stale host half. */
    async function jsonOf(response) {
      const text = await response.text()
      try {
        return JSON.parse(text)
      } catch {
        throw new Error('面板后端未就绪（HTTP ' + response.status + '）。请完全退出应用后重新打开，让它加载新版插件。')
      }
    }

    // ------------------------------------------------------------------ files

    /** Readable byte size for a directory listing. */
    function formatSize(bytes) {
      const value = Number(bytes) || 0
      if (value < 1024) return value + ' B'
      if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
      if (value < 1024 * 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' MB'
      return (value / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
    }

    /** `YYYY-MM-DD HH:mm` in the browser's zone, or '' when unknown. */
    function formatTime(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return ''
      const date = new Date(ms)
      const pad = value => String(value).padStart(2, '0')
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    /** POSIX parent directory. */
    function parentOf(target) {
      const trimmed = String(target || '/').replace(/\/+$/, '')
      if (trimmed === '') return '/'
      const at = trimmed.lastIndexOf('/')
      return at <= 0 ? '/' : trimmed.slice(0, at)
    }

    /** POSIX join of one entry name onto a directory. */
    function joinPath(dir, name) {
      return (dir === '/' ? '' : String(dir || '').replace(/\/+$/, '')) + '/' + name
    }

    const fsStyles = {
      page: { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', background: 'Canvas', color: 'CanvasText', font: '13px/1.5 system-ui, "Segoe UI", sans-serif' },
      bar: { display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 10px', borderBottom: '1px solid color-mix(in srgb, currentColor 15%, transparent)', flex: '0 0 auto' },
      input: { flex: 1, minWidth: 0, font: 'inherit', padding: '4px 8px', borderRadius: '6px', border: '1px solid color-mix(in srgb, currentColor 25%, transparent)', background: 'transparent', color: 'inherit' },
      list: { flex: 1, minHeight: 0, overflow: 'auto' },
      row: { display: 'flex', alignItems: 'center', gap: '8px', padding: '5px 10px', borderBottom: '1px solid color-mix(in srgb, currentColor 8%, transparent)' },
      icon: { flex: '0 0 auto', width: '16px', textAlign: 'center' },
      name: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'pointer' },
      meta: { flex: '0 0 auto', opacity: 0.6, fontSize: '11.5px', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
      mini: { font: 'inherit', fontSize: '11.5px', padding: '0 6px', borderRadius: '5px', border: '1px solid color-mix(in srgb, currentColor 20%, transparent)', background: 'transparent', color: 'inherit', cursor: 'pointer', flex: '0 0 auto' },
      empty: { padding: '24px 16px', textAlign: 'center', opacity: 0.65, fontSize: '12.5px' },
      notice: { padding: '6px 12px', fontSize: '12px', opacity: 0.8, borderBottom: '1px solid color-mix(in srgb, currentColor 8%, transparent)' },
      preview: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' },
      textarea: { flex: 1, minHeight: 0, width: '100%', boxSizing: 'border-box', resize: 'none', border: 0, outline: 'none', padding: '12px 14px', background: 'Canvas', color: 'CanvasText', font: '12px/1.6 ui-monospace, SFMono-Regular, Consolas, monospace' },
      columns: { flex: 1, minHeight: 0, display: 'flex', gap: '8px', padding: '8px' },
      pane: { flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', border: '1px solid color-mix(in srgb, currentColor 15%, transparent)', borderRadius: '8px', overflow: 'hidden' },
      paneHead: { display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 10px', borderBottom: '1px solid color-mix(in srgb, currentColor 10%, transparent)', flex: '0 0 auto' },
      paneError: { padding: '6px 10px', color: 'var(--dsw-alias-state-warn-primary, #e0a458)', fontSize: '12px', borderTop: '1px solid color-mix(in srgb, currentColor 10%, transparent)' },
      middle: { flex: '0 0 auto', width: '96px', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: '8px' },
      status: { minHeight: '22px', display: 'flex', gap: '12px', padding: '2px 12px 8px', fontSize: '12px', flex: '0 0 auto' },
    }

    /**
     * One side of the transfer view: the same protocol, two backends.
     * `local` talks to /api/remote-dsh-openssh/local, `remote` to
     * /api/remote-dsh-openssh/fs.
     */
    function usePane(kind, hostId) {
      const base = kind === 'local' ? API + '/local' : API + '/fs'
      const extra = kind === 'local' ? '' : '&id=' + encodeURIComponent(hostId)
      const [path, setPath] = React.useState('')
      const [parent, setParent] = React.useState('')
      const [typed, setTyped] = React.useState('')
      const [entries, setEntries] = React.useState([])
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)
      const [selected, setSelected] = React.useState([])

      const load = React.useCallback(target => {
        setLoading(true)
        setError(null)
        setSelected([])
        fetch(base + '/list?path=' + encodeURIComponent(target || '') + extra)
          .then(jsonOf)
          .then(value => {
            if (value.ok !== true) throw new Error(value.error || '读取目录失败')
            setPath(value.path)
            setParent(typeof value.parent === 'string' ? value.parent : value.path)
            setTyped(value.path)
            setEntries(Array.isArray(value.entries) ? value.entries : [])
          })
          .catch(cause => setError(String(cause.message || cause)))
          .finally(() => setLoading(false))
      }, [base, extra])

      React.useEffect(() => { load('') }, [load])

      return {
        kind, base, extra, path, parent, typed, setTyped, entries, loading, error, selected, setSelected, load,
        refresh: () => load(path),
      }
    }

    /** One column: path bar, entry list, per-row actions. */
    function FilePane({ pane, title, renaming, onRename, onRenameStart, onDelete, onMkdir, onPreview }) {
      const toggle = name => pane.setSelected(prev => (
        prev.indexOf(name) === -1 ? [...prev, name] : prev.filter(item => item !== name)
      ))
      const rows = pane.loading
        ? h('div', { style: fsStyles.empty }, '读取中…')
        : pane.entries.length === 0
          ? h('div', { style: fsStyles.empty }, '空目录')
          : pane.entries.map(entry => {
              const full = joinPath(pane.path, entry.name)
              const editing = renaming !== null && renaming.pane === pane.kind && renaming.path === full
              return h(
                'div',
                { key: entry.name, style: fsStyles.row },
                h('input', {
                  type: 'checkbox',
                  style: { flex: '0 0 auto', margin: 0 },
                  checked: pane.selected.indexOf(entry.name) !== -1,
                  onChange: () => toggle(entry.name),
                }),
                h('span', { style: fsStyles.icon }, entry.dir ? '📁' : entry.link ? '🔗' : '📄'),
                editing
                  ? h('input', {
                      style: fsStyles.input,
                      value: renaming.value,
                      autoFocus: true,
                      onChange: event => {
                        const value = event.target.value
                        onRename.change(prev => (prev === null ? prev : { ...prev, value }))
                      },
                      onKeyDown: event => {
                        if (event.key === 'Enter') onRename.commit()
                        if (event.key === 'Escape') onRename.cancel()
                      },
                      onBlur: onRename.cancel,
                    })
                  : h('span', {
                      style: fsStyles.name,
                      title: full + (entry.dir ? '' : '\n' + formatSize(entry.size) + ' · ' + formatTime(entry.mtime)),
                      onClick: () => (entry.dir ? pane.load(full) : onPreview(entry)),
                    }, entry.name),
                h('span', { style: fsStyles.meta }, entry.dir ? '' : formatSize(entry.size)),
                h('button', { type: 'button', style: fsStyles.mini, onClick: () => onRenameStart(entry) }, '改名'),
                h('button', { type: 'button', style: fsStyles.mini, onClick: () => onDelete(entry) }, '删除'),
              )
            })

      return h(
        'div',
        { style: fsStyles.pane },
        h(
          'div',
          { style: fsStyles.paneHead },
          h('span', { style: { fontWeight: 600 } }, title),
          h('span', { style: { ...s.muted, marginLeft: '6px' } }, pane.selected.length + ' 已选'),
          h('span', { style: { flex: 1 } }),
          h('button', { type: 'button', style: s.btn, onClick: onMkdir }, '新建'),
        ),
        h(
          'div',
          { style: fsStyles.bar },
          h('button', { type: 'button', style: s.btn, title: '上一级', onClick: () => pane.load(pane.parent) }, '↑'),
          h('input', {
            style: fsStyles.input,
            value: pane.typed,
            spellCheck: false,
            placeholder: '路径，回车跳转',
            onChange: event => pane.setTyped(event.target.value),
            onKeyDown: event => { if (event.key === 'Enter') pane.load(pane.typed) },
          }),
          h('button', { type: 'button', style: s.btn, onClick: pane.refresh }, '刷新'),
        ),
        h('div', { style: fsStyles.list }, rows),
        pane.error !== null ? h('div', { style: fsStyles.paneError }, pane.error) : null,
      )
    }

    /**
     * Local ↔ remote transfer: two columns, check files on either side and push
     * them across. Both halves speak the same fs protocol, so a transfer is one
     * download URL piped into one upload URL.
     */
    function TransferView({ hostId, onClose }) {
      const local = usePane('local', hostId)
      const remote = usePane('remote', hostId)
      const [busy, setBusy] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [preview, setPreview] = React.useState(null)
      const [renaming, setRenaming] = React.useState(null)

      const post = (pane, action, body) => fetch(pane.base + '/' + action, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, ...(pane.kind === 'remote' ? { id: hostId } : {}) }),
      })
        .then(jsonOf)
        .then(value => {
          if (value.ok !== true) throw new Error(value.error || '操作失败')
          return value
        })

      /**
       * POST a fetched body to an upload endpoint. Small files are buffered,
       * which is the most compatible path; large ones stream so a multi-GB file
       * never lands in page memory.
       */
      const sendBody = async (url, response, size) => {
        const init = { method: 'POST', headers: { 'content-type': 'application/octet-stream' } }
        if (size > 8 * 1024 * 1024 && response.body !== null && response.body !== undefined) {
          try {
            return await fetch(url, { ...init, body: response.body, duplex: 'half' })
          } catch {
            // Streaming request bodies are not universal; fall back to buffering.
          }
        }
        return fetch(url, { ...init, body: await response.blob() })
      }

      const transfer = async (from, to) => {
        const fromLabel = from.kind === 'local' ? '本地' : '服务器'
        if (from.selected.length === 0) { setError('先在「' + fromLabel + '」勾选文件'); return }
        const files = from.entries.filter(entry => from.selected.indexOf(entry.name) !== -1)
        const dirs = files.filter(entry => entry.dir)
        if (dirs.length > 0) {
          setError('暂不支持整目录传输：' + dirs.map(entry => entry.name).join('、'))
          return
        }
        const clashes = files.filter(entry => to.entries.some(row => row.name === entry.name))
        if (clashes.length > 0
          && !window.confirm('目标目录已有同名文件：' + clashes.map(entry => entry.name).join('、') + '，覆盖？')) return
        setError(null)
        setNotice(null)
        setBusy('传输中 0/' + files.length)
        let done = 0
        for (const file of files) {
          const source = from.base + '/download?path=' + encodeURIComponent(joinPath(from.path, file.name)) + from.extra
          const target = to.base + '/upload?path=' + encodeURIComponent(joinPath(to.path, file.name)) + to.extra
          try {
            const response = await fetch(source)
            if (response.ok !== true) throw new Error('读取源文件失败（HTTP ' + response.status + '）')
            const put = await sendBody(target, response, file.size)
            const value = await put.json()
            if (value.ok !== true) throw new Error(value.error || '写入失败')
            done += 1
            setBusy('传输中 ' + done + '/' + files.length)
          } catch (cause) {
            setError(String(cause.message || cause))
            break
          }
        }
        setBusy(null)
        if (done === files.length) setNotice('已传输 ' + done + ' 个文件')
        to.load(to.path)
        from.load(from.path)
      }

      const mkdir = pane => {
        const name = window.prompt('新建文件夹的名称')
        if (name === null || name.trim() === '') return
        post(pane, 'mkdir', { path: joinPath(pane.path, name.trim()) })
          .then(pane.refresh)
          .catch(cause => setError(String(cause.message || cause)))
      }

      const removeEntry = (pane, entry) => {
        const label = pane.kind === 'local' ? '本地' : '服务器'
        const message = entry.dir
          ? '删除' + label + '目录「' + entry.name + '」及其全部内容？'
          : '删除' + label + '文件「' + entry.name + '」？'
        if (!window.confirm(message)) return
        post(pane, 'remove', { path: joinPath(pane.path, entry.name), recursive: entry.dir })
          .then(pane.refresh)
          .catch(cause => setError(String(cause.message || cause)))
      }

      const commitRename = () => {
        if (renaming === null) return
        const name = renaming.value.trim()
        const pane = renaming.pane === 'local' ? local : remote
        if (name === '' || name === renaming.name) { setRenaming(null); return }
        post(pane, 'rename', { from: renaming.path, to: joinPath(pane.path, name) })
          .then(() => { setRenaming(null); pane.refresh() })
          .catch(cause => { setRenaming(null); setError(String(cause.message || cause)) })
      }

      const openPreview = (pane, entry) => {
        fetch(pane.base + '/read?path=' + encodeURIComponent(joinPath(pane.path, entry.name)) + pane.extra)
          .then(jsonOf)
          .then(value => {
            if (value.ok !== true) throw new Error(value.error || '读取失败')
            setPreview({ ...value, pane, name: entry.name, dirty: false })
          })
          .catch(cause => setError(String(cause.message || cause)))
      }

      const savePreview = () => {
        post(preview.pane, 'write', { path: preview.path, text: preview.text })
          .then(() => {
            setPreview(prev => (prev === null ? prev : { ...prev, dirty: false }))
            setNotice('已保存 ' + preview.path)
          })
          .catch(cause => setError(String(cause.message || cause)))
      }

      const renameProps = {
        change: setRenaming,
        commit: commitRename,
        cancel: () => setRenaming(null),
      }

      if (preview !== null) {
        return h(
          'div',
          { style: fsStyles.page },
          h(
            'div',
            { style: fsStyles.bar },
            h('span', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, preview.name),
            h('span', { style: { ...s.muted, flex: 1, minWidth: 0 } },
              (preview.pane.kind === 'local' ? '本地 · ' : '服务器 · ') + preview.path + (preview.dirty ? ' · 未保存' : '')),
            preview.binary ? null : h('button', { type: 'button', style: s.btn, onClick: savePreview }, '保存'),
            h('button', { type: 'button', style: s.btn, onClick: () => { setPreview(null); preview.pane.refresh() } }, '关闭'),
          ),
          error !== null ? h('div', { style: { ...s.error, margin: '8px 10px' } }, error) : null,
          preview.binary
            ? h('div', { style: fsStyles.empty }, '二进制文件（' + formatSize(preview.size) + '），不支持在线预览；可以用传输按钮复制到另一侧。')
            : h('textarea', {
                style: fsStyles.textarea,
                value: preview.text,
                spellCheck: false,
                onChange: event => setPreview(prev => (prev === null ? prev : { ...prev, text: event.target.value, dirty: true })),
              }),
          preview.truncated
            ? h('div', { style: fsStyles.notice }, '文件超过 512 KB，只载入了开头部分；保存会覆盖整个文件，请谨慎。')
            : null,
        )
      }

      return h(
        'div',
        { style: fsStyles.page },
        h(
          'div',
          { style: fsStyles.bar },
          h('span', { style: { fontWeight: 600 } }, '文件传输'),
          h('span', { style: s.muted }, '勾选文件后按中间按钮互传'),
          h('span', { style: { flex: 1 } }),
          h('button', { type: 'button', style: s.btn, onClick: onClose }, '返回界面'),
        ),
        h(
          'div',
          { style: fsStyles.columns },
          h(FilePane, {
            pane: local,
            title: '本地',
            renaming,
            onRename: renameProps,
            onRenameStart: entry => setRenaming({ pane: 'local', path: joinPath(local.path, entry.name), name: entry.name, value: entry.name }),
            onDelete: entry => removeEntry(local, entry),
            onMkdir: () => mkdir(local),
            onPreview: entry => openPreview(local, entry),
          }),
          h(
            'div',
            { style: fsStyles.middle },
            h('button', {
              type: 'button', style: s.primary, disabled: busy !== null,
              title: '把左侧勾选的文件传到右侧当前目录',
              onClick: () => transfer(local, remote),
            }, '上传 →'),
            h('button', {
              type: 'button', style: s.primary, disabled: busy !== null,
              title: '把右侧勾选的文件传到左侧当前目录',
              onClick: () => transfer(remote, local),
            }, '← 下载'),
          ),
          h(FilePane, {
            pane: remote,
            title: '服务器',
            renaming,
            onRename: renameProps,
            onRenameStart: entry => setRenaming({ pane: 'remote', path: joinPath(remote.path, entry.name), name: entry.name, value: entry.name }),
            onDelete: entry => removeEntry(remote, entry),
            onMkdir: () => mkdir(remote),
            onPreview: entry => openPreview(remote, entry),
          }),
        ),
        h(
          'div',
          { style: fsStyles.status },
          busy !== null ? h('span', null, busy) : null,
          notice !== null ? h('span', { style: s.okText }, notice) : null,
          error !== null ? h('span', { style: s.badText }, error) : null,
        ),
      )
    }

    // ------------------------------------------------------------- terminal
    //
    // One interactive SSH shell per server, rendered with the vendored
    // xterm.js and streamed over a dedicated WebSocket. The shell process
    // lives on the host side and KEEPS RUNNING while this view is unmounted
    // (panel switch, session navigation) — mirroring the keep-alive iframe
    // architecture below: termStore maps hostId to the server-side terminal
    // identity, so a remount reattaches the SAME terminal (WebSocket
    // reconnect + server-side replay) instead of spawning a new shell. Only
    // 关闭终端 ({"t":"q"} + POST /term/close), SSH death, or the ~2h
    // unattended sweep ends it.

    /**
     * Live server-side terminals, hostId -> { termId, streamOrigin, alias }.
     * Survives view unmounts like frameStore; cleared only on plugin dispose.
     * Observable (useSyncExternalStore) because the TabBar renders one
     * TERMINAL TAB per entry: a terminal keeps its tab while its shell runs
     * server-side, even when another tab is active. A null termId marks a tab
     * whose /term/open is still in flight.
     */
    const termStore = (() => {
      const entries = new Map()
      const listeners = new Set()
      let snapshot = { entries: new Map(), version: 0 }
      const commit = () => {
        snapshot = { entries: new Map(entries), version: snapshot.version + 1 }
        for (const listener of [...listeners]) {
          try { listener() } catch { /* listener owns its failures */ }
        }
      }
      return {
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
        getSnapshot: () => snapshot,
        has: hostId => entries.has(hostId),
        get: hostId => entries.get(hostId),
        set(hostId, rec) { entries.set(hostId, rec); commit() },
        drop(hostId) { if (!entries.has(hostId)) return; entries.delete(hostId); commit() },
        clear() { if (entries.size === 0) return; entries.clear(); commit() },
      }
    })()
    const getTerm = hostId => termStore.get(hostId)
    const setTerm = (hostId, rec) => { termStore.set(hostId, rec) }
    const dropTerm = hostId => { termStore.drop(hostId) }

    /**
     * One in-flight /term/open per host. A tab switch or a remount during the
     * open must never spawn a second shell for the same host: every mount of
     * the host's TerminalView awaits the SAME promise, and the promise leaves
     * the map once it settles (failure or success) so 重试 can start a new one.
     */
    const termOpenings = new Map()
    const openTerminalFor = hostId => {
      const existing = termOpenings.get(hostId)
      if (existing !== undefined) return existing
      const opening = (async () => {
        const response = await fetch(API + '/term/open', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: hostId, cols: 80, rows: 24 }),
        })
        const value = await jsonOf(response)
        if (value.ok !== true) throw new Error(value.error || '打开终端失败（HTTP ' + response.status + '）')
        if (!value.termId || !value.streamOrigin) throw new Error('打开终端失败：响应缺少 termId 或 streamOrigin')
        return { termId: value.termId, streamOrigin: value.streamOrigin }
      })()
      termOpenings.set(hostId, opening)
      const forget = () => { if (termOpenings.get(hostId) === opening) termOpenings.delete(hostId) }
      opening.then(forget, forget)
      return opening
    }

    /** DOM mark for the vendored xterm assets (idempotent injection). */
    const XTERM_MARK = 'data-dsh-remote-xterm'

    /**
     * Lazy loader for the vendored xterm assets: the stylesheet first (with a
     * timeout fallback — it is cosmetic), then the two classic scripts, each
     * appended and awaited before the next is injected, so the addon always
     * finds window.Terminal. Memoized; the DOM marks keep a module reload
     * (dispose + re-apply) from injecting the assets a second time.
     */
    let xtermPromise = null
    function ensureXterm() {
      if (xtermPromise !== null) return xtermPromise
      const awaitAsset = (el, timeoutMs) => Promise.race([
        new Promise(resolve => {
          el.addEventListener('load', resolve, { once: true })
          el.addEventListener('error', resolve, { once: true })
        }),
        new Promise(resolve => { setTimeout(resolve, timeoutMs) }),
      ])
      xtermPromise = (async () => {
        if (window.Terminal !== undefined && window.FitAddon !== undefined) return
        if (document.querySelector('link[' + XTERM_MARK + ']') === null) {
          const link = document.createElement('link')
          link.rel = 'stylesheet'
          link.href = API + '/vendor/xterm.css'
          link.setAttribute(XTERM_MARK, 'css')
          document.head.appendChild(link)
          await awaitAsset(link, 4000)
        }
        for (const [mark, src] of [['core', '/vendor/xterm.js'], ['fit', '/vendor/addon-fit.js']]) {
          if ((mark === 'core' ? window.Terminal : window.FitAddon) !== undefined) continue
          let script = document.querySelector('script[' + XTERM_MARK + '="' + mark + '"]')
          if (script === null) {
            script = document.createElement('script')
            script.src = API + src
            script.setAttribute(XTERM_MARK, mark)
            document.head.appendChild(script)
          }
          await awaitAsset(script, 20000)
          if ((mark === 'core' ? window.Terminal : window.FitAddon) === undefined) {
            // Drop the dead element so a retry can inject a fresh one.
            script.remove()
            throw new Error('终端组件加载失败，请检查插件安装后重试。')
          }
        }
      })()
      // A failed load must stay retryable: forget the memo on rejection.
      xtermPromise.catch(() => { xtermPromise = null })
      return xtermPromise
    }

    /**
     * xterm color theme mapped from the DSH alias tokens on :root; the 16
     * ANSI colors stay at xterm's defaults. Computed values — and the
     * color-mix() used for the selection tint — serialize to modern forms
     * (color(srgb ...) in Chromium) that xterm's own parser rejects, so any
     * value outside the hex/rgb() shapes xterm accepts is normalized through
     * a 1×1 canvas pixel read into rgba(). Computed once per terminal.
     */
    function xtermTheme() {
      const styles = getComputedStyle(document.documentElement)
      const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
      const xtermSafe = value => /^#[0-9a-fA-F]{3,8}$/.test(value)
        || /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|\d?\.\d+)\s*)?\)$/.test(value)
      const normalize = (value, fallback) => {
        const raw = typeof value === 'string' ? value.trim() : ''
        if (raw === '') return fallback
        if (xtermSafe(raw)) return raw
        try {
          // An unparseable assignment leaves the transparent-black fill
          // behind: the all-zero pixel then falls back to the default.
          ctx.clearRect(0, 0, 1, 1)
          ctx.fillStyle = 'rgba(0, 0, 0, 0)'
          ctx.fillStyle = raw
          ctx.fillRect(0, 0, 1, 1)
          const px = ctx.getImageData(0, 0, 1, 1).data
          if (px[0] === 0 && px[1] === 0 && px[2] === 0 && px[3] === 0) return fallback
          return 'rgba(' + px[0] + ', ' + px[1] + ', ' + px[2] + ', ' + (px[3] / 255) + ')'
        } catch {
          return fallback
        }
      }
      const token = (name, fallback) => normalize(styles.getPropertyValue(name), fallback)
      // Selection tint: 35% of the brand color over transparency.
      // getComputedStyle resolves the color-mix(); an empty result keeps the
      // literal fallback.
      let selection = '#2563eb55'
      try {
        const probe = document.createElement('div')
        probe.style.display = 'none'
        probe.style.color = 'color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 35%, transparent)'
        document.body.appendChild(probe)
        selection = normalize(getComputedStyle(probe).color, '#2563eb55')
        probe.remove()
      } catch { /* keep the fallback tint */ }
      const background = token('--dsw-alias-bg-base', '#16181d')
      return {
        background,
        foreground: token('--dsw-alias-label-primary', '#d5d9e0'),
        cursor: token('--dsw-alias-brand-primary', '#2563eb'),
        cursorAccent: background,
        selectionBackground: selection,
      }
    }

    /**
     * Full-panel interactive SSH terminal for one host, mounted as its own
     * TabBar tab. Owns the xterm.js instance and the streaming WebSocket;
     * the shell process itself lives on the host side and survives this
     * component's unmount (see termStore) — switching tabs only detaches the
     * socket, and the tab reattaches the same terminal with a server-side
     * replay when it becomes active again.
     * @param {object} props
     * @param {string} props.hostId
     * @param {string} props.alias
     * @param {() => void} props.onClose called after 关闭终端 ends the shell
     *   (the tab disappears with it)
     */
    function TerminalView({ hostId, alias, onClose }) {
      const [phase, setPhaseState] = React.useState('opening')
      const [exitCode, setExitCode] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [attempt, setAttempt] = React.useState(0)
      /** Opening substate: vendored assets vs the SSH connect itself. */
      const [openingStep, setOpeningStep] = React.useState('assets')
      const [elapsed, setElapsed] = React.useState(0)
      const divRef = React.useRef(null)
      const termRef = React.useRef(null)
      const addonRef = React.useRef(null)
      const wsRef = React.useRef(null)
      const recRef = React.useRef(null)
      /** The user asked to close while /term/open was still in flight. */
      const closingRef = React.useRef(false)
      // Socket callbacks must see the LIVE phase long after they attach.
      const phaseRef = React.useRef('opening')
      const setPhase = value => { phaseRef.current = value; setPhaseState(value) }

      /** Close (and silence) the current socket; the shell keeps running. */
      const closeSocket = () => {
        const socket = wsRef.current
        wsRef.current = null
        if (socket === null) return
        socket.onopen = null
        socket.onmessage = null
        socket.onclose = null
        socket.onerror = null
        try { socket.close() } catch { /* already closed */ }
      }

      /** Attach a fresh WebSocket to the server-side terminal (same termId). */
      const attachSocket = () => {
        const rec = recRef.current
        const term = termRef.current
        if (rec === null || term === null) return
        closeSocket()
        let opened = false
        try {
          const url = String(rec.streamOrigin).replace(/^http/, 'ws') + API + '/term-ws'
            + '?term=' + encodeURIComponent(rec.termId)
            + '&cols=' + term.cols + '&rows=' + term.rows
          const socket = new WebSocket(url)
          socket.binaryType = 'arraybuffer'
          socket.onopen = () => {
            opened = true
            // Same mounted view: clear the local transcript — the server
            // replays its own buffer right after the handshake, which would
            // otherwise duplicate it. (onopen always precedes onmessage.)
            try { termRef.current !== null && termRef.current.reset() } catch { /* gone */ }
            setPhase('running')
          }
          socket.onmessage = ev => {
            if (typeof ev.data === 'string') {
              // Text frames are JSON control messages ('e' = process exit).
              let msg = null
              try { msg = JSON.parse(ev.data) } catch { msg = null }
              if (msg !== null && msg.t === 'e') {
                setExitCode(msg.code === null || msg.code === undefined ? null : msg.code)
                setPhase('exited')
                if (wsRef.current === socket) wsRef.current = null
                try { socket.close() } catch { /* server closes it too */ }
              }
            } else if (termRef.current !== null) {
              // Binary frames are raw terminal output (replay buffer first).
              termRef.current.write(new Uint8Array(ev.data))
            }
          }
          const gone = () => {
            if (wsRef.current !== socket) return
            wsRef.current = null
            if (phaseRef.current === 'exited') return
            if (!opened) {
              // The upgrade answered 404: the server-side terminal is gone
              // (most likely reclaimed after ~2h unattended). Reconnecting
              // would loop forever — offer a fresh terminal instead.
              setError('终端已被服务器回收（约 2 小时无人使用会自动回收），点「重试」打开一个新终端。')
              setPhase('failed')
              return
            }
            setPhase('disconnected')
          }
          socket.onclose = gone
          socket.onerror = gone
          wsRef.current = socket
        } catch (cause) {
          // A bad streamOrigin surfaces as a recoverable failure, never as an
          // uncaught exception out of a click handler.
          setError(String((cause && cause.message) || cause))
          setPhase('failed')
        }
      }

      /** Teardown for unmount / reopen / explicit close: socket + xterm. */
      const teardown = () => {
        closeSocket()
        const term = termRef.current
        termRef.current = null
        addonRef.current = null
        recRef.current = null
        if (term !== null) { try { term.dispose() } catch { /* already disposed */ } }
      }

      /** Keystrokes and pastes; escape sequences arrive as raw strings.
       * A huge paste is split into ≤64 KiB frames so one oversized frame
       * never trips the WebSocket's 256 KiB inbound cap (which would drop
       * the connection and lose the whole paste); boundaries never split a
       * surrogate pair. */
      const sendInput = data => {
        const socket = wsRef.current
        if (socket === null || socket.readyState !== 1) return
        const text = String(data)
        let offset = 0
        while (offset < text.length) {
          let end = Math.min(offset + 65536, text.length)
          if (end < text.length) {
            const code = text.charCodeAt(end - 1)
            if (code >= 0xd800 && code <= 0xdbff) end -= 1
          }
          socket.send(JSON.stringify({ t: 'i', d: text.slice(offset, end) }))
          offset = end
        }
      }

      /** Drop the stored identity and open a fresh terminal. The TAB stays:
       * a pending (null-termId) entry keeps it rendered while the new shell
       * opens, instead of flickering the tab away and back. */
      const reopenTerm = () => {
        setTerm(hostId, { termId: null, streamOrigin: null, alias })
        setExitCode(null)
        setError(null)
        setPhase('opening')
        setAttempt(value => value + 1)
      }

      /** Reattach the SAME terminal; the server replays its buffer. */
      const reconnectTerm = () => {
        const term = termRef.current
        if (term === null || recRef.current === null) { reopenTerm(); return }
        setPhase('running')
        attachSocket()
      }

      /** Explicitly end the server-side shell, then unmount. */
      const closeTerminal = () => {
        closingRef.current = true
        const socket = wsRef.current
        if (socket !== null && socket.readyState === 1) {
          try { socket.send(JSON.stringify({ t: 'q' })) } catch { /* /term/close below still ends it */ }
        }
        const rec = recRef.current !== null ? recRef.current : getTerm(hostId) || null
        dropTerm(hostId)
        // rec.termId is null while an open is still in flight — closingRef
        // makes the in-flight run close the shell itself once it resolves.
        if (rec !== null && rec.termId != null) {
          fetch(API + '/term/close', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ termId: rec.termId }),
          }).catch(() => { /* fire and forget: idempotent server-side */ })
        }
        teardown()
        if (typeof onClose === 'function') onClose()
      }

      // Open (or reattach) the terminal: load xterm, resolve the server-side
      // identity, render + fit, then attach the streaming socket.
      React.useEffect(() => {
        let alive = true
        const run = async () => {
          try {
            setOpeningStep('assets')
            await ensureXterm()
            if (!alive) return
            setOpeningStep('ssh')
            const div = divRef.current
            if (div === null) return
            // A previous attempt on this same div may have left xterm's root
            // element behind (dispose does not remove it from the parent).
            while (div.firstChild !== null) div.removeChild(div.firstChild)
            let rec = getTerm(hostId)
            if (rec === undefined || rec.termId === null || rec.termId === undefined) {
              const opened = await openTerminalFor(hostId)
              rec = { ...opened, alias }
              // Record the identity ALWAYS: when the view went away mid-open
              // (tab switch — the tab keeps pointing at the pending entry),
              // the recorded identity makes the NEXT mount attach to this
              // shell instead of opening a second one; the 2h unattended
              // sweep bounds a terminal nobody ever returns to.
              setTerm(hostId, rec)
              if (closingRef.current === true) {
                // The user pressed 关闭终端 while the open was still in
                // flight: end the freshly created shell right away.
                dropTerm(hostId)
                fetch(API + '/term/close', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ termId: rec.termId }),
                }).catch(() => { /* idempotent server-side */ })
                return
              }
            }
            if (!alive) return
            recRef.current = rec
            const term = new window.Terminal({
              scrollback: 4000,
              fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
              fontSize: 13,
              cursorBlink: true,
              theme: xtermTheme(),
            })
            const addon = new window.FitAddon.FitAddon()
            term.loadAddon(addon)
            term.open(div)
            term.onData(data => sendInput(data))
            termRef.current = term
            addonRef.current = addon
            try { addon.fit() } catch { /* container not measurable yet */ }
            attachSocket()
            term.focus()
          } catch (cause) {
            if (!alive) return
            setError(String((cause && cause.message) || cause))
            setPhase('failed')
          }
        }
        run()
        return () => {
          alive = false
          teardown()
        }
      }, [hostId, attempt])

      // Honest opening feedback: an SSH connect can take seconds; show which
      // step we are on and how long it has been (mirrors the connect stages).
      React.useEffect(() => {
        if (phase !== 'opening') { setElapsed(0); return undefined }
        setElapsed(0)
        const timer = setInterval(() => setElapsed(value => value + 1), 1000)
        return () => clearInterval(timer)
      }, [phase, attempt])

      // Keep the grid fitted to the container (ResizeObserver + window
      // resize, debounced ~150ms); the server clamps what it accepts.
      React.useEffect(() => {
        let timer = 0
        const apply = () => {
          timer = 0
          const term = termRef.current
          const addon = addonRef.current
          if (term === null || addon === null) return
          try { addon.fit() } catch { /* container not measurable yet */ }
          const socket = wsRef.current
          if (socket !== null && socket.readyState === 1 && phaseRef.current === 'running') {
            socket.send(JSON.stringify({ t: 'r', c: term.cols, r: term.rows }))
          }
        }
        const schedule = () => {
          if (timer !== 0) clearTimeout(timer)
          timer = setTimeout(apply, 150)
        }
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
        if (observer !== null && divRef.current !== null) observer.observe(divRef.current)
        window.addEventListener('resize', schedule)
        return () => {
          window.removeEventListener('resize', schedule)
          if (observer !== null) observer.disconnect()
          if (timer !== 0) clearTimeout(timer)
        }
      }, [])

      let overlay = null
      if (phase === 'opening') {
        overlay = h('div', { style: s.termOverlay }, h('div', { style: s.termBox },
          openingStep === 'assets' ? '正在加载终端组件…' : '正在连接 SSH…',
          elapsed > 0 ? h('div', { style: s.muted }, '（' + elapsed + 's）') : null))
      } else if (phase === 'failed') {
        overlay = h('div', { style: s.termOverlay }, h('div', { style: s.termBox },
          h('div', { style: s.error }, error === null ? '打开终端失败。' : error),
          h('button', { type: 'button', style: s.primary, onClick: reopenTerm }, '重试')))
      } else if (phase === 'disconnected') {
        overlay = h('div', { style: s.termOverlay }, h('div', { style: s.termBox },
          h('div', null, '连接已断开（终端仍在服务器上运行）'),
          h('button', { type: 'button', style: s.primary, onClick: reconnectTerm }, '重连')))
      } else if (phase === 'exited') {
        overlay = h('div', { style: s.termOverlay }, h('div', { style: s.termBox },
          h('div', null, '终端已退出' + (exitCode !== null ? '（退出码 ' + exitCode + '）' : '')),
          h('button', { type: 'button', style: s.primary, onClick: reopenTerm }, '新终端')))
      }

      return h(
        'div',
        { style: s.termRoot },
        h(
          'div',
          { style: s.header, 'data-window-drag': '' },
          h('span', { style: s.dot(phase === 'running' ? true : phase === 'exited' || phase === 'failed' ? false : null) }),
          h('span', { style: s.title }, '远程终端'),
          h('span', { style: s.muted }, alias),
          h('span', { style: s.spacer }),
          phase === 'disconnected' ? h('button', {
            type: 'button',
            style: s.btn,
            onClick: reconnectTerm,
            title: '重连同一终端（仍在服务器上运行，重连后回放输出）',
          }, '重连') : null,
          h('button', {
            type: 'button',
            style: s.btn,
            onClick: closeTerminal,
            title: '结束服务器上的 SSH 会话并关闭终端',
          }, '关闭终端'),
        ),
        h(
          'div',
          { style: s.termBody },
          h('div', { ref: divRef, style: s.termFill }),
          overlay,
        ),
      )
    }

    /** Warning card for a failed or manual-action-required connect job. */
    function FailureCard({ stage, failure, onRetry, retrying }) {
      const manual = stage === 'manual-action-required'
      const detail = failure.detail === null || failure.detail === undefined ? {} : failure.detail
      const pids = Array.isArray(detail.pids) && detail.pids.length > 0 ? detail.pids.join(', ') : null
      return h(
        'div',
        { style: s.card },
        h('div', { style: s.cardTitle }, manual ? '⚠ 需人工处理' : '连接失败'),
        h('div', { style: s.cardText }, failure.error || (manual ? '远端状态需要人工确认。' : '连接失败')),
        manual && typeof detail.hint === 'string' && detail.hint !== ''
          ? h('div', { style: { ...s.cardText, opacity: 0.85 } }, detail.hint)
          : null,
        pids !== null ? h('div', { style: s.cardCode }, '涉及进程 PID：' + pids) : null,
        manual
          ? h('div', { style: { ...s.cardText, opacity: 0.7 } }, '本插件不会自动结束或重启远端进程。请人工确认并处理后，再重试连接。')
          : null,
        h(
          'div',
          { style: s.footer },
          h('button', { type: 'button', style: s.primary, disabled: retrying === true, onClick: onRetry }, retrying === true ? '重试中…' : '重试'),
        ),
      )
    }

    // ------------------------------------------------------- keep-alive store
    //
    // The layout's main slot renders ONLY the active entry, so RemoteDshPage
    // unmounts whenever the user navigates to a local session. Removing an
    // iframe from the DOM discards its browsing context (verified in Chromium:
    // contentDocument becomes null and re-appending reloads it), so the frame
    // must never leave the DOM while its session lives. FrameHost below is
    // registered into shell.overlay — a slot the shell renders unconditionally —
    // and owns the iframe; this module-level store is the bridge that survives
    // the page's unmount/remount. visibility:hidden keeps the frame alive while
    // preserving its layout size (also verified empirically).
    const frameStore = (() => {
      const initial = () => ({
        /** hostId -> { proxyUrl, sessionId, epoch, loaded } — one per live session. */
        frames: new Map(),
        /** Which session paints (null = picker / none). */
        activeId: null,
        /** Panel mounted AND the active frame should paint. */
        visible: false,
        /** Authoritative: the shell's active main panel is THIS panel (ctx.layout). */
        panelActive: false,
        hint: false,
        error: null,
        /** () => DOMRect|null — live stage-rect reader published by SessionView. */
        measure: null,
      })
      let state = initial()
      const listeners = new Set()
      const notify = () => { for (const fn of [...listeners]) fn() }
      const commit = next => { state = next; notify() }
      return {
        get: () => state,
        set(patch) { commit({ ...state, ...patch }) },
        subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn) } },
        /** Add/refresh a session's frame; reset loaded only when its identity changes. */
        upsertFrame(hostId, { proxyUrl, sessionId }) {
          const frames = new Map(state.frames)
          const prev = frames.get(hostId)
          const same = prev !== undefined && prev.proxyUrl === proxyUrl && prev.sessionId === sessionId
          frames.set(hostId, { proxyUrl, sessionId, epoch: prev === undefined ? 0 : prev.epoch, loaded: same ? prev.loaded : false })
          commit({ ...state, frames })
        },
        removeFrame(hostId) {
          if (!state.frames.has(hostId)) return
          const frames = new Map(state.frames)
          frames.delete(hostId)
          commit({ ...state, frames })
        },
        setFrameLoaded(hostId, loaded) {
          const prev = state.frames.get(hostId)
          if (prev === undefined || prev.loaded === loaded) return
          const frames = new Map(state.frames)
          frames.set(hostId, { ...prev, loaded })
          commit({ ...state, frames })
        },
        reset() { commit(initial()) },
      }
    })()

    /**
     * Per-host chrome view state (stage/failure/expanded/filesOpen),
     * remembered across host switches AND panel switches. Lost on full page
     * refresh, which re-adopts connected sessions from host /state instead.
     */
    const viewStates = new Map()
    /** Last active host, restored on panel-switch remount (not across refresh). */
    let lastActiveId = null
    /** Last active terminal tab (hostId), restored the same way: the terminal
     *  itself survives in termStore, so returning reattaches it with replay. */
    let lastActiveTermId = null

    /**
     * Persistent frame host, mounted in shell.overlay for the plugin's whole
     * lifetime. Renders ONE iframe PER live session, all kept in the DOM (all
     * kept alive); only the active one is visibility:visible. Each iframe is
     * keyed by (hostId, sessionId, proxyUrl, epoch): switching the active host
     * never remounts any frame, reload/death/new-session replaces only its own.
     * The shared container is position:absolute inside the overlay layer and
     * tracks the active stage rect in layer-relative coordinates (offsetParent),
     * correct even if an ancestor creates a containing block. A rAF loop while
     * visible follows the shell's animated column resizes without 60fps React.
     */
    function FrameHost() {
      const snap = React.useSyncExternalStore(frameStore.subscribe, frameStore.get)
      const boxRef = React.useRef(null)
      const entries = [...snap.frames.entries()]
      const signature = entries.map(([id, f]) => id + ':' + f.sessionId + ':' + f.epoch).join('|')
      // Paint only when the page wants it AND the shell confirms this panel is
      // the active main view. The layout signal is authoritative even if the
      // page's unmount cleanup is delayed or the panel stays mounted inactive.
      const show = snap.visible && snap.panelActive

      React.useLayoutEffect(() => {
        const box = boxRef.current
        if (box === null) return undefined
        if (!show) {
          box.style.left = '0px'
          box.style.top = '0px'
          box.style.width = '0px'
          box.style.height = '0px'
          box.style.visibility = 'hidden'
          box.style.pointerEvents = 'none'
          return undefined
        }
        const place = () => {
          if (!frameStore.get().panelActive || !frameStore.get().visible) {
            box.style.left = '0px'
            box.style.top = '0px'
            box.style.width = '0px'
            box.style.height = '0px'
            box.style.visibility = 'hidden'
            box.style.pointerEvents = 'none'
            return
          }
          const measure = frameStore.get().measure
          const rect = typeof measure === 'function' ? measure() : null
          if (rect === null || rect.width <= 0 || rect.height <= 0) {
            box.style.left = '0px'
            box.style.top = '0px'
            box.style.width = '0px'
            box.style.height = '0px'
            box.style.visibility = 'hidden'
            box.style.pointerEvents = 'none'
            return
          }
          // Layer-relative coords: the overlay layer is the positioned ancestor
          // (offsetParent); subtracting its rect cancels any ancestor transform.
          const parent = box.offsetParent
          const base = parent !== null && parent !== document.body ? parent.getBoundingClientRect() : { left: 0, top: 0 }
          box.style.left = (rect.left - base.left) + 'px'
          box.style.top = (rect.top - base.top) + 'px'
          box.style.width = rect.width + 'px'
          box.style.height = rect.height + 'px'
          box.style.visibility = 'visible'
          box.style.pointerEvents = 'auto'
        }
        place()
        let raf = 0
        const loop = () => { place(); raf = requestAnimationFrame(loop) }
        raf = requestAnimationFrame(loop)
        return () => {
          cancelAnimationFrame(raf)
          if (box) {
            box.style.left = '0px'
            box.style.top = '0px'
            box.style.width = '0px'
            box.style.height = '0px'
            box.style.visibility = 'hidden'
            box.style.pointerEvents = 'none'
          }
        }
      }, [show, snap.activeId, signature])

      if (entries.length === 0) return null
      return h(
        'div',
        {
          ref: boxRef,
          'data-dsh-remote-frame': PANEL_ID,
          // Constant style values: React only writes keys that change between
          // renders, so the imperative left/top/width/height survive re-renders.
          style: {
            position: 'absolute', left: 0, top: 0, width: 0, height: 0,
            overflow: 'hidden', zIndex: 0,
            visibility: show ? 'visible' : 'hidden',
            pointerEvents: show ? 'auto' : 'none',
          },
        },
        entries.map(([id, f]) => h('iframe', {
          key: id + ':' + f.sessionId + ':' + f.proxyUrl + ':' + f.epoch,
          src: f.proxyUrl,
          style: {
            position: 'absolute', inset: 0, width: '100%', height: '100%', border: 0, display: 'block',
            visibility: (show && id === snap.activeId) ? 'visible' : 'hidden',
            pointerEvents: (show && id === snap.activeId) ? 'auto' : 'none',
          },
          title: 'remote dsh',
          // The remote page is cross-origin to the dsh-app shell, so clipboard
          // permissions must be delegated explicitly.
          allow: 'clipboard-read; clipboard-write',
          onLoad: () => frameStore.setFrameLoaded(id, true),
        })),
        // The Esc hint and the error toast live HERE, above the iframes: the
        // page's main-slot stacking context paints below the overlay layer.
        show && snap.hint
          ? h('div', { style: { ...s.restore, position: 'absolute', top: '12px', zIndex: 2 } }, '已放大 · 按 Esc 退出')
          : null,
        show && snap.error !== null
          ? h('div', { style: { ...s.error, position: 'absolute', left: '16px', right: '16px', bottom: '16px', zIndex: 1 } }, snap.error)
          : null,
      )
    }

    /**
     * One host's session view, keyed by hostId so switching hosts remounts the
     * chrome (cheap) while the iframe lives on in FrameHost (kept alive). Chrome
     * state (stage/failure/expanded/filesOpen) is remembered per host
     * in the module-level viewStates map, so A→B→A restores A's exact view.
     */
    /**
     * Persistent tab bar above the session view / picker: one tab per
     * connected (non-hidden) server, ONE TAB PER LIVE TERMINAL, plus a
     * trailing "+" that opens the server list. Clicking a session tab enters
     * that server via the idempotent connect (no SPA reload, no SSH rebuild);
     * clicking a terminal tab switches to that host's SSH terminal, which
     * keeps running server-side the whole time. Terminal tabs are marked
     * ">_" instead of the session dot, so a host can show both at once.
     */
    function TabBar({ hosts, termTabs, activeId, activeTermId, busy, onEnter, onEnterTerm, onNew }) {
      const tabs = hosts.filter(host => host.connected === true && host.hidden !== true)
      return h(
        'div',
        // The shell's window-drag contract (ui-web base.css): a chrome row
        // marked data-window-drag becomes the macOS window's draggable
        // geometry; interactive children (buttons etc.) are excluded by the
        // same stylesheet. The conversation header does this — without the
        // marks, the window cannot be dragged while a remote panel is the
        // active main view (its top rows are OUR chrome, not the shell's).
        { style: s.tabBar, 'data-dsh-tabbar': PANEL_ID, 'data-window-drag': '' },
        tabs.map(host => h('button', {
          key: host.id,
          type: 'button',
          style: s.tab(activeTermId === null && activeId === host.id),
          disabled: busy === host.id,
          onClick: () => onEnter(host),
          title: '切换到 ' + (host.alias || host.label) + '（会话保持，不重连）',
        }, h('span', { style: s.tabDot }), h('span', null, host.alias || host.label))),
        termTabs.map(entry => h('button', {
          key: 'term:' + entry.id,
          type: 'button',
          style: s.tab(activeTermId === entry.id),
          onClick: () => onEnterTerm(entry),
          title: '切换到 ' + entry.alias + ' 的 SSH 终端（终端在服务器上保持运行，切换不中断）',
        }, h('span', { style: s.tabTermMark, 'aria-hidden': 'true' }, '>_'), h('span', null, entry.alias))),
        h('button', {
          type: 'button',
          style: s.tabAdd(activeTermId === null && activeId === null),
          onClick: onNew,
          title: '添加远程服务器 / 打开服务器列表',
        }, '+'),
      )
    }

    /**
     * One host's session view, keyed by hostId so switching hosts remounts the
     * chrome (cheap) while the iframe lives on in FrameHost (kept alive). Chrome
     * state (stage/failure/expanded/filesOpen) is remembered per host in the
     * module-level viewStates map, so A→B→A restores A's exact view. The host's
     * SSH terminal is NOT embedded here — it is its own TabBar tab; the 终端
     * button in the header switches to it (onOpenTerm).
     */
    function SessionView({ hostId, row, busy, onDisconnect, onRetry, onRestart, onOpenTerm }) {
      const cached = viewStates.get(hostId)
      const label = (row && row.label) || hostId.replace(/^openssh:/, '')
      const initStage = cached !== undefined ? cached.stage
        : (row && row.connected ? 'ready' : (row && isInFlight(row.stage) ? row.stage : 'idle'))
      const [stage, setStage] = React.useState(initStage)
      const [failure, setFailure] = React.useState(cached !== undefined ? cached.failure : null)
      const [expanded, setExpanded] = React.useState(cached !== undefined ? cached.expanded : false)
      const [filesOpen, setFilesOpen] = React.useState(cached !== undefined ? cached.filesOpen : false)
      const [elapsed, setElapsed] = React.useState(0)
      const [showHint, setShowHint] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [session, setSession] = React.useState(() => (
        row && row.connected && row.proxyUrl ? { proxyUrl: row.proxyUrl, sessionId: row.sessionId ?? null } : null
      ))
      const stageRef = React.useRef(null)

      // Remember this host's chrome across host switches and panel switches.
      React.useEffect(() => { viewStates.set(hostId, { stage, failure, expanded, filesOpen }) }, [hostId, stage, failure, expanded, filesOpen])

      const frameSnap = React.useSyncExternalStore(frameStore.subscribe, frameStore.get)
      const frameLoaded = frameSnap.frames.has(hostId) ? frameSnap.frames.get(hostId).loaded : false
      React.useEffect(() => {
        if (frameLoaded && session !== null) setStage('ready')
      }, [frameLoaded, session])

      const rowConnected = row ? row.connected : undefined
      const rowStage = row ? row.stage : undefined
      const rowProxy = row ? row.proxyUrl : undefined
      const rowSessionId = row ? row.sessionId : undefined
      const rowError = row ? row.error : undefined
      const rowDetail = row ? row.detail : undefined
      const settledFailure = failure !== null && (stage === 'failed' || stage === 'manual-action-required')

      // Adopt a live session from the authoritative row (covers remount before
      // /hosts loads, and reconciliation). Primitive deps avoid 4s re-runs.
      React.useEffect(() => {
        if (session === null && rowConnected === true && rowProxy && !settledFailure) {
          const next = { proxyUrl: rowProxy, sessionId: rowSessionId ?? null }
          setSession(next)
          frameStore.upsertFrame(hostId, next)
          setStage('ready')
        }
      }, [rowConnected, rowProxy, rowSessionId, session, settledFailure, hostId])

      // The host half dropped our session — restart closed it, or the session
      // died. Drop the local view and follow the row's stage: a restart shows
      // the 'restarting' progress and re-adopts the fresh session via polling.
      // (Row-driven on purpose: a pre-POST /state read could otherwise re-adopt
      // the OLD session mid-restart.)
      React.useEffect(() => {
        if (rowConnected === false && session !== null && rowStage !== 'idle') {
          frameStore.removeFrame(hostId)
          setSession(null)
          setFilesOpen(false)
          if (rowStage === 'failed' || rowStage === 'manual-action-required') {
            setStage(rowStage)
            setFailure({ error: rowError || '远端连接已断开，请重新连接', detail: rowDetail || null })
          } else {
            setStage(rowStage || 'connecting')
          }
        }
      }, [rowConnected, rowStage, rowError, rowDetail, session, hostId])

      // Poll an in-flight connect job (install can take minutes). The boolean
      // dep stays true across in-flight stage transitions, so the loop is not
      // restarted on every stage change.
      const polling = session === null && (isInFlight(stage) || (row !== undefined && isInFlight(row.stage)))
      React.useEffect(() => {
        if (!polling) return undefined
        let alive = true
        const tick = async () => {
          try {
            const state = await jsonOf(await fetch(API + '/state', { headers: { accept: 'application/json' } }))
            if (!alive) return
            const r = (state.hosts || []).find(item => item.id === hostId)
            if (r !== undefined) {
              setStage(r.stage || 'connecting')
              setElapsed(Math.round((r.sinceMs || 0) / 1000))
              if (r.stage === 'failed' || r.stage === 'manual-action-required') {
                setFailure({ error: r.error || '连接失败', detail: r.detail || null })
                return
              }
              if (r.proxyUrl) {
                const next = { proxyUrl: r.proxyUrl, sessionId: r.sessionId ?? null }
                setSession(next)
                frameStore.upsertFrame(hostId, next)
                return
              }
            }
          } catch { /* keep polling */ }
          if (alive) setTimeout(tick, 1500)
        }
        tick()
        return () => { alive = false }
      }, [polling, hostId])

      // Escape closes the maximized view (the gateway bridges Esc out of the
      // embedded frame via postMessage). Only the active SessionView is mounted.
      React.useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') setExpanded(false) }
        const onMessage = (event) => {
          const data = event.data
          if (data !== null && typeof data === 'object' && data.type === 'dsh-remote-esc') setExpanded(false)
        }
        window.addEventListener('keydown', onKey)
        window.addEventListener('message', onMessage)
        return () => {
          window.removeEventListener('keydown', onKey)
          window.removeEventListener('message', onMessage)
        }
      }, [])

      React.useEffect(() => {
        if (!expanded) { setShowHint(false); return undefined }
        setShowHint(true)
        const timer = setTimeout(() => setShowHint(false), 2500)
        return () => clearTimeout(timer)
      }, [expanded])

      // Publish the view intent to FrameHost before paint (no flash on
      // switch). The terminal no longer gates this: it is a separate tab, so
      // this view only leaves the iframe hidden while the transfer view is
      // open or a failure card shows — switching to a terminal tab unmounts
      // this component and its unmount cleanup hides the overlay anyway.
      React.useLayoutEffect(() => {
        if (session !== null && !filesOpen && !settledFailure) {
          frameStore.upsertFrame(hostId, session)
          frameStore.set({
            activeId: hostId,
            visible: true,
            hint: showHint,
            error,
            measure: () => (stageRef.current === null ? null : stageRef.current.getBoundingClientRect()),
          })
        } else {
          frameStore.set({ visible: false, hint: false, error: null, measure: null })
        }
      }, [hostId, session, filesOpen, settledFailure, showHint, error])

      // Unmount (host switch / navigate away): hide, keep the frame alive.
      // MUST be a layout effect: its cleanup runs synchronously during the
      // unmount commit, before paint. A passive useEffect cleanup flushes
      // asynchronously after paint, so a heavy conversation view mounting can
      // delay it and leave the overlay iframe painted over the local session
      // (the "frozen remote window" bug). Layout cleanup hides it pre-paint.
      React.useLayoutEffect(() => () => { frameStore.set({ visible: false, hint: false, measure: null }) }, [])

      const proxyUrl = session === null ? undefined : session.proxyUrl
      const chromeTop = document.documentElement.hasAttribute('data-windows-titlebar') ? 40 : 0
      const stageText = STAGE_TEXT[stage] || stage

      // 重启: confirm, then ask the host half. The POST response updates the
      // hosts row (connected false, stage 'restarting'), and the row-driven
      // drop effect above clears this view — only THEN does polling start, so
      // no stale /state read can re-adopt the OLD session mid-restart.
      const doRestart = () => {
        let confirmed = false
        try { confirmed = window.confirm('重启会终止远端 dsh web 进程并重新拉起，进行中的远端任务会被打断。确定重启？') } catch { confirmed = false }
        if (!confirmed) return
        if (typeof onRestart === 'function') onRestart(hostId)
      }

      return h(
        'div',
        { style: s.sessionRoot },
        expanded ? null : h(
          'div',
          { style: s.header, 'data-window-drag': '' },
          h('span', { style: s.dot(stage === 'ready' ? true : (stage === 'failed' || stage === 'manual-action-required') ? false : null) }),
          h('span', { style: s.title }, '远程 DSH'),
          h('span', { style: s.muted }, label),
          h('span', { style: s.muted }, stageText + (elapsed > 0 && stage !== 'ready' ? '（' + elapsed + 's）' : '')),
          h('span', { style: s.spacer }),
          h('button', {
            type: 'button',
            style: s.btn,
            disabled: proxyUrl === undefined,
            onClick: () => setFilesOpen(value => !value),
            title: '通过 SFTP 浏览、上传、下载远端文件',
          }, filesOpen ? '返回界面' : '文件'),
          h('button', {
            type: 'button',
            style: s.btn,
            // The terminal uses its own SSH connection, so it works without a
            // live GUI session (no connect pipeline, no remote DSH needed).
            // It lives in its own TabBar tab; this jumps to (or opens) it.
            onClick: () => onOpenTerm(row !== undefined ? row : { id: hostId, alias: label, label }),
            title: '打开该服务器的 SSH 终端标签页（独立于本会话运行，切换不中断）',
          }, '终端'),
          h('button', {
            type: 'button',
            style: s.btn,
            disabled: proxyUrl === undefined,
            onClick: () => doRestart(),
            title: '终止远端 dsh web 进程并重新拉起（远端装了插件/改了配置后用它生效；进行中的远端任务会被打断）',
          }, '重启'),
          h('button', { type: 'button', style: s.btn, onClick: () => setExpanded(value => !value) }, '放大'),
          h('button', {
            type: 'button',
            style: s.btn,
            onClick: () => { if (proxyUrl !== undefined) window.open(proxyUrl, '_blank', 'noopener') },
            title: '在独立浏览器窗口打开（剪贴板不受嵌入限制）',
          }, '在新窗口打开'),
          h('button', { type: 'button', style: s.btn, onClick: () => onDisconnect(hostId) }, '断开'),
        ),
        h(
          'div',
          // Expanded: fullscreen background + measurement anchor only (the frame
          // paints in shell.overlay at z 20), so sit just BELOW the overlay layer.
          // Unlike the collapsed tab row, the magnified view has no row of its own
          // below the seat band, so it keeps the left inset: the window-chrome
          // buttons stay visible and reachable over the remote view (Esc too).
          { ref: stageRef, style: expanded ? { ...s.body, position: 'fixed', left: 'var(--dsh-frame-leading-clearance, 0px)', right: 0, bottom: 0, top: chromeTop, zIndex: 19 } : s.body },
          proxyUrl !== undefined
            ? null
            : settledFailure
              ? h('div', { style: s.center },
                  h(FailureCard, {
                    stage,
                    failure,
                    retrying: busy === hostId,
                    onRetry: () => onRetry({ id: hostId, label }),
                  }))
              : h('div', { style: s.center },
                  stageText + (elapsed > 0 ? '（' + elapsed + 's）' : ''),
                  h('div', { style: { marginTop: '8px' } }, '首次连接一台新机器时，会先检查远端环境（默认 Node 不满足要求时会在 nvm 等版本管理器中自动查找可用的 Node 并记住），必要时侧装匹配版本的 DSH，再启动 dsh web；不会改动远端已有的 DSH。')),
          filesOpen ? h(TransferView, { hostId, onClose: () => setFilesOpen(false) }) : null,
          (proxyUrl === undefined || filesOpen) && error !== null && !settledFailure
            ? h('div', { style: { ...s.error, position: 'absolute', left: '16px', right: '16px', bottom: '16px' } }, error)
            : null,
        ),
      )
    }

    function RemoteDshPage() {
      const [hosts, setHosts] = React.useState([])
      const [busy, setBusy] = React.useState(null)
      const [tests, setTests] = React.useState({})
      const [error, setError] = React.useState(null)
      const [editing, setEditing] = React.useState(null)
      const [editForm, setEditForm] = React.useState({ webPort: '', profile: '', webLog: '', nodeBin: '', installProxy: '' })
      const [editError, setEditError] = React.useState(null)
      const [showHidden, setShowHidden] = React.useState(false)
      /**
       * The active terminal tab (hostId); null = a session tab / the picker is
       * active. One tab per host with a live server-side terminal; switching
       * tabs detaches the WebSocket while the shell keeps running, and coming
       * back reattaches with replay.
       */
      const [activeTermId, setActiveTermId] = React.useState(
        lastActiveTermId !== null && termStore.has(lastActiveTermId) ? lastActiveTermId : null,
      )
      const activeTermIdRef = React.useRef(activeTermId)
      React.useEffect(() => { activeTermIdRef.current = activeTermId; lastActiveTermId = activeTermId }, [activeTermId])
      /** Terminal tabs derive from termStore (observable) — never page state,
       *  so they survive this page's unmount exactly like the shells do. */
      const termSnap = React.useSyncExternalStore(termStore.subscribe, termStore.getSnapshot)
      const [activeId, setActiveId] = React.useState(lastActiveId)
      const activeIdRef = React.useRef(activeId)
      React.useEffect(() => {
        activeIdRef.current = activeId
        lastActiveId = activeId
        frameStore.set({ activeId })
      }, [activeId])

      /** Mirror host rows into the frame map: upsert connected, prune the rest. */
      const syncFrames = React.useCallback(rows => {
        const connectedIds = new Set()
        for (const r of rows) {
          if (r.connected === true && r.proxyUrl) {
            connectedIds.add(r.id)
            frameStore.upsertFrame(r.id, { proxyUrl: r.proxyUrl, sessionId: r.sessionId ?? null })
          }
        }
        for (const id of [...frameStore.get().frames.keys()]) {
          if (!connectedIds.has(id)) { frameStore.removeFrame(id); viewStates.delete(id) }
        }
      }, [])

      /** Mount-time adoption: keep the current host if live, else adopt one. */
      const reconcile = React.useCallback(rows => {
        syncFrames(rows)
        // A live terminal tab wins on remount: keep the terminal view, and let
        // the session reconcile run only when no terminal tab is active (or
        // its terminal is gone, in which case there is nothing to keep).
        if (activeTermIdRef.current !== null && termStore.has(activeTermIdRef.current)) return
        const usable = rows.filter(item => item.hidden !== true)
        const current = activeIdRef.current
        let row = current === null ? undefined : usable.find(item => item.id === current)
        const keepCurrent = row !== undefined && (row.connected === true || isInFlight(row.stage))
        if (!keepCurrent) {
          row = usable.find(item => item.connected === true && item.proxyUrl)
            ?? usable.find(item => isInFlight(item.stage))
        }
        setActiveId(row === undefined ? null : row.id)
      }, [syncFrames])

      const refresh = React.useCallback(withReconcile => {
        fetch(API + '/hosts', { headers: { accept: 'application/json' } })
          .then(jsonOf)
          .then(value => {
            const rows = Array.isArray(value.hosts) ? value.hosts : []
            setHosts(rows)
            setError(null)
            syncFrames(rows)
            if (withReconcile === true) reconcile(rows)
          })
          .catch(cause => setError(cause.message || String(cause)))
      }, [reconcile, syncFrames])

      React.useEffect(() => { refresh(true) }, [refresh])

      // Page-level watch: keep hosts + ALL frames fresh, so a NON-active session
      // dying prunes its frame (the active SessionView handles its own death via
      // its row prop). Runs only while the panel is mounted.
      React.useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const state = await jsonOf(await fetch(API + '/state', { headers: { accept: 'application/json' } }))
            if (!alive) return
            const rows = Array.isArray(state.hosts) ? state.hosts : []
            setHosts(rows)
            syncFrames(rows)
          } catch { /* keep watching */ }
          if (alive) setTimeout(tick, 4000)
        }
        const timer = setTimeout(tick, 4000)
        return () => { alive = false; clearTimeout(timer) }
      }, [syncFrames])

      // Navigating away unmounts this page: hide frames, keep them alive.
      // Layout effect (synchronous pre-paint cleanup) — see SessionView note.
      React.useLayoutEffect(() => () => { frameStore.set({ visible: false, hint: false, measure: null }) }, [])

      const connect = (host) => {
        setBusy(host.id)
        setError(null)
        // Entering a session tab leaves any active terminal tab: the shell
        // keeps running and its tab stays for reattachment.
        setActiveTermId(null)
        fetch(API + '/connect', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: host.id }),
        })
          .then(async response => ({ ok: response.ok, value: await jsonOf(response) }))
          .then(({ ok, value }) => {
            if (!ok) throw new Error(value.error || '连接失败')
            if (Array.isArray(value.hosts)) setHosts(value.hosts)
            if (value.alreadyConnected === true && value.proxyUrl) {
              frameStore.upsertFrame(host.id, { proxyUrl: value.proxyUrl, sessionId: value.sessionId ?? null })
            }
            setActiveId(host.id)
          })
          .catch(cause => setError(String(cause.message || cause)))
          .finally(() => setBusy(null))
      }

      /**
       * Open (or switch to) one host's terminal tab. A host without a live
       * terminal gets a pending (null-termId) entry so its tab appears at
       * once, while TerminalView's mount performs the actual /term/open.
       */
      const openTermTab = (host) => {
        if (host === undefined || host === null) return
        if (!termStore.has(host.id)) setTerm(host.id, { termId: null, streamOrigin: null, alias: host.alias || host.label })
        setActiveTermId(host.id)
      }

      /** 关闭终端 closed a tab: nothing is active, fall back to the picker. */
      const closeTermTab = (hostId) => {
        if (activeTermIdRef.current === hostId) setActiveTermId(null)
      }

      const disconnect = (hostId) => {
        frameStore.removeFrame(hostId)
        viewStates.delete(hostId)
        if (activeIdRef.current === hostId) setActiveId(null)
        fetch(API + '/disconnect', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: hostId }),
        }).then(() => refresh()).catch(() => {})
      }

      /**
       * Restart the REMOTE dsh web (user pressed 重启 — e.g. a plugin was just
       * installed inside the remote GUI). The host side closes our session,
       * SIGTERMs the port-matching dsh web and boots it again; SessionView
       * already dropped its local view, and its polling loop follows the job
       * through 'restarting' back to 'ready'.
       */
      const restart = (hostId) => {
        setError(null)
        fetch(API + '/restart', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: hostId }),
        })
          .then(async response => ({ ok: response.ok, value: await jsonOf(response) }))
          .then(({ ok, value }) => {
            if (!ok) throw new Error(value.error || '重启失败')
            if (Array.isArray(value.hosts)) setHosts(value.hosts)
          })
          .catch(cause => setError(String(cause.message || cause)))
      }

      /**
       * Panel-level hide/restore ("remove" a server from the list). Persisted
       * in the plugin's own settings store; ~/.ssh/config stays untouched.
       * Connected/in-flight hosts are guarded here (disabled button) AND
       * host-side (409), so a hidden host can never keep a live session.
       */
      const setHidden = (host, hidden) => {
        setError(null)
        fetch(API + '/hide', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: host.id, hidden }),
        })
          .then(async response => ({ ok: response.ok, value: await jsonOf(response) }))
          .then(({ ok, value }) => {
            if (!ok) throw new Error(value.error || '操作失败')
            setHosts(Array.isArray(value.hosts) ? value.hosts : [])
            if (hidden && activeIdRef.current === host.id) {
              frameStore.removeFrame(host.id)
              viewStates.delete(host.id)
              setActiveId(null)
            }
          })
          .catch(cause => setError(cause.message || String(cause)))
      }

      /** Open the inline settings editor for one OpenSSH alias. */
      const openSettings = (host) => {
        setEditing(host.alias)
        setEditError(null)
        setEditForm({
          webPort: String(host.webPort === undefined || host.webPort === null ? '' : host.webPort),
          profile: host.profile || '',
          webLog: host.webLog || '',
          installProxy: host.installProxy || '',
          nodeBin: host.nodeBin || '',
        })
      }

      const saveSettings = () => {
        if (editing === null) return
        setBusy('settings')
        setEditError(null)
        fetch(API + '/hosts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            alias: editing,
            webPort: Number(editForm.webPort),
            profile: editForm.profile,
            webLog: editForm.webLog.trim() === '' ? null : editForm.webLog.trim(),
            installProxy: editForm.installProxy,
            nodeBin: editForm.nodeBin.trim(),
          }),
        })
          .then(async response => ({ ok: response.ok, value: await jsonOf(response) }))
          .then(({ ok, value }) => {
            if (!ok) throw new Error(value.error || '保存失败')
            setHosts(Array.isArray(value.hosts) ? value.hosts : hosts)
            setEditing(null)
          })
          .catch(cause => setEditError(String(cause.message || cause)))
          .finally(() => setBusy(null))
      }

      /** Connectivity/environment probe; never installs or starts anything. */
      const test = (host) => {
        setTests(prev => ({ ...prev, [host.id]: { state: 'running', text: '正在测试 SSH 与环境…' } }))
        fetch(API + '/test', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: host.id }),
        })
          .then(jsonOf)
          .then(value => {
            if (value.ok !== true) {
              setTests(prev => ({ ...prev, [host.id]: { state: 'failed', ok: false, text: '测试失败：' + (value.error || '未知错误') } }))
              return
            }
            const parts = ['SSH 正常']
            parts.push(value.node ? 'Node ' + value.node + (value.nodeSource === 'discovered' ? '（自动发现）' : '') : 'Node 缺失')
            const runtime = value.sideRuntime || {}
            parts.push('侧装运行时 ' + (runtime.installed === true ? (runtime.version || '已安装') : '未安装'))
            parts.push(value.web && value.web.alive === true ? 'dsh web 运行中' : 'dsh web 未运行')
            if (value.action === 'attach') parts.push('可直接接管')
            else if (value.action === 'install-and-start') parts.push('将侧装并启动')
            else if (value.action === 'manual-action-required') parts.push('需人工处理：' + (value.reason || '远端状态需要人工确认'))
            parts.push(value.ms + 'ms')
            setTests(prev => ({ ...prev, [host.id]: { state: 'done', ok: value.action !== 'manual-action-required', text: parts.join(' · ') } }))
          })
          .catch(cause => setTests(prev => ({ ...prev, [host.id]: { state: 'failed', ok: false, text: '测试失败：' + (cause.message || cause) } })))
      }

      const visibleHosts = hosts.filter(host => host.hidden !== true)
      const hiddenHosts = hosts.filter(host => host.hidden === true)

      const aliasOf = hostId => {
        const row = hosts.find(item => item.id === hostId)
        return (row !== undefined && (row.alias || row.label)) || String(hostId).replace(/^openssh:/, '')
      }
      const activeTerm = activeTermId !== null ? termSnap.entries.get(activeTermId) : undefined

      // View chain: the active TERMINAL TAB, else the active session tab,
      // else the picker. Switching tabs unmounts the other views — every one
      // of them is keep-alive (iframe in FrameHost, shell on the host side).
      const content = activeTerm !== undefined
        ? h(TerminalView, {
            key: 'term:' + activeTermId,
            hostId: activeTermId,
            alias: activeTerm.alias || aliasOf(activeTermId),
            onClose: () => closeTermTab(activeTermId),
          })
        : activeId !== null
        ? h(SessionView, {
            key: activeId,
            hostId: activeId,
            row: hosts.find(host => host.id === activeId),
            busy,
            onDisconnect: disconnect,
            onRetry: connect, onRestart: restart,
            onOpenTerm: openTermTab,
          })
        : h(
          'div',
          { style: s.pickerRoot },
          h(
            'div',
            { style: s.header, 'data-window-drag': '' },
          h('span', { style: s.title }, '远程 DSH'),
          h('span', { style: s.muted }, 'OpenSSH 主机 · 复用 ~/.ssh/config'),
          h('span', { style: s.spacer }),
          hiddenHosts.length > 0
            ? h('button', { type: 'button', style: s.btn, onClick: () => setShowHidden(value => !value) },
                (showHidden ? '收起已隐藏' : '已隐藏') + ' (' + hiddenHosts.length + ')')
            : null,
          h('button', { type: 'button', style: s.btn, onClick: () => refresh() }, '刷新'),
        ),
        h(
          'div',
          { style: s.body },
          h(
            'div',
            { style: s.list },
            error !== null ? h('div', { style: s.error }, error) : null,
            hosts.length === 0
              ? h('div', { style: { ...s.muted, whiteSpace: 'normal', padding: '10px 2px' } }, '没有发现 SSH 主机。请在 ~/.ssh/config 中配置 Host 条目（本插件直接复用 OpenSSH 公钥/agent/known_hosts）。')
              : null,
            hosts.length > 0 && visibleHosts.length === 0
              ? h('div', { style: { ...s.muted, whiteSpace: 'normal', padding: '10px 2px' } }, '所有主机均已隐藏。点右上角「已隐藏」可恢复显示。')
              : null,
            visibleHosts.map(host => {
              const probe = tests[host.id]
              const inFlight = isInFlight(host.stage)
              const hideBlocked = host.connected === true || inFlight
              return h(
                'div',
                { key: host.id, style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                h(
                  'div',
                  { style: s.row },
                  h('div', { style: s.rowMain },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                      h('span', { style: { fontWeight: 600 } }, host.alias || host.label),
                      h('span', { style: s.badge }, 'OpenSSH'),
                      host.connected ? h('span', { style: { ...s.badge, color: 'var(--dsw-alias-state-success-primary, #3fb950)' } }, '已连接') : null,
                      inFlight ? h('span', { style: s.badge }, STAGE_TEXT[host.stage] || host.stage) : null,
                      host.stage === 'manual-action-required' ? h('span', { style: { ...s.badge, color: 'var(--dsw-alias-state-warn-primary, #e0a458)' } }, '需人工处理') : null),
                    h('div', { style: s.muted }, (host.profile || 'web') + ' · ' + host.webPort + ' · ' + (host.webLog || '自动')),
                  ),
                  h('button', { type: 'button', style: s.btn, onClick: () => test(host), disabled: probe !== undefined && probe.state === 'running' },
                    probe !== undefined && probe.state === 'running' ? '测试中…' : '测试'),
                  h('button', {
                    type: 'button',
                    style: s.btn,
                    onClick: () => openTermTab(host),
                    title: '为该服务器打开一个 SSH 终端标签页（不启动远程界面）',
                  }, '终端'),
                  host.connected
                    ? h('button', { type: 'button', style: s.primary, onClick: () => connect(host), disabled: busy === host.id, title: '进入该主机的实时画面（会话保持）' }, '进入')
                    : h('button', { type: 'button', style: s.primary, onClick: () => connect(host), disabled: busy === host.id }, busy === host.id ? '连接中…' : '连接'),
                  host.connected
                    ? h('button', { type: 'button', style: s.btn, onClick: () => disconnect(host.id) }, '断开')
                    : null,
                  h('button', { type: 'button', style: s.btn, onClick: () => openSettings(host), disabled: busy === 'settings' }, '设置'),
                  h('button', {
                    type: 'button',
                    style: s.btn,
                    onClick: () => setHidden(host, true),
                    disabled: hideBlocked,
                    title: hideBlocked ? '连接中的主机不能隐藏，请先断开' : '从面板列表隐藏（不改动 ~/.ssh/config，可随时恢复）',
                  }, '隐藏'),
                ),
                probe !== undefined && probe.text !== undefined
                  ? h('div', { style: { ...s.muted, whiteSpace: 'normal', paddingLeft: '14px', color: probe.ok ? 'var(--dsw-alias-state-success-primary, #3fb950)' : 'var(--dsw-alias-state-warn-primary, #e0a458)' } }, probe.text)
                  : null,
                editing === host.alias
                  ? h(
                      'div',
                      { style: s.form },
                      h(Field, { label: '远端 dsh web 端口' },
                        h('input', { style: s.input, type: 'number', min: 1, max: 65535, value: editForm.webPort, onChange: e => setEditForm({ ...editForm, webPort: e.target.value }) })),
                      h(Field, { label: 'profile 名称' },
                        h('input', { style: s.input, value: editForm.profile, onChange: e => setEditForm({ ...editForm, profile: e.target.value }), placeholder: 'web' })),
                      h(Field, { label: '远端日志路径（可选，留空自动）' },
                        h('input', { style: s.input, value: editForm.webLog, onChange: e => setEditForm({ ...editForm, webLog: e.target.value }), placeholder: '~/.dsh/logs/dsh-web.log' })),
                      h(Field, { label: '远端 Node bin 目录（可选，如 ~/.nvm/versions/node/v24.13.0/bin）' },
                        h('input', { style: s.input, value: editForm.nodeBin, onChange: e => setEditForm({ ...editForm, nodeBin: e.target.value }), placeholder: '留空用远端默认 PATH；不满足时自动搜索 nvm 等' })),
                      h(Field, { label: '安装用代理（可选，如 http://127.0.0.1:7890）' },
                        h('input', { style: s.input, value: editForm.installProxy, onChange: e => setEditForm({ ...editForm, installProxy: e.target.value }) })),
                      editError !== null ? h('div', { style: { ...s.error, gridColumn: '1 / -1' } }, editError) : null,
                      h('div', { style: { gridColumn: '1 / -1', display: 'flex', gap: '10px', justifyContent: 'flex-end' } },
                        h('button', { type: 'button', style: s.btn, onClick: () => { setEditing(null); setEditError(null) } }, '取消'),
                        h('button', { type: 'button', style: s.primary, onClick: saveSettings, disabled: busy === 'settings' }, busy === 'settings' ? '保存中…' : '保存')),
                    )
                  : null,
              )
            }),
            showHidden && hiddenHosts.length > 0
              ? h(
                  'div',
                  { style: { ...s.section, marginTop: '6px' } },
                  h('div', { style: s.sectionTitle }, '已隐藏的主机', h('span', { style: s.muted }, '仅从面板隐藏，~/.ssh/config 未改动')),
                  hiddenHosts.map(host => h(
                    'div',
                    { key: host.id, style: { ...s.row, opacity: 0.75 } },
                    h('div', { style: s.rowMain },
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                        h('span', { style: { fontWeight: 600 } }, host.alias || host.label),
                        h('span', { style: s.badge }, '已隐藏')),
                      h('div', { style: s.muted }, (host.profile || 'web') + ' · ' + host.webPort)),
                    h('button', { type: 'button', style: s.btn, onClick: () => setHidden(host, false) }, '恢复'),
                  )),
                )
              : null,
          ),
        ),
        )

      return h(
        'div',
        { style: s.page, 'data-dsh-plugin': PANEL_ID },
        h(TabBar, {
          hosts,
          termTabs: [...termSnap.entries].map(([id, rec]) => ({ id, alias: rec.alias || aliasOf(id) })),
          activeId, activeTermId, busy,
          onEnter: connect,
          onEnterTerm: entry => setActiveTermId(entry.id),
          // "+" promises the server list: leave any terminal tab (it stays
          // rendered as a tab, its shell keeps running), just show the picker.
          onNew: () => { setActiveTermId(null); setActiveId(null) },
        }),
        content,
      )
    }

    exports.inject = ['slots', 'layout']

    exports.apply = (ctx) => {
      const disposers = []
      // Authoritative panel-active signal from the shell (ctx.layout.panelInfo).
      // Hide the kept-alive overlay the moment the active main panel is not this
      // one — independent of component unmount timing, which proved unreliable.
      const syncPanelActive = () => {
        const observable = ctx.layout && ctx.layout.panelInfo
        const info = observable && typeof observable.getSnapshot === 'function' ? observable.getSnapshot() : null
        const active = info !== null && info !== undefined && info.activePanelId === PANEL_ID
        frameStore.set(active
          ? { panelActive: true }
          : { panelActive: false, visible: false, hint: false, measure: null })
      }
      try {
        const slots = ctx.slots
        disposers.push(slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 45,
          label: () => '远程 DSH',
        }, RemoteDshIcon)))
        disposers.push(slots.inject('main', () => slots.register({
          name: 'main',
          key: PANEL_ID,
        }, RemoteDshPage)))
        // shell.overlay is rendered unconditionally by the app frame, so the
        // frame host survives panel switches (wildcard entry, no key). Disposal
        // unmounts it → React removes the iframe → no leaked browsing context.
        disposers.push(slots.inject('shell.overlay', () => slots.register({
          name: 'shell.overlay',
          id: PANEL_ID + '-frame-host',
        }, FrameHost)))
        const observable = ctx.layout && ctx.layout.panelInfo
        if (observable && typeof observable.subscribe === 'function') {
          syncPanelActive()
          disposers.push(observable.subscribe(syncPanelActive))
        } else {
          // No layout service (older shell): fall back to unmount-driven hiding.
          frameStore.set({ panelActive: true })
        }
      } catch (error) {
        console.warn('[remote-dsh-openssh] panel registration failed:', error)
      }
      ctx.effect(() => () => {
        for (const dispose of disposers.splice(0)) {
          try { dispose() } catch { /* already gone */ }
        }
        frameStore.reset()
        viewStates.clear()
        termStore.clear()
        lastActiveId = null
        lastActiveTermId = null
      })
    }

    return module.exports
  },
})