/**
 * chimera-memory panel client（DSH 0.3.0-rc.2）：
 *   - conversation.chat.turnTail：只保留紧凑「本轮召回」；不再挂 ProjectTree。
 *   - conversation.session.header.utilities (order -9)：16px 纯图标「记忆」入口，红点只在 pending>0 时出现。
 *   - shell.overlay：DSH 内部右侧抽屉（420px），Tab1 待审提案 / Tab2 项目记忆。
 * 所有表面/文字/边框/圆角/阴影引用宿主 --dsw-* token；不 window.open，不向主会话注入。
 */
window.__ModuleLoader__.load({
  id: '@local/chimera-memory-panel',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const API = 'http://127.0.0.1:17890';

    // ------------------------------------------------------------ shared state (header entry ↔ drawer ↔ turnTail)
    const shared = {
      sessionId: '',
      openFile: null,
      open: false,
      modelSettingsOpen: false,
      modelSettingsRev: 0,
      floatOpen: false, // 停靠偏好（宽屏可停靠时持久展开，等价于原生 SessionPanel pinned）
      floatOverlaySession: '', // 窄屏/右侧栏打开时的临时浮层会话 ID（等价于原生 SessionPanel overlay）
      floatMode: 'hidden', // 当前呈现形态：'hidden' | 'docked' | 'overlay'
      floatVisible: false, // 当前是否真的显示（floatMode !== 'hidden'）
      floatPeek: false, // 兼容保留字段
      neuralThemeMode: (() => { try { const v = window.localStorage.getItem('chimera.neuralView.theme'); return (v === 'ink' || v === 'obsidian') ? v : ''; } catch (e) { return ''; } })(),
      tab: 'pending',
      pendingCount: 0,
      pendingItems: [],
      _tabChosen: false,
      listeners: new Set(),
      emit() { for (const f of [...this.listeners]) { try { f(); } catch (e) { /* ignore */ } } },
      subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
      setSession(id, openFile) {
        const next = String(id || '');
        let changed = false;
        if (typeof openFile === 'function' && this.openFile !== openFile) { this.openFile = openFile; changed = true; }
        if (next && next !== this.sessionId) {
          const had = this.sessionId !== '';
          this.sessionId = next;
          // 切会话：旧会话的 openFile 不能留给新会话；临时浮层随切会话自动收起（与原生 SessionPanel 一致）。
          if (typeof openFile !== 'function' && had) this.openFile = null;
          if (this.floatOverlaySession && this.floatOverlaySession !== next) this.floatOverlaySession = '';
          this._tabChosen = false; // 新会话重新按 pending 状况决定默认 Tab
          changed = true;
        }
        if (changed) this.emit();
      },
      resetTab() { this._tabChosen = false; this.tab = this.pendingCount > 0 ? 'pending' : 'project'; this.emit(); },
      setFloatOpen(v) {
        const next = !!v;
        if (this.floatOpen === next) return;
        this.floatOpen = next;
        if (!next) this.floatPeek = false;
        if (next) { this.resetTab(); this.refreshPending(); }
        this.emit();
      },
      setFloatOverlaySession(sid) {
        const next = String(sid || '');
        if (this.floatOverlaySession === next) return;
        this.floatOverlaySession = next;
        if (next) { this.resetTab(); this.refreshPending(); }
        this.emit();
      },
      clearOverlay() {
        if (!this.floatOverlaySession) return;
        this.floatOverlaySession = '';
        this.emit();
      },
      setFloatMode(mode) {
        const m = (mode === 'docked' || mode === 'overlay') ? mode : 'hidden';
        const vis = m !== 'hidden';
        if (this.floatMode === m && this.floatVisible === vis) return;
        this.floatMode = m;
        this.floatVisible = vis;
        this.emit();
      },
      setFloatPeek(v) { if (this.floatPeek !== !!v) { this.floatPeek = !!v; this.emit(); } },
      setFloatVisible(v) { if (this.floatVisible !== !!v) { this.floatVisible = !!v; this.emit(); } },
      toggle() {
        this.open = !this.open;
        if (this.open) {
          this.tab = this.pendingCount > 0 ? 'pending' : 'project';
          this.refreshPending();
        }
        this.emit();
      },
      close() { if (this.open) { this.open = false; this.emit(); } },
      openModelSettings() { if (!this.modelSettingsOpen) { this.modelSettingsOpen = true; this.emit(); } },
      closeModelSettings() { if (this.modelSettingsOpen) { this.modelSettingsOpen = false; this.emit(); } },
      notifyModelSettingsSaved() { this.modelSettingsRev = (this.modelSettingsRev || 0) + 1; this.emit(); },
      setTab(tab) { this._tabChosen = true; if (this.tab !== tab) { this.tab = tab; this.emit(); } },
      async refreshPending() {
        try {
          const r = await fetch(API + '/pending', { headers: { accept: 'application/json', 'x-chimera-client': '1' }, credentials: 'omit' });
          const j = await r.json();
          if (j && j.ok === true) {
            this.pendingCount = Number(j.count) || 0;
            this.pendingItems = Array.isArray(j.items) ? j.items : [];
            if (!this._tabChosen) this.tab = this.pendingCount > 0 ? 'pending' : 'project';
            this.emit();
          }
        } catch (e) { /* 服务未起时静默；入口不报错 */ }
      },
      startPolling() {
        if (this._timer) return;
        this._timer = setInterval(() => { this.refreshPending(); }, 30000);
        this.refreshPending();
      },
      // ---- UI Spec v2: 零轮询激活链路（noteTurn 单调门控 + 150ms 防抖） ----
      fullscreenOpen: false,
      graphVersion: 0,
      focusMemoryId: '',
      focusSeq: 0,
      _turnSnap: null,
      _turnPending: null,
      _turnTimer: null,
      _turnListeners: new Set(),
      onTurn(fn) { this._turnListeners.add(fn); return () => this._turnListeners.delete(fn); },
      noteTurn(sessionId, turnNoRaw, data) {
        try {
          const sid = String(sessionId || '');
          if (!sid) return;
          if (this.sessionId && sid !== this.sessionId) return; // 仅接受当前会话
          let t = turnNumber(turnNoRaw);
          if (t === null && data) t = turnNumber(data.turn);
          if (t === null) return;
          const cur = this._turnSnap;
          if (cur && cur.sessionId === sid && t < cur.turn) return; // 单调：更小的轮次丢弃
          if (this._turnPending && this._turnPending.sessionId === sid && t < this._turnPending.turn) return;
          this._turnPending = { sessionId: sid, turn: t, data: data || null };
          if (this._turnTimer) clearTimeout(this._turnTimer);
          this._turnTimer = setTimeout(() => {
            this._turnTimer = null;
            const p = this._turnPending; this._turnPending = null;
            if (!p) return;
            const prev = this._turnSnap;
            if (prev && prev.sessionId === p.sessionId && p.turn < prev.turn) return;
            const sameSessionNewer = !!prev && prev.sessionId === p.sessionId && p.turn > prev.turn;
            this._turnSnap = { sessionId: p.sessionId, turn: p.turn, data: p.data, at: Date.now() };
            // 图谱版本失效：气泡关闭/折叠时无人接收通知，下次展开靠版本差重新拉图（不发请求、不播放）
            this.graphVersion = (this.graphVersion || 0) + 1;
            // 首屏批量挂载的首次稳定快照只静默记录；之后同会话更大的新轮次才通知星图重播
            if (sameSessionNewer) { for (const f of [...this._turnListeners]) { try { f(this._turnSnap); } catch (e) { /* ignore */ } } }
          }, 150);
        } catch (e) { /* ignore */ }
      },
      setFullscreenOpen(v) { const next = !!v; if (this.fullscreenOpen !== next) { this.fullscreenOpen = next; this.emit(); } },
      bumpGraph() { this.graphVersion = (this.graphVersion || 0) + 1; this.emit(); },
      focusMemory(id) {
        if (!id) return;
        this.focusMemoryId = String(id);
        this.focusSeq = (this.focusSeq || 0) + 1;
        this.setTab('project');
        this.emit();
      },
    };
    function useShared() {
      const [, force] = React.useState(0);
      React.useEffect(() => shared.subscribe(() => force((x) => x + 1)), []);
      return shared;
    }
    async function api(path, opts) {
      const o = opts || {};
      const headers = Object.assign({ accept: 'application/json', 'x-chimera-client': '1' }, o.body ? { 'content-type': 'application/json' } : {}, o.headers || {});
      const r = await fetch(API + path, Object.assign({}, o, { headers, credentials: 'omit' }));
      let j = null;
      try { j = await r.json(); } catch (e) { j = null; }
      return { ok: r.ok && !!j && j.ok !== false, status: r.status, data: j };
    }

    // ------------------------------------------------------------ helpers
    function turnNumber(turn) {
      if (typeof turn === 'number') return turn;
      if (typeof turn === 'string' && turn.trim() !== '') { const n = Number(turn); return Number.isFinite(n) ? n : null; }
      if (turn && typeof turn === 'object') { const v = turn.turn ?? turn.index ?? turn.number ?? turn.no; return typeof v === 'number' ? v : null; }
      return null;
    }
    function isLoopbackBase(url) {
      try {
        const h = new URL(String(url || '')).hostname.toLowerCase();
        return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
      } catch (e) { return false; }
    }
    function statusText(status) {
      if (status === 'common') return '常识 · 必带';
      if (status === 'injected') return '已注入';
      if (status === 'deduped') return '未采用 · 合并';
      return '未采用';
    }
    const OP_LABEL = { CREATE: '新建', SUPERSEDE: '覆盖旧条', UPDATE_REV: '更新', PROMOTE_GLOBAL: '升级全局', APPEND_EVIDENCE: '追加证据', NOOP: '无操作' };
    const MUT_LABEL = { rule: '规则', decision: '决议', state: '状态', fact: '事实', lesson: '经验', requirement: '要求', procedure: '流程', warning: '警示', constraint: '约束', preference: '偏好', project: '项目', env: '环境' };
    const SCOPE_LABEL = { project: '项目', global: '全局', common: '常识', session: '会话' };
    function fmtTime(v) { return String(v || '').slice(0, 16).replace('T', ' '); }
    function shortText(s, n) { const a = Array.from(String(s || '')); return a.length <= n ? a.join('') : a.slice(0, n).join('') + '…'; }
    function formatBody(text) {
      return String(text || '')
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .replace(/^\s*[-*]\s+/gm, '• ')
        .trim();
    }

    // ------------------------------------------------------------ injected CSS (host tokens only)
    const CSS_TEXT = `
.chimera-entry{position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.chimera-entry:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.chimera-entry[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.chimera-entry:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.chimera-entry-badge{position:absolute;top:1px;right:1px;min-width:13px;height:13px;padding:0 3px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;border-radius:999px;background:var(--dsw-alias-state-error-primary,#dc2626);color:var(--dsw-alias-label-primary-inverted,#fff);font:600 9px/13px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.chimera-float{display:flex;flex-direction:column;box-sizing:border-box;overflow:hidden;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);box-shadow:var(--dsw-elevation-panel);pointer-events:auto;font:12px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;animation:chimera-float-in 160ms cubic-bezier(.4,0,.2,1);transition:top 160ms cubic-bezier(.4,0,.2,1),right 160ms cubic-bezier(.4,0,.2,1),height 160ms cubic-bezier(.4,0,.2,1),width 160ms cubic-bezier(.4,0,.2,1)}
.chimera-float.chimera-float-overlay{z-index:24;box-shadow:var(--dsw-elevation-overlay,var(--dsw-elevation-panel,0 12px 32px rgba(0,0,0,.16)))}
@keyframes chimera-float-in{from{transform:translateX(8px);opacity:0}to{transform:none;opacity:1}}
@media (prefers-reduced-motion: reduce){.chimera-float{animation:none;transition:none}}
.chimera-tooltip{position:fixed;z-index:1100;display:inline-flex;align-items:center;max-width:min(50vw,calc(100vw - 24px));box-sizing:border-box;padding:3px 7px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-tooltip-bg);color:var(--dsw-alias-tooltip-label);font:13px/20px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;white-space:nowrap;pointer-events:none;animation:chimera-tip-in 150ms ease}
@keyframes chimera-tip-in{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion: reduce){.chimera-tooltip{animation:none}}
.chimera-float-head{display:flex;align-items:center;gap:6px;padding:8px 10px 4px;flex:none}
.chimera-float-close{width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font-size:16px;line-height:20px;cursor:pointer;flex:none}
.chimera-float-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.chimera-row-badge{display:inline-flex;align-items:center;flex:none;height:16px;padding:0 6px;margin-left:5px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover-danger,rgba(236,19,19,.06));color:var(--dsw-alias-state-error-primary,#dc2626);font:600 10px/16px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;white-space:nowrap;letter-spacing:.01em}
.chimera-float-close:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.chimera-float-settings{height:24px;padding:0 7px;display:inline-flex;align-items:center;gap:3px;flex:none;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:500 11px/24px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;white-space:nowrap}
.chimera-float-settings:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.chimera-float-settings:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.chimera-drawer-mask{position:fixed;left:0;right:0;top:48px;bottom:0;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.24));pointer-events:auto;animation:chimera-fade-in 120ms ease-out}
.chimera-drawer{position:fixed;top:56px;right:12px;bottom:16px;width:420px;max-width:calc(100vw - 24px);box-sizing:border-box;display:flex;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);box-shadow:var(--dsw-elevation-panel);pointer-events:auto;font:13px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;animation:chimera-slide-in 160ms cubic-bezier(.4,0,.2,1)}
@keyframes chimera-slide-in{from{transform:translateX(16px);opacity:0}to{transform:none;opacity:1}}
@keyframes chimera-fade-in{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion: reduce){.chimera-drawer,.chimera-drawer-mask{animation:none}}
.chimera-card{border:0.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);transition:background-color 120ms ease}
.chimera-mem-card{display:block;width:100%;box-sizing:border-box;text-align:left;padding:9px 11px;margin:0 0 7px;cursor:pointer;color:inherit;font:inherit}
.chimera-mem-card:hover{background:var(--dsw-alias-interactive-bg-hover)}
.chimera-mem-card:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.chimera-btn{display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 12px;border-radius:var(--dsw-radius-sm);border:0.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:500 12px/18px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.chimera-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.chimera-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.chimera-btn:disabled{opacity:.5;cursor:default}
.chimera-btn-primary{border-color:transparent;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-state-business-primary,var(--dsw-alias-label-primary))}
.chimera-tab{height:30px;padding:0 10px;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:500 13px/18px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.chimera-tab:hover{color:var(--dsw-alias-label-primary)}
.chimera-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-label-primary))}
.chimera-tab:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.chimera-pill{height:26px;padding:0 10px;border-radius:999px;border:0.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:500 12px/18px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.chimera-pill[aria-pressed="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l3)}
.chimera-pill:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.chimera-input{width:100%;box-sizing:border-box;height:30px;padding:0 9px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:12px/18px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.chimera-input::placeholder{color:var(--dsw-alias-label-tertiary)}
.chimera-input:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.chimera-recall-more{color:var(--dsw-alias-label-tertiary)}
.chimera-recall-more:hover{color:var(--dsw-alias-label-secondary)}
.chimera-recall-more:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px;border-radius:4px}
`;

    // ------------------------------------------------------------ turnTail: compact recall only
    function RecallPanel(props) {
      const [data, setData] = React.useState(null);
      const [open, setOpen] = React.useState(false);
      // 展开时默认只展开「已注入」；「未采用」折叠，点分组头再展开，避免一次倒出八行以上。
      const [unusedOpen, setUnusedOpen] = React.useState(false);
      const turnNo = turnNumber(props.turn);
      const sessionId = props.sessionId || (props.turn && props.turn.sessionId) || '';
      React.useEffect(() => { shared.setSession(sessionId, props.openFile); }, [sessionId, props.openFile]);
      React.useEffect(() => {
        let alive = true;
        const q = new URLSearchParams();
        if (sessionId) q.set('sessionId', sessionId);
        if (turnNo !== null) q.set('turn', String(turnNo)); else q.set('last', '1');
        fetch(API + '/turn?' + q.toString(), { headers: { accept: 'application/json', 'x-chimera-client': '1' }, credentials: 'omit' })
          .then((r) => r.json()).then((j) => { if (alive) { setData(j); try { shared.noteTurn(sessionId, turnNo, j); } catch (e) { /* ignore */ } } })
          .catch(() => { if (alive) setData({ ok: false, error: 'FETCH_FAILED' }); });
        return () => { alive = false; };
      }, [sessionId, turnNo]);
      if (!data) return null;
      if (data.ok !== true) return h('div', { style: { margin: '6px 0 2px', font: '12px/1.6 system-ui,sans-serif', color: 'var(--dsw-alias-state-warn-primary, #b45309)' } }, '记忆面板：' + (data.error || '无数据'));
      if (!Array.isArray(data.items) || data.items.length === 0) {
        return h('div', { style: { margin: '6px 0 2px', font: '12px/1.6 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif' } },
          h('button', { type: 'button', disabled: true, style: { border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', borderRadius: 999, padding: '2px 10px', font: 'inherit', cursor: 'default' } }, '记忆 · 本轮无召回'));
      }
      const used = data.items.filter((x) => x.status === 'injected' || x.status === 'common');
      const unused = data.items.filter((x) => x.status !== 'injected' && x.status !== 'common');
      const scoreOf = (x) => (typeof x.score === 'number' ? x.score : -1);
      used.sort((a, b) => { const ac = a.status === 'common' ? 0 : 1; const bc = b.status === 'common' ? 0 : 1; return ac !== bc ? ac - bc : scoreOf(b) - scoreOf(a); });
      unused.sort((a, b) => scoreOf(b) - scoreOf(a));
      const label = '记忆 · 本轮召回 ' + data.items.length + ' 条（注入 ' + used.length + ' 条）';

      const styles = {
        wrap: { margin: '6px 0 2px', font: '12px/1.6 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif', color: 'var(--dsw-alias-label-secondary)' },
        toggle: { border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit', borderRadius: 999, padding: '2px 10px', cursor: 'pointer', font: 'inherit' },
        list: { marginTop: 6, border: '0.5px solid var(--dsw-alias-border-l1, rgba(127,127,127,.2))', borderRadius: 'var(--dsw-radius-lg)', padding: '4px 8px', maxWidth: 860 },
        group: { padding: '6px 2px 2px', fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', letterSpacing: '.02em' },
        groupCut: { marginTop: 8, paddingTop: 8, borderTop: '1px dashed var(--dsw-alias-border-l1, rgba(127,127,127,.28))' },
        groupToggle: { display: 'block', width: '100%', boxSizing: 'border-box', padding: '8px 2px 2px', borderLeft: 0, borderRight: 0, borderBottom: 0, background: 'transparent', cursor: 'pointer', font: 'inherit', textAlign: 'left' },
        row: { padding: '6px 2px', borderTop: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.14))' },
        rowFirst: { padding: '6px 2px' },
        head: { display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 },
        meta: { marginLeft: 'auto', flex: 'none', whiteSpace: 'nowrap', fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' },
        summary: { marginTop: 2, fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        summaryCut: { marginTop: 2, fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.6 },
      };

      const openFn = typeof props.openFile === 'function' ? props.openFile : shared.openFile;
      const renderItem = (it, dim, first) => {
        const isCommon = it.status === 'common';
        const p = typeof it.score === 'number' && !isCommon ? it.score.toFixed(2) : '';
        const canOpen = typeof it.path === 'string' && it.path.length > 0 && typeof openFn === 'function';
        const scopeLabel = it.scopeLabel || (it.scope === 'global' ? 'Global' : '');
        const scopeColor = it.scopeColor || (it.scope === 'global' ? '#3b82f6' : '#8b5cf6');
        const scopeStyle = {
          display: 'inline-flex', alignItems: 'center', gap: 3, flex: 'none',
          padding: '0 6px', borderRadius: 999, fontSize: 10, lineHeight: '16px',
          color: scopeColor, border: '1px solid ' + scopeColor + '55', background: scopeColor + '14',
        };
        const dotStyle = { width: 6, height: 6, borderRadius: 999, background: scopeColor, display: 'inline-block', flex: 'none' };
        const meta = statusText(it.status) + (p ? ' · 相关度 ' + p : '');
        const titleStyle = {
          border: 0, background: 'transparent', cursor: canOpen ? 'pointer' : 'default', padding: 0, font: 'inherit', textAlign: 'left',
          flex: '1 1 auto', minWidth: 0, display: 'flex', alignItems: 'center', gap: 6,
          color: dim ? 'var(--dsw-alias-label-tertiary)' : 'var(--dsw-alias-label-primary)',
          opacity: dim ? 0.72 : 1,
        };
        return h('div', { key: it.id, style: first ? styles.rowFirst : styles.row }, [
          h('div', { key: 'head', style: styles.head }, [
            h('button', {
              key: 'title', type: 'button', disabled: !canOpen,
              title: canOpen ? '打开原文：' + it.path : '这条没有正文',
              style: titleStyle,
              onClick: () => { if (canOpen) openFn(it.path); },
            }, [
              // 有来源气泡时不再重复画圆点；仅无气泡的旧条目回退到圆点标识。
              scopeLabel ? null : h('span', { key: 'bullet', style: { flex: 'none' } }, isCommon ? '◆' : '●'),
              scopeLabel ? h('span', { key: 'scope', style: scopeStyle }, [
                h('span', { key: 'dot', style: dotStyle }, null),
                scopeLabel,
              ]) : null,
              h('span', { key: 't', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textDecoration: dim ? 'line-through' : 'none' } }, it.title || ''),
            ]),
            h('span', { key: 'meta', style: styles.meta }, meta),
          ]),
          h('div', { key: 'sum', style: dim ? styles.summaryCut : styles.summary }, it.summary || ''),
        ]);
      };

      const body = [];
      body.push(h('div', { key: 'g-used', style: styles.group }, '已注入 · ' + used.length + ' 条'));
      used.forEach((it, i) => body.push(renderItem(it, false, i === 0)));
      if (unused.length > 0) {
        body.push(h('button', {
          key: 'g-unused', type: 'button', 'aria-expanded': unusedOpen, className: 'chimera-recall-more',
          style: Object.assign({}, styles.group, styles.groupCut, styles.groupToggle),
          onClick: () => setUnusedOpen((v) => !v),
        }, (unusedOpen ? '▾ ' : '▸ ') + '未采用 · ' + unused.length + ' 条'));
        if (unusedOpen) unused.forEach((it, i) => body.push(renderItem(it, true, i === 0)));
      }
      return h('div', { style: styles.wrap }, [
        h('button', { key: 'toggle', type: 'button', style: styles.toggle, 'aria-expanded': open, onClick: () => setOpen((v) => { const next = !v; if (!next) setUnusedOpen(false); return next; }) }, (open ? '▾ ' : '▸ ') + label),
        open ? h('div', { key: 'list', style: styles.list }, body) : null,
      ]);
    }

    // ------------------------------------------------------------ native session panel helpers
    function nativeToggleFor(sessionId) {
      if (sessionId) {
        const byId = document.getElementById('dsh-session-panel-toggle-' + sessionId);
        if (byId) return byId;
      }
      return document.querySelector('[data-session-panel-toggle]');
    }
    /** AppFrame 根节点：data-rightbar-collapsed 缺失 = 右侧栏已打开（宿主会让原生会话面板收回）。 */
    function appFrameEl() {
      const overlay = document.querySelector('[data-shell-overlay]');
      if (!overlay) return null;
      let el = overlay.parentElement;
      for (let i = 0; el && i < 6; i++) {
        if (el.hasAttribute && el.hasAttribute('data-rightbar-collapsed')) return el;
        if (el.querySelector && el.querySelector(':scope > [data-rightbar-col]')) return el;
        el = el.parentElement;
      }
      return overlay.parentElement;
    }
    function isRightbarOpen() {
      // ① 多信号：宿主右侧栏真实 DOM 面板可见宽度（最可靠；属性值可能为 "true"/"false"/缺失）
      try {
        const panels = document.querySelectorAll('[data-sidebar-right-panel][data-sidebar-right-open]');
        for (const p of panels) {
          if (p.closest('[hidden], [aria-hidden="true"]')) continue;
          const r = p.getBoundingClientRect();
          if (r.width > 20 && r.height > 20) return true;
        }
        const cols = document.querySelectorAll('[data-rightbar-col]');
        for (const c of cols) {
          const r = c.getBoundingClientRect();
          if (r.width > 20 && r.right > window.innerWidth - 24) return true;
        }
      } catch (e) { /* ignore */ }
      // ② 回退：AppFrame 根属性。宿主仅在右侧栏收起时写 data-rightbar-collapsed="true"，展开时移除。
      const frame = appFrameEl();
      if (!frame) return false;
      const v = frame.getAttribute('data-rightbar-collapsed');
      if (v === 'true') return false;
      if (v === 'false') return true;
      // 属性缺失但 frame 里确实有右侧栏列/面板时视为已打开；若没有任何右侧栏痕迹则当作收起（宽屏默认）。
      try {
        const hasRight = !!frame.querySelector('[data-sidebar-right-panel], [data-rightbar-col]');
        if (hasRight) {
          // 面板存在但不可见（宽度 0）且 frame 无属性时，按未打开处理。
          const panel = frame.querySelector('[data-sidebar-right-panel]');
          if (panel) { const r = panel.getBoundingClientRect(); return r.width > 20; }
          return true;
        }
      } catch (e) { /* ignore */ }
      return false;
    }
    // ------------------------------------------------------------ header entry (16px icon, order -9)
    function findMainChatAside() {
      try {
        const main = document.querySelector('[data-conversation-content]:not([data-conversation-variant="embedded"]) [data-chat-aside]');
        if (main && main.isConnected && !main.closest('[hidden], [aria-hidden="true"]')) return main;
        const all = document.querySelectorAll('[data-chat-aside]');
        for (const el of all) {
          if (!el.isConnected || el.closest('[hidden], [aria-hidden="true"]')) continue;
          if (el.closest('[data-conversation-variant="embedded"]')) continue;
          return el;
        }
      } catch (e) { /* ignore */ }
      return null;
    }
    /** 仅在活跃会话视图（入口按钮 + 主会话 aside 同时可见）内返回锚点；新会话/插件等非会话页返回 null。 */
    function getActiveChatHost() {
      try {
        const entry = document.getElementById('chimera-memory-entry');
        if (!entry || !entry.isConnected || entry.closest('[hidden], [aria-hidden="true"]')) return null;
        const er = entry.getBoundingClientRect();
        if (er.width < 4 || er.height < 4) return null;
        const aside = findMainChatAside();
        if (!aside) return null;
        const ar = aside.getBoundingClientRect();
        // 注意：宿主 [data-chat-aside] 设计为零高度定位层（height===0），只校验 width。
        if (ar.width < 20) return null;
        return { entry, entryRect: er, aside, asideRect: ar };
      } catch (e) { return null; }
    }
    /** 与原生 SessionPanel.tsx 完全同源：优先读取宿主 [data-session-panel-probe] 宽度（>=0.5px 可停靠）。 */
    function canDockPanel(asideRect) {
      try {
        const probe = document.querySelector('[data-conversation-content]:not([data-conversation-variant="embedded"]) [data-session-panel-probe]')
          || document.querySelector('[data-session-panel-probe]');
        if (probe && probe.isConnected && !probe.closest('[hidden], [aria-hidden="true"]')) {
          return probe.getBoundingClientRect().width >= 0.5;
        }
      } catch (e) { /* ignore */ }
      if (isRightbarOpen()) return false;
      if (asideRect && asideRect.width > 0 && asideRect.width < 760) return false;
      return true;
    }
    function MemoryEntry(props) {
      const s = useShared();
      const sessionId = props.sessionId || '';
      const effSid = sessionId || '__default__';
      const btnRef = React.useRef(null);
      const timerRef = React.useRef(null);
      const [tip, setTip] = React.useState({ show: false, left: 0, top: 0, align: 'center' });
      React.useEffect(() => { shared.setSession(sessionId, null); }, [sessionId]);
      React.useEffect(() => { shared.startPolling(); }, []);
      React.useEffect(() => () => {
        if (timerRef.current) clearTimeout(timerRef.current);
        // 离开当前会话（如切到「新会话」或「插件」页）：自动收起临时浮层，停靠偏好保留给下次回到会话。
        shared.clearOverlay();
      }, []);
      const shown = s.floatVisible;
      const tipText = shown ? '收起奇美拉记忆' : '展开奇美拉记忆';
      const showTip = (delay) => {
        if (timerRef.current) clearTimeout(timerRef.current);
        const doShow = () => {
          const el = btnRef.current;
          if (!el) return;
          const r = el.getBoundingClientRect();
          const center = r.left + r.width / 2;
          const nearRight = center + 78 > window.innerWidth - 8;
          setTip({ show: true, left: nearRight ? r.right : center, top: Math.round(r.bottom + 8), align: nearRight ? 'end' : 'center' });
        };
        if (delay > 0) timerRef.current = setTimeout(doShow, delay); else doShow();
      };
      const hideTip = () => { if (timerRef.current) clearTimeout(timerRef.current); setTip((t) => (t.show ? { show: false, left: t.left, top: t.top, align: t.align } : t)); };
      const count = s.pendingCount;
      const label = count > 0 ? '奇美拉记忆 · 待审提案 ' + count + ' 条' : '奇美拉记忆';
      // 简笔画大脑（单色线条，灰度随 currentColor，与原生工具图标一致）。
      const icon = h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, [
        h('path', { key: 'a', d: 'M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z' }),
        h('path', { key: 'b', d: 'M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z' }),
        h('path', { key: 'c', d: 'M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4' }),
        h('path', { key: 'd', d: 'M17.599 6.5a3 3 0 0 0 .399-1.375' }),
        h('path', { key: 'e', d: 'M6.003 5.125A3 3 0 0 0 6.401 6.5' }),
        h('path', { key: 'f', d: 'M3.477 10.896a4 4 0 0 1 .585-.396' }),
        h('path', { key: 'g', d: 'M19.938 10.5a4 4 0 0 1 .585.396' }),
        h('path', { key: 'h', d: 'M6 18a4 4 0 0 1-1.967-.516' }),
        h('path', { key: 'i', d: 'M19.967 17.484A4 4 0 0 1 18 18' }),
      ]);
      return h(React.Fragment, null, [
        h('style', { key: 'css' }, CSS_TEXT),
        h('button', {
          key: 'btn', ref: btnRef, id: 'chimera-memory-entry', type: 'button', className: 'chimera-entry',
          'aria-label': label, 'aria-expanded': shown ? 'true' : 'false',
          'aria-controls': shown ? 'chimera-memory-float' : undefined,
          onMouseEnter: () => showTip(500), onMouseLeave: hideTip, onFocus: () => showTip(0), onBlur: hideTip,
          onClick: () => {
            hideTip();
            // 与原生 SessionPanel 一致的两态收放：
            //   fits=true（宽屏可停靠）→ 切换持久停靠偏好 floatOpen；
            //   fits=false（右侧栏打开或窄屏）→ 切换当前会话临时浮层 floatOverlaySession（不覆盖停靠偏好）。
            const host = getActiveChatHost();
            const fits = canDockPanel(host ? host.asideRect : null);
            if (fits) {
              shared.clearOverlay();
              shared.setFloatOpen(!s.floatOpen);
            } else {
              shared.setFloatOverlaySession(s.floatOverlaySession === effSid ? '' : effSid);
            }
          },
        }, [icon, count > 0 ? h('span', { key: 'badge', className: 'chimera-entry-badge', 'aria-hidden': 'true' }, count > 99 ? '99+' : String(count)) : null]),
        tip.show ? h('div', {
          key: 'tip', role: 'tooltip', className: 'chimera-tooltip',
          style: { left: tip.left + 'px', top: tip.top + 'px', transform: tip.align === 'end' ? 'translateX(-100%)' : 'translateX(-50%)' },
        }, tipText) : null,
        s.modelSettingsOpen ? h(ModelSettingsPanel, { key: 'model-settings', onClose: () => shared.closeModelSettings() }) : null,
      ]);
    }

    // ------------------------------------------------------------ UI Spec v2: 3D 神经星图（纯 Canvas 2D，零外部依赖）
    const NEURAL_CSS_TEXT = `
.chimera-neural{position:relative;flex:none;margin:2px 10px 6px;border-radius:var(--dsw-radius-lg);overflow:visible;border:0.5px solid var(--dsw-alias-border-l2);background:radial-gradient(ellipse at 50% 46%,#0E1525 0%,#0A111F 55%,#070B13 100%)}
.chimera-neural-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;border-radius:inherit;touch-action:none;cursor:grab}
.chimera-neural-bar{position:absolute;top:0;left:0;right:0;display:flex;align-items:center;gap:5px;padding:6px 8px;pointer-events:none}
.chimera-neural-bar>*{pointer-events:auto}
.chimera-neural-badge{display:inline-flex;align-items:center;max-width:calc(100% - 124px);min-width:0;height:22px;padding:0 8px;border-radius:999px;background:rgba(8,12,22,.62);border:0.5px solid rgba(148,163,184,.28);color:#dbe7f5;font:500 11px/22px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.chimera-neural-btn{width:24px;height:24px;flex:none;padding:0;border-radius:7px;background:rgba(8,12,22,.62);border:0.5px solid rgba(148,163,184,.28);color:#cbd5e1;cursor:pointer;font-size:13px;line-height:22px}
.chimera-neural-btn:hover{background:rgba(30,41,59,.85);color:#fff}
.chimera-neural-btn:focus-visible{outline:2px solid #7dd3fc;outline-offset:1px}
.chimera-neural-tip{position:absolute;z-index:6;pointer-events:none;max-width:230px;box-sizing:border-box;padding:4px 8px;border-radius:7px;background:rgba(8,12,22,.9);border:0.5px solid rgba(148,163,184,.35);color:#e2e8f0;font:12px/17px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;transform:translate(-50%,-135%);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.chimera-neural-tip-sub{font-size:10px;color:#94a3b8}
.chimera-neural-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#7d8aa0;font:11px/1.5 system-ui,sans-serif;pointer-events:none}
.chimera-neural-compact{height:32px;flex:none;display:flex;align-items:center;gap:7px;margin:2px 10px 6px;padding:0 5px 0 10px;box-sizing:border-box;border-radius:var(--dsw-radius-lg);border:0.5px solid var(--dsw-alias-border-l2);background:radial-gradient(ellipse at 30% 50%,#0E1525 0%,#070B13 100%);color:#cbd5e1;font:500 11px/32px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.chimera-neural-compact.is-tight{margin:0 8px 4px}
.chimera-neural-compact.is-cramped{width:100%;height:38px;margin:0;border-radius:999px;padding:0 8px 0 12px;line-height:38px;font-size:11px}
.chimera-neural-cramped-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 auto;min-width:0}
.chimera-float.chimera-float-cramped{padding:0;border:0;background:transparent;box-shadow:none;overflow:visible}
.chimera-float.chimera-float-narrow .chimera-float-head{padding:4px 10px 2px}
.chimera-float.chimera-float-narrow .chimera-tab{height:28px}
.chimera-neural-pulse{width:7px;height:7px;flex:none;border-radius:50%;background:#5eead4;box-shadow:0 0 6px rgba(94,234,212,.8);animation:chimera-neural-pulse 1.8s ease-in-out infinite}
@keyframes chimera-neural-pulse{0%,100%{opacity:.35}50%{opacity:1}}
@media (prefers-reduced-motion: reduce){.chimera-neural-pulse{animation:none}}
.chimera-neural-full-mask{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.24));animation:chimera-fade-in 140ms ease-out}
.chimera-neural-full{position:relative;width:86vw;height:84vh;box-sizing:border-box;overflow:hidden;border-radius:18px;border:0.5px solid var(--dsw-alias-border-l2);background:#070B13;color:#e2e8f0;box-shadow:var(--dsw-elevation-panel);font:12px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;animation:chimera-neural-full-in 180ms cubic-bezier(.4,0,.2,1)}
.chimera-neural-full:focus{outline:none}
@keyframes chimera-neural-full-in{from{transform:scale(.97);opacity:0}to{transform:none;opacity:1}}
@media (prefers-reduced-motion: reduce){.chimera-neural-full,.chimera-neural-full-mask{animation:none}}
.chimera-neural-full-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;cursor:grab}
.chimera-neural-legend{position:absolute;top:12px;left:12px;display:flex;flex-wrap:wrap;gap:6px;max-width:48%;z-index:4}
.chimera-neural-cap{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:999px;background:rgba(8,12,22,.72);border:0.5px solid rgba(148,163,184,.3);color:#dbe7f5;cursor:pointer;font:500 11px/24px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.chimera-neural-cap:hover{border-color:rgba(226,232,240,.6)}
.chimera-neural-cap[aria-pressed="true"]{border-color:#e2e8f0;background:rgba(30,41,59,.9)}
.chimera-neural-cap:focus-visible{outline:2px solid #7dd3fc;outline-offset:1px}
.chimera-neural-dot{width:7px;height:7px;border-radius:50%;flex:none}
.chimera-neural-full-tools{position:absolute;top:12px;right:12px;display:flex;align-items:center;gap:6px;z-index:4;flex-wrap:wrap;justify-content:flex-end;max-width:62%}
.chimera-neural-check{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;border-radius:999px;background:rgba(8,12,22,.72);border:0.5px solid rgba(148,163,184,.3);color:#dbe7f5;cursor:pointer;font-size:11px}
.chimera-neural-search{width:150px;height:26px;box-sizing:border-box;padding:0 9px;border-radius:999px;background:rgba(8,12,22,.72);border:0.5px solid rgba(148,163,184,.3);color:#e2e8f0;font:11px/26px system-ui,sans-serif}
.chimera-neural-search::placeholder{color:#7d8aa0}
.chimera-neural-stats{position:absolute;left:12px;bottom:12px;z-index:4;display:inline-flex;height:24px;align-items:center;padding:0 10px;border-radius:999px;background:rgba(8,12,22,.72);border:0.5px solid rgba(148,163,184,.28);color:#cbd5e1;font-size:11px}
.chimera-neural-card{position:absolute;top:52px;right:12px;width:340px;max-width:calc(100% - 24px);max-height:calc(100% - 96px);overflow-y:auto;box-sizing:border-box;padding:12px;border-radius:14px;background:rgba(10,15,26,.95);border:0.5px solid rgba(148,163,184,.35);color:#e2e8f0;z-index:5;animation:chimera-neural-card-in 160ms cubic-bezier(.4,0,.2,1)}
@keyframes chimera-neural-card-in{from{transform:translateX(14px);opacity:0}to{transform:none;opacity:1}}
@media (prefers-reduced-motion: reduce){.chimera-neural-card{animation:none}}
.chimera-neural-card-title{font-weight:600;font-size:14px;line-height:21px;word-break:break-word}
.chimera-neural-card-sum{margin-top:3px;font-size:12px;line-height:19px;color:#aebdd0;word-break:break-word}
.chimera-neural-tag{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:999px;background:rgba(148,163,184,.16);color:#cbd5e1;font-size:10px;line-height:18px;white-space:nowrap}
.chimera-neural-body{margin-top:10px;max-height:220px;overflow-y:auto;padding:8px 9px;border-radius:8px;border:0.5px solid rgba(148,163,184,.25);background:rgba(15,23,42,.7);color:#aebdd0;font-size:12px;line-height:1.75;white-space:pre-wrap;word-break:break-word}
/* ---- UI v2.2 双主题：浅色·细丝白芯 (ink=lightFine) / 深色·暗夜神经丛 (obsidian=darkRef) ---- */
.chimera-neural.theme-ink{border-color:rgba(37,99,235,.16);background:#F8F9FB}
.chimera-neural.theme-ink .chimera-neural-badge{background:rgba(255,255,255,.88);border-color:rgba(37,99,235,.18);color:#253348}
.chimera-neural.theme-ink .chimera-neural-btn,.chimera-neural-compact.theme-ink .chimera-neural-btn,.chimera-neural-full.theme-ink .chimera-neural-btn{background:rgba(255,255,255,.88);border-color:rgba(37,99,235,.18);color:#253348}
.chimera-neural.theme-ink .chimera-neural-btn:hover,.chimera-neural-compact.theme-ink .chimera-neural-btn:hover,.chimera-neural-full.theme-ink .chimera-neural-btn:hover{background:rgba(255,255,255,.97);color:#1E293B}
.chimera-neural.theme-ink .chimera-neural-btn:focus-visible,.chimera-neural-compact.theme-ink .chimera-neural-btn:focus-visible,.chimera-neural-full.theme-ink .chimera-neural-btn:focus-visible{outline-color:#2563EB}
.chimera-neural.theme-ink .chimera-neural-tip{background:rgba(255,255,255,.95);border-color:rgba(37,99,235,.22);color:#1E293B;box-shadow:0 4px 14px rgba(37,99,235,.12)}
.chimera-neural.theme-ink .chimera-neural-tip-sub{color:#64748B}
.chimera-neural-full.theme-ink .chimera-neural-tip{background:rgba(255,255,255,.95);border-color:rgba(37,99,235,.22);color:#1E293B;box-shadow:0 4px 14px rgba(37,99,235,.12)}
.chimera-neural-full.theme-ink .chimera-neural-tip-sub{color:#64748B}
.chimera-neural.theme-ink .chimera-neural-empty{color:#64748B}
.chimera-neural-compact.theme-ink{border-color:rgba(37,99,235,.16);background:#F8F9FB;color:#253348}
.chimera-neural.theme-ink .chimera-neural-pulse,.chimera-neural-compact.theme-ink .chimera-neural-pulse{background:#E0A018;box-shadow:0 0 6px rgba(224,148,18,.45)}
.chimera-neural-full.theme-ink{border-color:rgba(37,99,235,.18);background:#F8F9FB;color:#1E293B;box-shadow:0 16px 48px rgba(37,99,235,.18)}
.chimera-neural-full.theme-ink .chimera-neural-cap{background:rgba(255,255,255,.88);border-color:rgba(37,99,235,.16);color:#253348}
.chimera-neural-full.theme-ink .chimera-neural-cap:hover{border-color:rgba(37,99,235,.42)}
.chimera-neural-full.theme-ink .chimera-neural-cap[aria-pressed="true"]{border-color:#2563EB;background:rgba(219,234,254,.90);color:#1E293B}
.chimera-neural-full.theme-ink .chimera-neural-cap:focus-visible{outline-color:#2563EB}
.chimera-neural-full.theme-ink .chimera-neural-check,.chimera-neural-full.theme-ink .chimera-neural-search,.chimera-neural-full.theme-ink .chimera-neural-stats{background:rgba(255,255,255,.90);border-color:rgba(37,99,235,.18);color:#253348}
.chimera-neural-full.theme-ink .chimera-neural-search::placeholder{color:#7C8AA0}
.chimera-neural-full.theme-ink .chimera-neural-card{background:rgba(255,255,255,.95);border-color:rgba(37,99,235,.22);color:#1E293B;box-shadow:0 10px 28px rgba(37,99,235,.14)}
.chimera-neural-full.theme-ink .chimera-neural-card-sum{color:#64748B}
.chimera-neural-full.theme-ink .chimera-neural-tag{background:rgba(37,99,235,.08);color:#334155}
.chimera-neural-full.theme-ink .chimera-neural-body{background:rgba(241,244,248,.85);border-color:rgba(37,99,235,.14);color:#475569}
.chimera-neural.theme-obsidian .chimera-neural-badge{background:rgba(12,16,24,.72);border-color:rgba(230,198,125,.22);color:#E2DDD2}
.chimera-neural.theme-obsidian .chimera-neural-btn,.chimera-neural-compact.theme-obsidian .chimera-neural-btn,.chimera-neural-full.theme-obsidian .chimera-neural-btn{background:rgba(12,16,24,.72);border-color:rgba(230,198,125,.22);color:#E2DDD2}
.chimera-neural.theme-obsidian .chimera-neural-btn:hover,.chimera-neural-compact.theme-obsidian .chimera-neural-btn:hover,.chimera-neural-full.theme-obsidian .chimera-neural-btn:hover{background:rgba(30,41,59,.85);color:#F4EFE4}
.chimera-neural.theme-obsidian .chimera-neural-btn:focus-visible,.chimera-neural-compact.theme-obsidian .chimera-neural-btn:focus-visible,.chimera-neural-full.theme-obsidian .chimera-neural-btn:focus-visible{outline-color:#E6C67D}
.chimera-neural.theme-obsidian .chimera-neural-tip{background:rgba(12,15,22,.92);border-color:rgba(230,198,125,.34);color:#F4EFE4}
.chimera-neural.theme-obsidian .chimera-neural-tip-sub{color:#B6AD9C}
.chimera-neural-compact.theme-obsidian{border-color:rgba(230,198,125,.22);background:#030407;color:#E2DDD2}
.chimera-neural.theme-obsidian .chimera-neural-pulse,.chimera-neural-compact.theme-obsidian .chimera-neural-pulse{background:#E6C67D;box-shadow:0 0 6px rgba(230,198,125,.55)}
.chimera-neural-full.theme-obsidian{border-color:rgba(230,198,125,.22);background:#030407;color:#E2DDD2}
.chimera-neural-full.theme-obsidian .chimera-neural-cap{background:rgba(12,16,24,.72);border-color:rgba(230,198,125,.22);color:#E2DDD2}
.chimera-neural-full.theme-obsidian .chimera-neural-cap:hover{border-color:rgba(230,198,125,.5)}
.chimera-neural-full.theme-obsidian .chimera-neural-cap[aria-pressed="true"]{border-color:#E6C67D;background:rgba(230,198,125,.14);color:#F4EFE4}
.chimera-neural-full.theme-obsidian .chimera-neural-cap:focus-visible{outline-color:#E6C67D}
.chimera-neural-full.theme-obsidian .chimera-neural-check,.chimera-neural-full.theme-obsidian .chimera-neural-search,.chimera-neural-full.theme-obsidian .chimera-neural-stats{background:rgba(12,16,24,.72);border-color:rgba(230,198,125,.22);color:#E2DDD2}
.chimera-neural-full.theme-obsidian .chimera-neural-search::placeholder{color:#8A8474}
.chimera-neural-full.theme-obsidian .chimera-neural-card{background:rgba(10,15,26,.95);border-color:rgba(230,198,125,.28);color:#F4EFE4}
.chimera-neural-full.theme-obsidian .chimera-neural-card-sum{color:#B6AD9C}
.chimera-neural-full.theme-obsidian .chimera-neural-tag{background:rgba(230,198,125,.12);color:#E2DDD2}
.chimera-neural-full.theme-obsidian .chimera-neural-body{background:rgba(15,23,42,.7);border-color:rgba(230,198,125,.18);color:#CFC8B8}
.chimera-neural-confirm{margin-top:10px;padding:10px;border-radius:10px;border:0.5px solid rgba(148,163,184,.35);background:rgba(10,15,26,.85);color:#e2e8f0;display:flex;flex-direction:column;gap:8px}
.chimera-neural-confirm-text{font-size:12px;line-height:18px}
.chimera-neural-confirm-input{width:100%;height:26px;box-sizing:border-box;padding:0 9px;border-radius:7px;background:rgba(8,12,22,.72);border:0.5px solid rgba(148,163,184,.3);color:#e2e8f0;font:11px/26px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.chimera-neural-confirm-input:disabled{opacity:.55}
.chimera-neural-full.theme-ink .chimera-neural-confirm{background:rgba(255,255,255,.95);border-color:rgba(37,99,235,.22);color:#1E293B}
.chimera-neural-full.theme-ink .chimera-neural-confirm-input{background:#fff;border-color:rgba(37,99,235,.25);color:#1E293B}
.chimera-neural-full.theme-obsidian .chimera-neural-confirm{border-color:rgba(230,198,125,.34);background:rgba(12,15,22,.92);color:#F4EFE4}
.chimera-neural-full.theme-obsidian .chimera-neural-confirm-input{background:rgba(8,12,22,.72);border-color:rgba(230,198,125,.22);color:#F4EFE4}
.chimera-neural-btn-confirm{font-weight:600}
.chimera-neural-full.theme-obsidian .chimera-neural-btn-confirm{background:#E6C67D;border-color:#E6C67D;color:#14120D;font-weight:600}
.chimera-neural-full.theme-obsidian .chimera-neural-btn-confirm:hover{background:#F0D194;border-color:#F0D194;color:#14120D}
.chimera-neural-full.theme-obsidian .chimera-neural-btn-confirm:disabled{opacity:.55}
.chimera-neural-full.theme-obsidian .chimera-neural-btn-confirm:focus-visible{outline:2px solid #E6C67D;outline-offset:1px}
.chimera-neural-full.theme-ink .chimera-neural-btn-confirm{background:#2563EB;border-color:#2563EB;color:#fff}
.chimera-neural-full.theme-ink .chimera-neural-btn-confirm:hover{background:#1D4ED8;border-color:#1D4ED8;color:#fff}
.chimera-neural-full.theme-ink .chimera-neural-btn-confirm:focus-visible{outline-color:#2563EB}

`;
    // 模块级缓存：气泡关闭/紧凑条显示时复用上次图谱（不发请求、不播放）
    let neuralCache = null;
    if (!window.__chimeraNeuralDiag) window.__chimeraNeuralDiag = { mini: null, full: null };
    function neuralDiag(mode) {
      let d = window.__chimeraNeuralDiag[mode];
      if (!d) { d = { mode, active: false, loopRunning: false, rafId: null, draws: 0, nodes: 0, edges: 0, hoverId: null, selectedId: null, playing: false, playSeq: 0, zoom: 1 }; window.__chimeraNeuralDiag[mode] = d; }
      return d;
    }
    function neuralHexA(hex, a) {
      const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
      if (!m) return 'rgba(148,163,184,' + a + ')';
      const n = parseInt(m[1], 16);
      return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
    }
    // ---- UI v2.2 真源移植工具：确定性 RNG / 向量 / HSL 色彩（对应参考 neural-fine-silk.html） ----
    function neuralClamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
    function neuralHashStr(s) {
      let h = 0x811c9dc5;
      const str = String(s || '');
      for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
      return h >>> 0;
    }
    function neuralMulberry32(seed) {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) ^ (t >>> 28)) >>> 0;
      };
    }
    function neuralMakeRng(seedStr) {
      const next = neuralMulberry32(neuralHashStr(seedStr));
      const rand = () => next() / 4294967296;
      let spare = null;
      const gauss = () => {
        if (spare !== null) { const v = spare; spare = null; return v; }
        let u = 0; let v = 0;
        do { u = rand(); v = rand(); } while (u <= 1e-12);
        const r = Math.sqrt(-2 * Math.log(u));
        const th = Math.PI * 2 * v;
        spare = r * Math.sin(th);
        return r * Math.cos(th);
      };
      return { rand, gauss };
    }
    function nvAdd(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
    function nvSub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
    function nvScale(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
    function nvLen(a) { return Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]); }
    function nvNorm(a) { const l = nvLen(a); return l > 1e-8 ? [a[0] / l, a[1] / l, a[2] / l] : [1, 0, 0]; }
    function nvCross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
    function nvDot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
    function neuralHslToRgb(h, s, l) {
      const hh = ((h % 360) + 360) % 360;
      const ss = neuralClamp(s, 0, 1);
      const ll = neuralClamp(l, 0, 1);
      const c = (1 - Math.abs(2 * ll - 1)) * ss;
      const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
      const m = ll - c / 2;
      let r = 0; let g = 0; let b = 0;
      if (hh < 60) { r = c; g = x; }
      else if (hh < 120) { r = x; g = c; }
      else if (hh < 180) { g = c; b = x; }
      else if (hh < 240) { g = x; b = c; }
      else if (hh < 300) { r = x; b = c; }
      else { r = c; b = x; }
      return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
    }
    function neuralMixRgb(a, b, t) {
      return [
        Math.round(a[0] + (b[0] - a[0]) * t),
        Math.round(a[1] + (b[1] - a[1]) * t),
        Math.round(a[2] + (b[2] - a[2]) * t),
      ];
    }
    function neuralMixInto(out, a, b, t) {
      out[0] = Math.round(a[0] + (b[0] - a[0]) * t);
      out[1] = Math.round(a[1] + (b[1] - a[1]) * t);
      out[2] = Math.round(a[2] + (b[2] - a[2]) * t);
      return out;
    }
    function neuralRgba(rgb, a) {
      return 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + neuralClamp(a, 0, 1).toFixed(3) + ')';
    }
    const NEURAL_REGION_HUES = {
      'global': 40,
    };
    const NEURAL_CYCLE_HUES = [206, 258, 174, 344, 28, 228, 296, 152];
    const NEURAL_MID_LIGHT = [146, 156, 172];
    const NEURAL_MID_DARK = [132, 146, 168];
    const NEURAL_DARK_PALETTE = {
      'global': '#E6C67D',
    };
    const NEURAL_DARK_CYCLE = ['#7FB3D5', '#B392D4', '#68B8A8', '#D49B63', '#9FA8E0', '#8FB8CC'];
    function neuralKeyIndex(regKey, len) {
      const s = String(regKey || '');
      let h = 2166136261;
      for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return ((h >>> 0) % len);
    }
    function neuralHueForRegion(regKey, regIdx) {
      if (NEURAL_REGION_HUES[regKey] !== undefined) return NEURAL_REGION_HUES[regKey];
      const len = NEURAL_CYCLE_HUES.length;
      if (regKey) return NEURAL_CYCLE_HUES[neuralKeyIndex(regKey, len)];
      return NEURAL_CYCLE_HUES[(((regIdx || 0) % len) + len) % len];
    }
    function neuralRegionRgb(theme, regKey, regIdx, deg, boost) {
      if (theme === 'obsidian') {
        const idx = regKey
          ? neuralKeyIndex(regKey, NEURAL_DARK_CYCLE.length)
          : ((((regIdx || 0) % NEURAL_DARK_CYCLE.length) + NEURAL_DARK_CYCLE.length) % NEURAL_DARK_CYCLE.length);
        const hex = NEURAL_DARK_PALETTE[regKey] || NEURAL_DARK_CYCLE[idx];
        return neuralParseCssColor(hex) || [148, 163, 184];
      }
      const hue = neuralHueForRegion(regKey, regIdx);
      const sf = neuralClamp(Math.log1p(Math.max(0, deg || 0)) / Math.log1p(120), 0, 1);
      const s = neuralClamp(0.28 + sf * 0.66 + (boost || 0), 0.25, 0.96);
      const l = neuralClamp(0.55 - sf * 0.05, 0.48, 0.57);
      return neuralHslToRgb(hue, s, l);
    }
    function neuralRegionColor(region, theme, deg, boost) {
      if (!region) return 'rgb(148,163,184)';
      const rgb = neuralRegionRgb(theme, region.k, region.idx || 0, deg === undefined ? 0 : deg, boost || 0);
      return 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')';
    }

    function decodeGraphPayload(p) {
      // UI v2.2：前端向心球壳排布（真源 L322-490）。覆盖后端 pos 仅用于显示；API 字段/缓存/gzip 不变。
      const clamp = neuralClamp;
      const regionsIn = Array.isArray(p && p.regions) ? p.regions : [];
      const nodesIn = Array.isArray(p && p.nodes) ? p.nodes : [];
      const regions = regionsIn.map((r, i) => ({
        k: r.k, n: r.n || r.k, c: r.c || '#94a3b8', center: Array.isArray(r.center) ? r.center.slice() : [0, 0, 0],
        count: r.count || 0, hubId: r.hubId || null, idx: i,
        axis: [0, 1, 0], basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], hubIdx: -1,
      }));
      const baseNodes = nodesIn.map((t, i) => {
        const region = t[2] || 0;
        const reg = regions[region] || regions[0];
        const deg = t[6] || 0;
        return {
          idx: i, id: t[0], title: t[1] || '', region, regionKey: reg ? reg.k : 'global',
          mut: t[3] || 0, pinned: t[4] === 1, layer: t[5] || 0, degree: deg, deg, state: t[7] || 0,
          weight: typeof t[8] === 'number' ? t[8] : 1, hubRaw: t[9] === 1, hub: t[9] === 1 || deg >= 12,
          pos: Array.isArray(t[10]) ? t[10].slice() : [0, 0, 0],
        };
      });
      const counts = regions.map(() => 0);
      baseNodes.forEach((n) => { if (regions[n.region]) counts[n.region] += 1; });
      regions.forEach((r, i) => { if (!r.count) r.count = counts[i] || 0; });
      regions.forEach((reg) => {
        let best = -1; let bestD = -1;
        baseNodes.forEach((n, i) => {
          if (n.region === reg.idx && n.degree > bestD) { bestD = n.degree; best = i; }
        });
        reg.hubIdx = best;
      });
      const byId = {};
      baseNodes.forEach((n, i) => { byId[n.id] = i; });
      const actInjectedSet = new Set();
      const actIds = (p && p.activation && Array.isArray(p.activation.injectedIds)) ? p.activation.injectedIds : [];
      for (const id of actIds) { if (byId[id] !== undefined) actInjectedSet.add(byId[id]); }

      const globalReg = regions.find((r) => r.k === 'global') || null;
      if (globalReg) globalReg.center = [0, 0, 0];
      const nonGlobal = regions.filter((r) => r.k !== 'global')
        .sort((a, b) => (b.count - a.count) || (a.idx - b.idx));
      const M = nonGlobal.length;
      nonGlobal.forEach((reg, i) => {
        const rng = neuralMakeRng('reg-dir|' + reg.k);
        const y = M <= 1 ? 0 : 1 - (i / Math.max(1, M - 1)) * 2;
        const rad = Math.sqrt(Math.max(0, 1 - y * y));
        const th = i * 2.399963229728653 + (rng.rand() - 0.5) * 0.25;
        const dir = nvNorm([Math.cos(th) * rad, y + (rng.rand() - 0.5) * 0.14, Math.sin(th) * rad]);
        const sizeFrac = clamp(Math.log1p(reg.count) / Math.log1p(320), 0, 1);
        const shellR = 0.25 + sizeFrac * 0.17 + (rng.rand() - 0.5) * 0.04;
        reg.center = nvScale(dir, shellR);
        const seedAxis = nvNorm([rng.gauss(), rng.gauss(), rng.gauss()]);
        const ref = Math.abs(nvDot(seedAxis, [0, 1, 0])) > 0.85 ? [1, 0, 0] : [0, 1, 0];
        const u = nvNorm(nvCross(seedAxis, ref));
        const v = nvNorm(nvCross(seedAxis, u));
        reg.basis = [u, v, seedAxis];
        reg.axis = seedAxis;
      });
      for (let it = 0; it < 24; it++) {
        for (let i = 0; i < M; i++) {
          for (let j = i + 1; j < M; j++) {
            const a = nonGlobal[i]; const b = nonGlobal[j];
            const dVec = nvSub(b.center, a.center);
            const d = nvLen(dVec);
            const minD = 0.21;
            if (d < minD && d > 1e-6) {
              const push = nvScale(dVec, ((minD - d) * 0.22) / d);
              a.center = nvSub(a.center, push);
              b.center = nvAdd(b.center, push);
            }
          }
        }
        for (let i = 0; i < M; i++) {
          const reg = nonGlobal[i];
          const l = nvLen(reg.center);
          const sizeFrac = clamp(Math.log1p(reg.count) / Math.log1p(320), 0, 1);
          const target = 0.24 + sizeFrac * 0.17;
          if (l > 1e-6) reg.center = nvScale(reg.center, (l * 0.72 + target * 0.28) / l);
        }
      }

      const nodes = baseNodes.map((n, i) => {
        const reg = regions[n.region] || globalReg || { k: 'global', center: [0, 0, 0], basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], count: 0, hubIdx: -1 };
        const rng = neuralMakeRng('node|' + i + '|' + reg.k + '|' + n.title);
        let pos;
        if (reg.k === 'global') {
          const dir = nvNorm([rng.gauss(), rng.gauss(), rng.gauss()]);
          const rad = n.hubRaw ? (0.04 + 0.08 * rng.rand()) : (0.07 + 0.09 * rng.rand());
          pos = nvScale(dir, rad);
        } else {
          const spread = Math.min(0.24, Math.max(0.045, 0.036 + 0.034 * Math.cbrt(reg.count || 1)));
          if (i === reg.hubIdx) {
            pos = nvAdd(reg.center, nvScale([rng.gauss(), rng.gauss(), rng.gauss()], 0.018));
          } else {
            const u = reg.basis[0]; const v = reg.basis[1]; const w = reg.basis[2];
            const lobeAngle = (rng.rand() < 0.5 ? 0 : 1) * Math.PI * 0.65 + rng.rand() * Math.PI * 0.7;
            const radialPull = n.hubRaw ? 0.36 : Math.pow(rng.rand(), 0.62);
            const lx = Math.cos(lobeAngle) * radialPull * spread * 1.24 + rng.gauss() * spread * 0.26;
            const ly = Math.sin(lobeAngle) * radialPull * spread * 0.96 + rng.gauss() * spread * 0.24;
            const lz = rng.gauss() * spread * 0.56;
            let off = nvAdd(nvAdd(nvScale(u, lx), nvScale(v, ly)), nvScale(w, lz));
            const ol = nvLen(off);
            if (ol > spread * 1.38) off = nvScale(off, (spread * 1.38) / ol);
            pos = nvAdd(reg.center, off);
          }
        }
        const pl = nvLen(pos);
        const maxSphere = 0.60;
        if (pl > 1e-6) {
          const soft = Math.tanh(pl / maxSphere) * maxSphere;
          pos = nvScale(pos, (soft * 0.65 + Math.min(pl, maxSphere) * 0.35) / pl);
        }
        const deg = n.degree;
        let coreR;
        if (deg <= 1) coreR = 0.85 + deg * 0.2;
        else if (deg <= 15) coreR = 1.15 + ((Math.log1p(deg) - Math.log1p(2)) / (Math.log1p(15) - Math.log1p(2))) * 0.45;
        else coreR = Math.min(2.1, 1.65 + (Math.log1p(deg) - Math.log1p(16)) * 0.14);
        const auraR = deg <= 3 ? 0 : clamp(5.0 + Math.log1p(deg) * 1.8, 5.0, 14.5);
        const taperW = deg <= 1 ? 0.9 : clamp(1.1 + Math.log1p(Math.min(deg, 80)) * 0.32, 1.1, 2.5);
        return { ...n, pos, coreR, auraR, taperW, isSuperHub: deg >= 16 };
      });

      const relNames = (p && p.codes && Array.isArray(p.codes.rel)) ? p.codes.rel : ['parent'];
      const rawEdges = Array.isArray(p && p.edges) ? p.edges : [];
      const edges = [];
      rawEdges.forEach((e, ei) => {
        const s = e[0]; const t = e[1];
        const a = nodes[s]; const b = nodes[t];
        if (!a || !b || s === t) return;
        const rel = relNames[e[2]] || '';
        const ab = nvSub(b.pos, a.pos);
        const dist = nvLen(ab) || 1e-4;
        const dir = nvScale(ab, 1 / dist);
        const crossReg = a.region !== b.region;
        const upRef = Math.abs(nvDot(dir, [0, 1, 0])) > 0.85 ? [1, 0, 0] : [0, 1, 0];
        const n1 = nvNorm(nvCross(dir, upRef));
        const n2 = nvNorm(nvCross(dir, n1));
        const rng = neuralMakeRng('edge|' + ei + '|' + s + '|' + t);
        const phi = rng.rand() * Math.PI * 2;
        const handedness = ((a.region % 2 === 0 ? 1 : -1) * (a.deg >= b.deg ? 1 : -1));
        const reg = regions[a.region] || regions[0];
        const midBase = nvScale(nvAdd(a.pos, b.pos), 0.5);
        let c1off; let c2off; let styleKind;
        if (crossReg || rel !== 'parent' || dist >= 0.30) {
          styleKind = 2;
          const mag = dist * (0.14 + rng.rand() * 0.14);
          const radOut = nvNorm(midBase);
          const arch = nvScale(radOut, dist * (0.06 + rng.rand() * 0.08));
          const perpA = nvAdd(nvScale(n1, Math.cos(phi)), nvScale(n2, Math.sin(phi)));
          const perpB = nvAdd(nvScale(n1, Math.cos(phi + 1.9 + rng.rand() * 0.8)), nvScale(n2, Math.sin(phi + 1.9 + rng.rand() * 0.8)));
          c1off = nvAdd(nvScale(perpA, mag * 0.88), arch);
          c2off = nvAdd(nvScale(perpB, mag * 0.72), nvScale(arch, 0.85));
        } else if (dist < 0.22) {
          styleKind = 0;
          const mag = dist * (0.12 + rng.rand() * 0.14);
          const perp = nvAdd(nvScale(n1, Math.cos(phi)), nvScale(n2, Math.sin(phi)));
          const sag = [0, -dist * (0.04 + rng.rand() * 0.05), 0];
          const bow = nvAdd(nvScale(perp, mag), sag);
          c1off = nvScale(bow, 0.92);
          c2off = nvScale(bow, 0.96);
        } else {
          styleKind = 1;
          let tang = nvCross((reg && reg.axis) || [0, 1, 0], dir);
          if (nvLen(tang) < 1e-4) tang = n1;
          tang = nvScale(nvNorm(tang), handedness);
          const mag1 = dist * (0.15 + rng.rand() * 0.12);
          const mag2 = dist * (0.07 + rng.rand() * 0.11);
          const mix = nvNorm(nvAdd(tang, nvScale(n2, (rng.rand() - 0.5) * 0.9)));
          c1off = nvScale(mix, mag1);
          c2off = nvScale(nvAdd(mix, nvScale(n1, (rng.rand() - 0.5) * 0.7)), mag2 * (rng.rand() < 0.35 ? -0.5 : 1));
        }
        const p1Base = nvAdd(nvAdd(a.pos, nvScale(ab, 0.32)), c1off);
        const p2Base = nvAdd(nvAdd(a.pos, nvScale(ab, 0.68)), c2off);
        const swayDir = nvNorm(nvAdd(nvScale(n1, Math.cos(phi + 0.7)), nvScale(n2, Math.sin(phi + 0.7))));
        const swayPhase = rng.rand() * Math.PI * 2;
        const isImportant = crossReg || rel !== 'parent' || actInjectedSet.has(s) || actInjectedSet.has(t);
        const priority = (isImportant ? 1000 : 0) + Math.min(a.deg, 120) + Math.min(b.deg, 120) * 0.5;
        const maxD = Math.max(a.deg, b.deg);
        const dampBase = clamp(1 / Math.pow(Math.max(1, maxD / 6), 0.26), 0.36, 1.0);
        edges.push({
          s, t, rel, relCode: e[2] || 0, skel: e[3] === 1, crossReg, styleKind,
          p1Base, p2Base, swayDir, swayPhase, isImportant, priority,
          dampBase, dampRelax: Math.max(0.72, dampBase * 1.6),
        });
      });
      const adj = nodes.map(() => new Set());
      edges.forEach((e) => { adj[e.s].add(e.t); adj[e.t].add(e.s); });
      const hubIdxByRegion = {};
      regions.forEach((r) => { hubIdxByRegion[r.k] = r.hubIdx; });
      const globalHubIdx = globalReg ? globalReg.hubIdx : -1;
      return {
        version: (p && p.version) || '', regions, nodes, edges, adj, byId, hubIdxByRegion, globalHubIdx,
        codes: (p && p.codes) || {}, projects: (p && p.projects) || {}, stats: (p && p.stats) || {}, activation: (p && p.activation) || null,
      };
    }

    function neuralBadgeText(dec, act) {
      if (!dec) return '记忆星图';
      const nameOf = (k) => { const r = dec.regions.find((x) => x.k === k); return r ? r.n : shortText(k, 12); };
      const parts = [];
      if (act && act.activeRegion) parts.push(nameOf(act.activeRegion));
      if (act && Array.isArray(act.borrowedRegions)) for (const k of act.borrowedRegions) parts.push(nameOf(k));
      return parts.length ? parts.join(' + ') : '记忆星图';
    }
    // ---- UI v2.2 双主题模式表：ink=lightFine 细丝白芯 / obsidian=darkRef 暗夜神经丛（键值与自动侦测沿用 v2.1） ----
    const NEURAL_MODES = {
      ink: { id: 'lightFine', isDark: false, activeRgb: [224, 148, 18], activeCore: [255, 255, 255], swayAmp: 0.012 },
      obsidian: { id: 'darkRef', isDark: true, activeRgb: [230, 198, 125], activeCore: [255, 242, 206], swayAmp: 0.013 },
    };
    function neuralStrHash(s) {
      let h = 2166136261 >>> 0;
      const str = String(s || '');
      for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
      return h >>> 0;
    }
    function neuralParseCssColor(raw) {
      const s = String(raw || '').trim();
      if (!s) return null;
      let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
      if (m) {
        let h = m[1]; if (h.length === 3) h = h.split('').map((c) => c + c).join('');
        const n = parseInt(h, 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
      }
      m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s);
      if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
      return null;
    }
    function detectHostTheme() {
      try {
        const probe = document.getElementById('chimera-memory-float') || document.documentElement;
        const cs = getComputedStyle(probe);
        let rgb = neuralParseCssColor(cs.getPropertyValue('--dsw-alias-bg-layer-1'));
        if (!rgb) rgb = neuralParseCssColor(getComputedStyle(document.body).backgroundColor);
        if (!rgb) rgb = neuralParseCssColor(cs.color);
        if (rgb) {
          // 宿主浅色主题的 bg-layer-1 是白色/近白；深色约 rgb(35,35,36)。用亮度阈值 0.55 判定。
          const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
          return lum > 0.55 ? 'ink' : 'obsidian';
        }
      } catch (e) { /* ignore */ }
      return 'ink';
    }
    function toggleNeuralTheme() {
      const cur = shared.neuralThemeMode || detectHostTheme();
      const next = cur === 'ink' ? 'obsidian' : 'ink';
      try { window.localStorage.setItem('chimera.neuralView.theme', next); } catch (e) { /* ignore */ }
      shared.neuralThemeMode = next;
      shared.emit();
    }


    function createNeuralEngine(canvas, opts) {
      const mode = (opts && opts.mode) || 'mini';
      const onHover = (opts && opts.onHover) || (() => {});
      const onSelect = (opts && opts.onSelect) || (() => {});
      const ctx = canvas.getContext('2d');
      const diag = neuralDiag(mode);
      const reducedQuery = (() => { try { return window.matchMedia('(prefers-reduced-motion: reduce)'); } catch (e) { return null; } })();
      const isReduced = () => !!(reducedQuery && reducedQuery.matches);
      const clamp = neuralClamp;
      const HOME = { yaw: 0.58, pitch: 0.28, zoom: mode === 'mini' ? 1.15 : 1.42 };
      const PLAY_DUR = 2100;
      const RIBBON_SAMPLES = 10;
      let W = 10; let H = 10; let DPR = 1; let bg = null;
      let graph = null;
      let theme = (opts && opts.theme) === 'ink' ? 'ink' : 'obsidian';
      let md = NEURAL_MODES[theme];
      const isRef = () => theme === 'obsidian';
      let actRaw = null;
      let act = { injected: [], injectedSet: new Set(), injectedOrder: new Map(), candidates: [], candidateSet: new Set(), candidateOrder: new Map(), activeRegion: null, borrowed: new Set(), regionSet: new Set() };
      let cam = { yaw: HOME.yaw, pitch: HOME.pitch, zoom: HOME.zoom };
      let focusAnim = null;
      let playStart = 0; let playing = false; let playSeq = 0;
      let hoverIdx = -1; let selectedIdx = -1; let focusRegionKey = null;
      let hoverNbrSet = new Set();
      let running = false; let rafId = null; let draws = 0; let lastTs = 0; let lastEdgesDrawn = 0;
      let dragging = false; let dragMoved = 0; let lastPX = 0; let lastPY = 0; let lastHoverX = 0; let lastHoverY = 0;
      let destroyed = false;
      let ro = null;
      // 预分配投影/状态数组：setGraph 按规模重分配，帧内仅复用、不大量新建对象。
      let projX = new Float32Array(0); let projY = new Float32Array(0); let projZ = new Float32Array(0); let projS = new Float32Array(0);
      let nodeVis = new Float32Array(0); let nodeGlow = new Float32Array(0); let nodeScale = new Float32Array(0);
      let drawOrder = [];
      let edgeOrder = []; let edgeAvgZ = new Float32Array(0); let edgeVis = new Float32Array(0); let edgeInc = new Uint8Array(0);
      // PERF: batched white-core filaments (lightFine) — 9 alpha buckets, one stroke per bucket instead of one per edge.
      const WHITE_BUCKETS = [0.04, 0.08, 0.13, 0.19, 0.25, 0.32, 0.39, 0.46, 0.54, 0.62, 0.72];
      const whiteCounts = new Int32Array(WHITE_BUCKETS.length);
      let whiteSegs = new Float32Array(0); let whiteStride = 1;
      // PERF: batched parent edges (outer silk strokes) — pooled by quantized (rgb, alpha, width, composite) color.
      const OUTER_POOL = new Map();
      const outerActive = [];
      let outerSegs = new Float32Array(0);
      let outerSegCount = 0;
      let colLight = []; let colLightNB = []; let colLightEB = []; let colDarkE = []; let colDarkN = [];
      const rxArr = new Float32Array(RIBBON_SAMPLES + 1);
      const ryArr = new Float32Array(RIBBON_SAMPLES + 1);
      const nxArr = new Float32Array(RIBBON_SAMPLES + 1);
      const nyArr = new Float32Array(RIBBON_SAMPLES + 1);
      const ribbonUPow = new Float32Array(RIBBON_SAMPLES + 1);
      const ribbonInvPow = new Float32Array(RIBBON_SAMPLES + 1);
      for (let rk = 0; rk <= RIBBON_SAMPLES; rk++) {
        const ru = rk / RIBBON_SAMPLES;
        ribbonUPow[rk] = Math.pow(ru, 3.2);
        ribbonInvPow[rk] = Math.pow(1 - ru, 3.2);
      }
      const scratchM = [0, 0, 0];
      const scratchMix = [0, 0, 0];
      const scratchMix2 = [0, 0, 0];
      const scratchProj = new Float32Array(4);
      const c1Scratch = new Float32Array(4);
      const c2Scratch = new Float32Array(4);

      function regionLevel(key) {
        const hasAct = act.injected.length > 0 || act.candidates.length > 0 || !!act.activeRegion;
        if (!hasAct) return 1;
        return act.regionSet.has(key) ? 1 : 0.18;
      }
      function refreshColors() {
        colLight = []; colLightNB = []; colLightEB = []; colDarkE = []; colDarkN = [];
        if (!graph) return;
        for (let i = 0; i < graph.nodes.length; i++) {
          const n = graph.nodes[i];
          let l0 = neuralRegionRgb('ink', n.regionKey, n.region, n.degree, 0);
          let l16 = neuralRegionRgb('ink', n.regionKey, n.region, n.degree, 0.16);
          let l10 = neuralRegionRgb('ink', n.regionKey, n.region, n.degree, 0.10);
          let dE = neuralRegionRgb('obsidian', n.regionKey, n.region, n.degree, 0);
          if (n.state === 1) {
            l0 = neuralMixRgb(l0, NEURAL_MID_LIGHT, 0.45);
            l16 = neuralMixRgb(l16, NEURAL_MID_LIGHT, 0.45);
            l10 = neuralMixRgb(l10, NEURAL_MID_LIGHT, 0.45);
            dE = neuralMixRgb(dE, [125, 138, 160], 0.45);
          }
          colLight.push(l0); colLightNB.push(l16); colLightEB.push(l10); colDarkE.push(dE);
          colDarkN.push(neuralMixRgb(dE, [255, 253, 248], 0.36));
        }
      }
      function bakeBg() {
        bg = document.createElement('canvas');
        bg.width = Math.max(1, Math.round(W * DPR)); bg.height = Math.max(1, Math.round(H * DPR));
        const g = bg.getContext('2d'); if (!g) return;
        g.setTransform(DPR, 0, 0, DPR, 0, 0);
        const cx = W * 0.5; const cy = H * 0.52;
        if (theme === 'obsidian') {
          g.fillStyle = '#030407';
          g.fillRect(0, 0, W, H);
          const rad = Math.max(W, H) * 0.72;
          const gr = g.createRadialGradient(cx, cy, 4, cx, cy, rad);
          gr.addColorStop(0, '#080A10'); gr.addColorStop(0.58, '#05070B'); gr.addColorStop(1, '#030407');
          g.fillStyle = gr;
          g.fillRect(0, 0, W, H);
          const rng = neuralMakeRng('dust|' + md.id);
          g.fillStyle = 'rgba(235,222,190,1)';
          for (let i = 0; i < 85; i++) {
            g.globalAlpha = 0.02 + rng.rand() * 0.045;
            g.fillRect(rng.rand() * W, rng.rand() * H, 1, 1);
          }
          g.globalAlpha = 1;
        } else {
          g.fillStyle = '#F8F9FB';
          g.fillRect(0, 0, W, H);
          g.save();
          const rx = W * 0.48;
          const ry = H * 0.56;
          g.translate(cx, cy);
          g.scale(rx / ry, 1);
          const gr = g.createRadialGradient(0, 0, 4, 0, 0, ry);
          gr.addColorStop(0, '#D4DCE6'); gr.addColorStop(0.35, '#E2E8F0'); gr.addColorStop(0.68, '#F1F4F8'); gr.addColorStop(1, '#F8F9FB');
          g.fillStyle = gr;
          g.fillRect(-ry * (W / ry), -ry * 1.4, ry * 2 * (W / ry), ry * 2.8);
          g.restore();
        }
      }
      function resize() {
        const r = canvas.getBoundingClientRect();
        if (!r || r.width < 2 || r.height < 2) return;
        DPR = Math.min(window.devicePixelRatio || 1, 2);
        const nw = Math.round(r.width); const nh = Math.round(r.height);
        if (nw === W && nh === H && canvas.width === Math.round(W * DPR)) return;
        W = nw; H = nh;
        canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
        if (ctx) ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
        bakeBg();
        if (!rafId) drawFrame(performance.now(), true);
      }
      function projectScalar(px, py, pz, out, cy, sy, cp, sp, focal) {
        const x1 = px * cy + pz * sy;
        const z1 = -px * sy + pz * cy;
        const y2 = py * cp - z1 * sp;
        const z2 = py * sp + z1 * cp;
        const denom = Math.max(0.45, 2.35 - z2);
        const s = (focal / denom) * cam.zoom;
        out[0] = W * 0.5 + x1 * s;
        out[1] = H * 0.52 - y2 * s;
        out[2] = z2;
        out[3] = s;
      }
      function smooth01(x) { const v = clamp(x, 0, 1); return v * v * (3 - 2 * v); }
      function deriveActivation() {
        const next = { injected: [], injectedSet: new Set(), injectedOrder: new Map(), candidates: [], candidateSet: new Set(), candidateOrder: new Map(), activeRegion: null, borrowed: new Set(), regionSet: new Set(['global']) };
        if (actRaw && graph) {
          next.activeRegion = actRaw.activeRegion || null;
          if (next.activeRegion) next.regionSet.add(next.activeRegion);
          next.borrowed = new Set(Array.isArray(actRaw.borrowedRegions) ? actRaw.borrowedRegions : []);
          for (const k of next.borrowed) next.regionSet.add(k);
          for (const id of (Array.isArray(actRaw.injectedIds) ? actRaw.injectedIds : [])) {
            const idx = graph.byId[id];
            if (idx !== undefined && !next.injectedSet.has(idx)) {
              next.injectedSet.add(idx); next.injectedOrder.set(idx, next.injected.length); next.injected.push(idx);
              next.regionSet.add(graph.nodes[idx].regionKey);
            }
          }
          for (const id of (Array.isArray(actRaw.candidateIds) ? actRaw.candidateIds : [])) {
            const idx = graph.byId[id];
            if (idx !== undefined && !next.injectedSet.has(idx) && !next.candidateSet.has(idx)) {
              next.candidateSet.add(idx); next.candidateOrder.set(idx, next.candidates.length); next.candidates.push(idx);
              next.regionSet.add(graph.nodes[idx].regionKey);
            }
          }
        }
        act = next;
      }
      function initNodeState() {
        const N = graph ? graph.nodes.length : 0;
        for (let i = 0; i < N; i++) {
          const n = graph.nodes[i];
          let v = regionLevel(n.regionKey);
          if (focusRegionKey && n.regionKey !== focusRegionKey && n.regionKey !== 'global') v = Math.min(v, 0.14);
          if (n.state === 1) v *= 0.45;
          nodeVis[i] = v;
          nodeGlow[i] = act.injectedSet.has(i) ? 0.55 : 0;
          nodeScale[i] = 1;
        }
      }
      function drawDelicateTaper(ax, ay, c1x, c1y, c2x, c2y, bx, by, wA, wB, wMid, colA, colB, midCol, aEndA, aMid, aEndB) {
        const dx = bx - ax; const dy = by - ay;
        if (dx * dx + dy * dy < 1.5) return;
        for (let k = 0; k <= RIBBON_SAMPLES; k++) {
          const u = k / RIBBON_SAMPLES;
          const inv = 1 - u;
          const inv2 = inv * inv; const u2 = u * u;
          rxArr[k] = inv2 * inv * ax + 3 * inv2 * u * c1x + 3 * inv * u2 * c2x + u2 * u * bx;
          ryArr[k] = inv2 * inv * ay + 3 * inv2 * u * c1y + 3 * inv * u2 * c2y + u2 * u * by;
        }
        let prevNx = 0; let prevNy = 1;
        for (let k = 0; k <= RIBBON_SAMPLES; k++) {
          const tx = k === 0 ? rxArr[1] - rxArr[0] : k === RIBBON_SAMPLES ? rxArr[k] - rxArr[k - 1] : rxArr[k + 1] - rxArr[k - 1];
          const ty = k === 0 ? ryArr[1] - ryArr[0] : k === RIBBON_SAMPLES ? ryArr[k] - ryArr[k - 1] : ryArr[k + 1] - ryArr[k - 1];
          const tl = Math.sqrt(tx * tx + ty * ty);
          if (tl > 1e-4) { prevNx = -ty / tl; prevNy = tx / tl; }
          nxArr[k] = prevNx;
          nyArr[k] = prevNy;
        }
        ctx.beginPath();
        for (let k = 0; k <= RIBBON_SAMPLES; k++) {
          const hw = (wMid + (wA - wMid) * ribbonInvPow[k] + (wB - wMid) * ribbonUPow[k]) * 0.5;
          const px = rxArr[k] + nxArr[k] * hw;
          const py = ryArr[k] + nyArr[k] * hw;
          if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        for (let k = RIBBON_SAMPLES; k >= 0; k--) {
          const hw = (wMid + (wA - wMid) * ribbonInvPow[k] + (wB - wMid) * ribbonUPow[k]) * 0.5;
          ctx.lineTo(rxArr[k] - nxArr[k] * hw, ryArr[k] - nyArr[k] * hw);
        }
        ctx.closePath();
        // PERF: solid fill replaces per-edge CanvasGradient allocation (visually equivalent at ≤2.5px taper widths).
        neuralMixInto(scratchMix, colA, colB, 0.5);
        neuralMixInto(scratchMix2, scratchMix, midCol, 0.25);
        ctx.fillStyle = neuralRgba(scratchMix2, (aEndA * 0.55 + aMid * 0.45) * 0.95);
        ctx.fill();
      }
      function drawSilk(ax, ay, c1x, c1y, c2x, c2y, bx, by, colA, colB, midCol, aEnd, aMid, lw, whiteW, wEndA, wMidA, drawWhite) {
        // PERF: one reusable Bezier path + solid silk / white-core strokes (no per-edge CanvasGradient allocations).
        neuralMixInto(scratchMix, colA, colB, 0.5);
        neuralMixInto(scratchMix2, scratchMix, midCol, whiteW > 0 ? 0.14 : 0.0);
        ctx.strokeStyle = neuralRgba(scratchMix2, (aEnd * 0.70 + aMid * 0.30) * 1.06);
        ctx.lineWidth = lw;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.bezierCurveTo(c1x, c1y, c2x, c2y, bx, by);
        ctx.stroke();
        if (drawWhite && whiteW > 0.1) {
          ctx.strokeStyle = 'rgba(255,255,255,' + neuralClamp((wEndA * 0.68 + wMidA * 0.32) * 1.03, 0, 1).toFixed(3) + ')';
          ctx.lineWidth = whiteW;
          ctx.stroke();
        }
      }
      function queueOuter(rgb, a, lw, lighter, ax, ay, c1x, c1y, c2x, c2y, bx, by) {
        const rq = Math.max(0, Math.min(31, Math.round((rgb[0] / 255) * 31)));
        const gq = Math.max(0, Math.min(31, Math.round((rgb[1] / 255) * 31)));
        const bq = Math.max(0, Math.min(31, Math.round((rgb[2] / 255) * 31)));
        const aq = Math.max(0, Math.min(50, Math.round(neuralClamp(a, 0, 1) * 50)));
        const lq = Math.max(8, Math.min(40, Math.round(lw * 20)));
        const key = (((((rq * 32 + gq) * 32 + bq) * 51 + aq) * 2 + (lighter ? 1 : 0)) * 64 + lq);
        let b = OUTER_POOL.get(key);
        if (!b) { b = { rq, gq, bq, aq, lq, lighter: !!lighter, n: 0, offs: new Int32Array(64) }; OUTER_POOL.set(key, b); }
        if (b.n === 0) outerActive.push(b);
        if (b.n >= b.offs.length) { const n2 = new Int32Array(b.offs.length * 2); n2.set(b.offs); b.offs = n2; }
        b.offs[b.n++] = outerSegCount;
        const o = outerSegCount * 8;
        outerSegs[o] = ax; outerSegs[o + 1] = ay; outerSegs[o + 2] = c1x; outerSegs[o + 3] = c1y;
        outerSegs[o + 4] = c2x; outerSegs[o + 5] = c2y; outerSegs[o + 6] = bx; outerSegs[o + 7] = by;
        outerSegCount++;
      }
      function flushOuter() {
        if (!outerSegCount) return;
        ctx.lineCap = 'round';
        for (let pass = 0; pass < 2; pass++) {
          if (pass === 1) ctx.globalCompositeOperation = 'lighter';
          for (let bi = 0; bi < outerActive.length; bi++) {
            const b = outerActive[bi];
            if (!b.n || (b.lighter ? 1 : 0) !== pass) continue;
            ctx.strokeStyle = 'rgba(' + Math.round((b.rq / 31) * 255) + ',' + Math.round((b.gq / 31) * 255) + ',' + Math.round((b.bq / 31) * 255) + ',' + (b.aq / 50).toFixed(2) + ')';
            ctx.lineWidth = b.lq / 20;
            ctx.beginPath();
            for (let j = 0; j < b.n; j++) {
              const o = b.offs[j] * 8;
              ctx.moveTo(outerSegs[o], outerSegs[o + 1]);
              ctx.bezierCurveTo(outerSegs[o + 2], outerSegs[o + 3], outerSegs[o + 4], outerSegs[o + 5], outerSegs[o + 6], outerSegs[o + 7]);
            }
            ctx.stroke();
          }
        }
        ctx.globalCompositeOperation = 'source-over';
      }
      function updateDiag() {
        diag.active = running && !destroyed;
        diag.loopRunning = !!rafId;
        diag.rafId = rafId || null;
        diag.draws = draws;
        diag.nodes = graph ? graph.nodes.length : 0;
        diag.edges = lastEdgesDrawn;
        diag.hoverId = hoverIdx >= 0 && graph ? graph.nodes[hoverIdx].id : null;
        diag.selectedId = selectedIdx >= 0 && graph ? graph.nodes[selectedIdx].id : null;
        diag.playing = playing;
        diag.playSeq = playSeq;
        diag.zoom = cam.zoom;
        diag.theme = theme;
      }
      function drawFrame(now, staticOnly) {
        if (destroyed || !ctx || !graph) return;
        const dt = lastTs ? clamp((now - lastTs) / 1000, 0.001, 0.08) : 0.016;
        if (focusAnim) {
          const t = clamp((now - focusAnim.start) / 650, 0, 1);
          const e = smooth01(t);
          let dyaw = focusAnim.to.yaw - focusAnim.from.yaw;
          while (dyaw > Math.PI) dyaw -= Math.PI * 2;
          while (dyaw < -Math.PI) dyaw += Math.PI * 2;
          cam.yaw = focusAnim.from.yaw + dyaw * e;
          cam.pitch = focusAnim.from.pitch + (focusAnim.to.pitch - focusAnim.from.pitch) * e;
          cam.zoom = focusAnim.from.zoom + (focusAnim.to.zoom - focusAnim.from.zoom) * e;
          if (t >= 1) focusAnim = null;
        } else if (!staticOnly && !isReduced() && !dragging && hoverIdx < 0) {
          cam.yaw += dt * 0.075;
        }
        const reduced = isReduced();
        const elapsed = playing ? (now - playStart) : 99999;
        if (playing && elapsed > PLAY_DUR) playing = false;
        const N = graph.nodes.length;
        const kVisDt = (reduced || staticOnly) ? 1 : dt;
        const kIn = 1 - Math.exp(-6.5 * kVisDt);
        const kOut = 1 - Math.exp(-3.4 * kVisDt);
        const hasHover = hoverIdx >= 0;
        const focusIdx = hoverIdx >= 0 ? hoverIdx : selectedIdx;
        for (let i = 0; i < N; i++) {
          const n = graph.nodes[i];
          const isHov = i === hoverIdx;
          const isNbr = hasHover && hoverNbrSet.has(i);
          let targetVis = regionLevel(n.regionKey);
          if (focusRegionKey && n.regionKey !== focusRegionKey && n.regionKey !== 'global') targetVis = Math.min(targetVis, 0.14);
          if (hasHover) targetVis = (isHov || isNbr) ? 1.0 : Math.min(targetVis, 0.12);
          if (n.state === 1) targetVis *= 0.45;
          const targetScale = isHov ? 1.55 : isNbr ? 1.25 : (i === selectedIdx ? 1.25 : 1.0);
          const targetGlow = isHov ? 1.0 : isNbr ? 0.65 : (act.injectedSet.has(i) ? 0.55 : 0.0);
          nodeVis[i] += (targetVis - nodeVis[i]) * (targetVis > nodeVis[i] ? kIn : kOut);
          nodeGlow[i] += (targetGlow - nodeGlow[i]) * (targetGlow > nodeGlow[i] ? kIn : kOut);
          nodeScale[i] += (targetScale - nodeScale[i]) * (targetScale > nodeScale[i] ? kIn : kOut);
        }
        const cy = Math.cos(cam.yaw); const sy = Math.sin(cam.yaw);
        const cp = Math.cos(cam.pitch); const sp = Math.sin(cam.pitch);
        const focal = Math.min(W, H) * 1.48;
        for (let i = 0; i < N; i++) {
          const p = graph.nodes[i].pos;
          projectScalar(p[0], p[1], p[2], scratchProj, cy, sy, cp, sp, focal);
          projX[i] = scratchProj[0]; projY[i] = scratchProj[1]; projZ[i] = scratchProj[2]; projS[i] = scratchProj[3];
        }
        ctx.clearRect(0, 0, W, H);
        if (bg) ctx.drawImage(bg, 0, 0, W, H);
        const dark = isRef();
        const midNeutral = dark ? NEURAL_MID_DARK : NEURAL_MID_LIGHT;
        const tSec = now * 0.001;
        const swayFreq = 2 * Math.PI * 0.45;
        const swayAmp = md.swayAmp;
        // 边：复用 edgeOrder/edgeAvgZ 数组，按深度后->前排序后逐条绘制（全边绘制，真源口径）。
        whiteCounts.fill(0);
        for (let bi = 0; bi < outerActive.length; bi++) outerActive[bi].n = 0;
        outerActive.length = 0;
        outerSegCount = 0;
        let mE = 0;
        for (let ei = 0; ei < graph.edges.length; ei++) {
          const e = graph.edges[ei];
          const avgVis = Math.min(nodeVis[e.s], nodeVis[e.t]);
          const inc = focusIdx >= 0 && (e.s === focusIdx || e.t === focusIdx);
          edgeAvgZ[ei] = (projZ[e.s] + projZ[e.t]) * 0.5;
          edgeVis[ei] = avgVis;
          edgeInc[ei] = inc ? 1 : 0;
          if (avgVis >= 0.03 || inc) edgeOrder[mE++] = ei;
        }
        edgeOrder.length = mE;
        edgeOrder.sort((a, b) => edgeAvgZ[a] - edgeAvgZ[b]);
        let edgesDrawn = 0;
        for (let k = 0; k < mE; k++) {
          const ei = edgeOrder[k];
          const e = graph.edges[ei];
          const nA = graph.nodes[e.s]; const nB = graph.nodes[e.t];
          if (!nA || !nB) continue;
          const inc = !!edgeInc[ei];
          const avgVis = edgeVis[ei];
          const isActEdge = (act.injectedSet.has(e.s) || act.injectedSet.has(e.t)) && (playing || inc);
          const boosted = isActEdge || inc;
          let colA = dark ? colDarkE[e.s] : (boosted ? colLightEB[e.s] : colLight[e.s]);
          let colB = dark ? colDarkE[e.t] : (boosted ? colLightEB[e.t] : colLight[e.t]);
          if (isActEdge && !dark) {
            colA = neuralMixRgb(colA, md.activeRgb, 0.56);
            colB = neuralMixRgb(colB, md.activeRgb, 0.56);
          }
          let mCol = midNeutral;
          if (dark) mCol = neuralMixInto(scratchM, colA, colB, 0.5);
          const sway = reduced ? 0 : Math.sin(tSec * swayFreq + e.swayPhase) * swayAmp * (e.crossReg ? 1.15 : 1.0);
          projectScalar(e.p1Base[0] + e.swayDir[0] * sway, e.p1Base[1] + e.swayDir[1] * sway, e.p1Base[2] + e.swayDir[2] * sway, c1Scratch, cy, sy, cp, sp, focal);
          const sway2 = e.styleKind === 0 ? sway * 0.88 : -sway * 0.72;
          projectScalar(e.p2Base[0] + e.swayDir[0] * sway2, e.p2Base[1] + e.swayDir[1] * sway2, e.p2Base[2] + e.swayDir[2] * sway2, c2Scratch, cy, sy, cp, sp, focal);
          const ax = projX[e.s]; const ay = projY[e.s]; const bx = projX[e.t]; const by = projY[e.t];
          const batchable = e.rel === 'parent' && !e.crossReg;
          if (dark) {
            const dEnd = inc ? 0.74 : avgVis * 0.36;
            const dMid = inc ? 0.34 : avgVis * 0.15;
            if (batchable) {
              neuralMixInto(scratchMix, colA, colB, 0.5);
              queueOuter(scratchMix, (dEnd * 0.70 + dMid * 0.30) * 1.06, inc ? 1.05 : 0.82, !!inc, ax, ay, c1Scratch[0], c1Scratch[1], c2Scratch[0], c2Scratch[1], bx, by);
            } else {
              if (inc || e.crossReg) ctx.globalCompositeOperation = 'lighter';
              drawSilk(ax, ay, c1Scratch[0], c1Scratch[1], c2Scratch[0], c2Scratch[1], bx, by, colA, colB, mCol,
                dEnd, dMid, inc ? 1.05 : 0.82, 0, 0, 0, false);
              if (inc || e.crossReg) ctx.globalCompositeOperation = 'source-over';
            }
          } else {
            const damp = (inc || isActEdge) ? e.dampRelax : e.dampBase;
            const lw = inc ? 1.55 : isActEdge ? 1.35 : (nA.isSuperHub || nB.isSuperHub || e.crossReg ? 1.15 : 0.90);
            const aEnd = inc ? 0.82 : isActEdge ? Math.min(0.80, avgVis * 0.74 * damp) : avgVis * 0.62 * damp;
            const aMid = inc ? 0.38 : isActEdge ? Math.min(0.36, avgVis * 0.30 * damp) : avgVis * 0.24 * damp;
            const taperLod = inc || (isActEdge && (((ei * 40503) >>> 0) % 2 === 0)) || (((ei * 2654435761) >>> 0) % 6 === 0);
            if (taperLod && (nA.degree >= 8 || nB.degree >= 8 || inc || isActEdge)) {
              drawDelicateTaper(ax, ay, c1Scratch[0], c1Scratch[1], c2Scratch[0], c2Scratch[1], bx, by, nA.taperW, nB.taperW, 0.75, colA, colB, mCol, aEnd * 0.56, aMid * 0.22, aEnd * 0.56);
            }
            const wEndA = inc ? 0.68 : avgVis * 0.54 * clamp(damp * 1.15, 0.48, 0.95);
            const wMidA = inc ? 0.32 : avgVis * 0.24 * clamp(damp * 1.05, 0.30, 0.75);
            if (batchable) {
              neuralMixInto(scratchMix, colA, colB, 0.5);
              neuralMixInto(scratchMix2, scratchMix, mCol, 0.14);
              queueOuter(scratchMix2, (aEnd * 0.70 + aMid * 0.30) * 1.06, lw, false, ax, ay, c1Scratch[0], c1Scratch[1], c2Scratch[0], c2Scratch[1], bx, by);
            } else {
              drawSilk(ax, ay, c1Scratch[0], c1Scratch[1], c2Scratch[0], c2Scratch[1], bx, by, colA, colB, mCol, aEnd, aMid, lw, 0.46, 0, 0, false);
            }
            const wAlpha = clamp((wEndA * 0.68 + wMidA * 0.32) * 1.03, 0, 1);
            if (wAlpha > 0.03) {
              let bi = Math.round((wAlpha - WHITE_BUCKETS[0]) / 0.068);
              if (bi < 0) bi = 0; else if (bi >= WHITE_BUCKETS.length) bi = WHITE_BUCKETS.length - 1;
              const cnt = whiteCounts[bi];
              const off = (bi * whiteStride + cnt) * 8;
              if (cnt < whiteStride && off + 8 <= whiteSegs.length) {
                whiteSegs[off] = ax; whiteSegs[off + 1] = ay;
                whiteSegs[off + 2] = c1Scratch[0]; whiteSegs[off + 3] = c1Scratch[1];
                whiteSegs[off + 4] = c2Scratch[0]; whiteSegs[off + 5] = c2Scratch[1];
                whiteSegs[off + 6] = bx; whiteSegs[off + 7] = by;
                whiteCounts[bi] = cnt + 1;
              }
            }
          }
          edgesDrawn++;
        }
        flushOuter();
        // PERF: flush batched white core filaments (drawn on top of outer colored silks; same Bezier geometry).
        if (!dark) {
          ctx.lineCap = 'round';
          ctx.lineWidth = 0.46;
          for (let b = 0; b < WHITE_BUCKETS.length; b++) {
            const cnt = whiteCounts[b];
            if (!cnt) continue;
            ctx.strokeStyle = 'rgba(255,255,255,' + WHITE_BUCKETS[b].toFixed(3) + ')';
            ctx.beginPath();
            const base = b * whiteStride * 8;
            for (let j = 0; j < cnt; j++) {
              const o = base + j * 8;
              ctx.moveTo(whiteSegs[o], whiteSegs[o + 1]);
              ctx.bezierCurveTo(whiteSegs[o + 2], whiteSegs[o + 3], whiteSegs[o + 4], whiteSegs[o + 5], whiteSegs[o + 6], whiteSegs[o + 7]);
            }
            ctx.stroke();
          }
        }
        // 激活回放：注入节点沿 hub->内核的弧光珠 + 波纹（真源 L887-937，2100ms）。
        if (playing && !reduced && act.injected.length) {
          const u = clamp((elapsed - 250) / 1450, 0, 1);
          const endPos = graph.globalHubIdx >= 0 && graph.nodes[graph.globalHubIdx] ? graph.nodes[graph.globalHubIdx].pos : [0, 0, 0];
          const endX = graph.globalHubIdx >= 0 ? projX[graph.globalHubIdx] : W * 0.5;
          const endY = graph.globalHubIdx >= 0 ? projY[graph.globalHubIdx] : H * 0.52;
          for (let k = 0; k < act.injected.length; k++) {
            const idx = act.injected[k];
            const n = graph.nodes[idx];
            if (!n) continue;
            const borrowed = act.borrowed.has(n.regionKey);
            let hubIdx = graph.hubIdxByRegion[n.regionKey];
            if (borrowed && act.activeRegion && graph.hubIdxByRegion[act.activeRegion] >= 0) hubIdx = graph.hubIdxByRegion[act.activeRegion];
            const p0 = n.pos;
            let mx; let my; let mz;
            if (hubIdx >= 0 && hubIdx !== idx && graph.nodes[hubIdx]) {
              const hp = graph.nodes[hubIdx].pos;
              mx = hp[0]; my = hp[1]; mz = hp[2];
            } else {
              mx = (p0[0] + endPos[0]) * 0.5; my = (p0[1] + endPos[1]) * 0.5; mz = (p0[2] + endPos[2]) * 0.5;
            }
            const ml = Math.sqrt(mx * mx + my * my + mz * mz);
            const ux = ml > 1e-8 ? (mx / ml) * 0.08 : 0.08;
            const uy = ml > 1e-8 ? (my / ml) * 0.08 : 0;
            const uz = ml > 1e-8 ? (mz / ml) * 0.08 : 0;
            const ctrlX = mx + ux; const ctrlY = my + uy; const ctrlZ = mz + uz;
            const ddx = p0[0] - endPos[0]; const ddy = p0[1] - endPos[1]; const ddz = p0[2] - endPos[2];
            if (ddx * ddx + ddy * ddy + ddz * ddz > 0.0009) {
              projectScalar(ctrlX, ctrlY, ctrlZ, scratchProj, cy, sy, cp, sp, focal);
              if (dark) ctx.globalCompositeOperation = 'lighter';
              drawSilk(projX[idx], projY[idx], scratchProj[0], scratchProj[1], scratchProj[0], scratchProj[1], endX, endY,
                md.activeRgb, md.activeRgb, md.activeRgb, dark ? 0.44 : 0.58, dark ? 0.20 : 0.28, 1.15, 0.45, dark ? 0.42 : 0.72, dark ? 0.18 : 0.35, !dark);
              if (dark) ctx.globalCompositeOperation = 'source-over';
            }
            if (elapsed > 280 && elapsed < 1750) {
              for (const back of [0.06, 0.03, 0]) {
                const tt = u - back;
                if (tt < 0 || tt > 1) continue;
                const iv = 1 - tt;
                const ex = iv * iv * p0[0] + 2 * iv * tt * ctrlX + tt * tt * endPos[0];
                const ey = iv * iv * p0[1] + 2 * iv * tt * ctrlY + tt * tt * endPos[1];
                const ez = iv * iv * p0[2] + 2 * iv * tt * ctrlZ + tt * tt * endPos[2];
                projectScalar(ex, ey, ez, scratchProj, cy, sy, cp, sp, focal);
                const cr = back === 0 ? 2.6 : back === 0.03 ? 1.8 : 1.1;
                ctx.fillStyle = neuralRgba(back === 0 ? md.activeRgb : md.activeCore, back === 0 ? 0.90 : 0.45);
                ctx.beginPath(); ctx.arc(scratchProj[0], scratchProj[1], cr, 0, Math.PI * 2); ctx.fill();
                if (back === 0) {
                  ctx.fillStyle = 'rgba(255,255,255,0.95)';
                  ctx.beginPath(); ctx.arc(scratchProj[0], scratchProj[1], cr * 0.48, 0, Math.PI * 2); ctx.fill();
                }
              }
            }
            const lt = (elapsed - 200 - k * 55) / 850;
            if (lt > 0 && lt < 1) {
              ctx.strokeStyle = neuralRgba(md.activeRgb, (1 - lt) * 0.48);
              ctx.lineWidth = 0.8;
              ctx.beginPath(); ctx.arc(projX[idx], projY[idx], 3 + lt * 20, 0, Math.PI * 2); ctx.stroke();
            }
          }
        }
        // 节点：按深度后->前，hover 最后画。
        drawOrder.sort((a, b) => {
          if (a === hoverIdx) return 1;
          if (b === hoverIdx) return -1;
          return projZ[a] - projZ[b];
        });
        for (let k = 0; k < N; k++) {
          const i = drawOrder[k];
          const vis = nodeVis[i];
          if (vis < 0.03) continue;
          const n = graph.nodes[i];
          const px = projX[i]; const py = projY[i];
          const isHov = i === hoverIdx;
          const isNbr = hasHover && hoverNbrSet.has(i);
          let nodeR = 2;
          if (dark) {
            const rgb = colDarkE[i];
            const r = clamp(n.coreR * 1.25 * nodeScale[i], 1.0, 3.8);
            nodeR = r;
            if (n.auraR > 0 || isHov) {
              ctx.globalAlpha = 1;
              ctx.globalCompositeOperation = 'lighter';
              const hr = isHov ? Math.max(n.auraR, 10) * 1.4 : n.auraR;
              const hg = ctx.createRadialGradient(px, py, 0, px, py, hr);
              hg.addColorStop(0, neuralRgba(rgb, isHov ? 0.42 : 0.24 * vis));
              hg.addColorStop(1, neuralRgba(rgb, 0));
              ctx.fillStyle = hg;
              ctx.beginPath(); ctx.arc(px, py, hr, 0, Math.PI * 2); ctx.fill();
              ctx.globalCompositeOperation = 'source-over';
            }
            ctx.globalAlpha = vis * 0.94;
            ctx.fillStyle = neuralRgba(colDarkN[i], 1);
            ctx.beginPath(); ctx.arc(px, py, r, 0, Math.PI * 2); ctx.fill();
            ctx.globalAlpha = 1;
            if (isHov) {
              ctx.strokeStyle = neuralRgba(rgb, 0.88);
              ctx.lineWidth = 1.0;
              ctx.beginPath(); ctx.arc(px, py, Math.max(r, 2.5) + 4.5, 0, Math.PI * 2); ctx.stroke();
              ctx.strokeStyle = neuralRgba(rgb, 0.36);
              ctx.lineWidth = 0.7;
              ctx.beginPath(); ctx.arc(px, py, Math.max(r, 2.5) + 9.0, 0, Math.PI * 2); ctx.stroke();
            } else if (isNbr) {
              ctx.strokeStyle = neuralRgba(rgb, 0.56);
              ctx.lineWidth = 0.8;
              ctx.beginPath(); ctx.arc(px, py, Math.max(r, 2.0) + 3.2, 0, Math.PI * 2); ctx.stroke();
            }
          } else {
            const rgb = (isHov || isNbr) ? colLightNB[i] : colLight[i];
            const r = clamp(n.coreR * nodeScale[i], 0.85, 2.75);
            nodeR = r;
            ctx.globalAlpha = vis;
            ctx.fillStyle = neuralRgba(rgb, n.degree >= 8 ? 0.88 : 0.78);
            ctx.beginPath(); ctx.arc(px, py, r, 0, Math.PI * 2); ctx.fill();
            if (n.degree >= 2 || isHov || isNbr) {
              const wr = clamp(r * 0.48, 0.55, 1.35);
              ctx.fillStyle = 'rgba(255,255,255,0.94)';
              ctx.beginPath(); ctx.arc(px, py, wr, 0, Math.PI * 2); ctx.fill();
            }
            if (n.degree >= 25) {
              const sr = clamp(4.5 + Math.log1p(n.degree) * 1.4, 6.0, 12.0);
              const wg = ctx.createRadialGradient(px, py, 0, px, py, sr);
              wg.addColorStop(0, 'rgba(255,255,255,0.78)');
              neuralMixInto(scratchMix, rgb, [255, 255, 255], 0.65);
              wg.addColorStop(0.35, neuralRgba(scratchMix, 0.35));
              wg.addColorStop(1, neuralRgba(rgb, 0));
              ctx.fillStyle = wg;
              ctx.beginPath(); ctx.arc(px, py, sr, 0, Math.PI * 2); ctx.fill();
            }
            if (isHov) {
              ctx.strokeStyle = neuralRgba(rgb, 0.82);
              ctx.lineWidth = 1.0;
              ctx.beginPath(); ctx.arc(px, py, Math.max(r, 2.5) + 4.5, 0, Math.PI * 2); ctx.stroke();
              ctx.strokeStyle = neuralRgba(rgb, 0.30);
              ctx.lineWidth = 0.7;
              ctx.beginPath(); ctx.arc(px, py, Math.max(r, 2.5) + 9.0, 0, Math.PI * 2); ctx.stroke();
            } else if (isNbr) {
              ctx.strokeStyle = neuralRgba(rgb, 0.45);
              ctx.lineWidth = 0.8;
              ctx.beginPath(); ctx.arc(px, py, Math.max(r, 2.0) + 3.2, 0, Math.PI * 2); ctx.stroke();
            }
            ctx.globalAlpha = 1;
          }
          // 候选扫描：细银灰圈短暂闪一下（0–400ms 后消失，真源外本应用保留项）。
          if (playing && !reduced && act.candidateSet.has(i)) {
            const ord = act.candidateOrder.get(i) || 0;
            const lt = (elapsed - Math.min(300, ord * 30)) / 400;
            if (lt > 0 && lt < 1) {
              const a = Math.sin(lt * Math.PI);
              ctx.strokeStyle = dark ? 'rgba(190,178,150,' + (0.75 * a).toFixed(3) + ')' : 'rgba(100,116,139,' + (0.75 * a).toFixed(3) + ')';
              ctx.lineWidth = 1;
              ctx.beginPath(); ctx.arc(px, py, nodeR + 3 + lt * 3, 0, Math.PI * 2); ctx.stroke();
            }
          }
        }
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        draws++;
        lastTs = now;
        lastEdgesDrawn = edgesDrawn;
        updateDiag();
      }
      function loop(ts) {
        rafId = null;
        if (!running || destroyed) { updateDiag(); return; }
        drawFrame(ts, false);
        if (running && !isReduced() && !destroyed) rafId = requestAnimationFrame(loop);
        updateDiag();
      }
      function start() {
        if (destroyed) return;
        running = true;
        lastTs = 0;
        if (isReduced()) drawFrame(performance.now(), true);
        else if (!rafId) rafId = requestAnimationFrame(loop);
        updateDiag();
      }
      function stop() {
        running = false;
        if (rafId) { try { cancelAnimationFrame(rafId); } catch (e) { /* ignore */ } rafId = null; }
        updateDiag();
      }
      function drawStatic() { if (!rafId) drawFrame(performance.now(), true); }
      function animateCamTo(to) {
        if (isReduced()) { cam = { yaw: to.yaw, pitch: to.pitch, zoom: to.zoom }; focusAnim = null; drawFrame(performance.now(), true); return; }
        focusAnim = { from: { yaw: cam.yaw, pitch: cam.pitch, zoom: cam.zoom }, to, start: performance.now() };
        if (!running) start();
        else if (!rafId) rafId = requestAnimationFrame(loop);
      }
      function camToDirection(d, zoom, maxPitch) {
        const len = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
        if (len < 1e-6) { animateCamTo({ yaw: cam.yaw, pitch: cam.pitch, zoom }); return; }
        const yaw = Math.atan2(-d[0], d[2]);
        const horiz = Math.sqrt(d[0] * d[0] + d[2] * d[2]);
        const pitch = clamp(Math.atan2(d[1], Math.max(0.05, horiz)), -(maxPitch || 1.2), (maxPitch || 1.2));
        animateCamTo({ yaw, pitch, zoom });
      }
      function hitTest(x, y) {
        if (!graph) return -1;
        let best = -1; let bestScore = 1e9;
        for (let i = 0; i < graph.nodes.length; i++) {
          if (nodeVis[i] < 0.12) continue;
          const dx = projX[i] - x; const dy = projY[i] - y;
          const d = Math.sqrt(dx * dx + dy * dy);
          const thr = graph.nodes[i].hub ? 12 : 8.5;
          if (d < thr) {
            const score = d - projZ[i] * 2;
            if (score < bestScore) { best = i; bestScore = score; }
          }
        }
        return best;
      }
      function setHoverIdx(idx, x, y) {
        lastHoverX = x; lastHoverY = y;
        if (idx === hoverIdx) return;
        hoverIdx = idx;
        hoverNbrSet = new Set();
        if (idx >= 0 && graph && graph.adj[idx]) { for (const nb of graph.adj[idx]) hoverNbrSet.add(nb); }
        canvas.style.cursor = idx >= 0 ? 'pointer' : (dragging ? 'grabbing' : 'grab');
      }
      const onDown = (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        const rect = canvas.getBoundingClientRect();
        lastHoverX = e.clientX - rect.left; lastHoverY = e.clientY - rect.top;
        dragging = true; dragMoved = 0; lastPX = e.clientX; lastPY = e.clientY;
        canvas.style.cursor = 'grabbing';
        try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      };
      const onMove = (e) => {
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left; const y = e.clientY - rect.top;
        lastHoverX = x; lastHoverY = y;
        if (dragging) {
          const dx = e.clientX - lastPX; const dy = e.clientY - lastPY;
          lastPX = e.clientX; lastPY = e.clientY;
          dragMoved += Math.abs(dx) + Math.abs(dy);
          cam.yaw += dx * 0.0065;
          cam.pitch = clamp(cam.pitch + dy * 0.0065, -1.25, 1.25);
          focusAnim = null;
          if (!rafId) drawFrame(performance.now(), true);
          return;
        }
        const idx = hitTest(x, y);
        const changed = idx !== hoverIdx;
        setHoverIdx(idx, x, y);
        if (changed || idx >= 0) onHover(idx >= 0 && graph ? graph.nodes[idx] : null, x, y);
        if (!rafId) drawFrame(performance.now(), true);
      };
      const onUp = () => {
        if (!dragging) return;
        dragging = false;
        if (dragMoved < 6) {
          const idx = hitTest(lastHoverX, lastHoverY);
          selectedIdx = idx;
          onSelect(idx >= 0 && graph ? graph.nodes[idx] : null);
        }
        canvas.style.cursor = hoverIdx >= 0 ? 'pointer' : 'grab';
        if (!rafId) drawFrame(performance.now(), true);
        updateDiag();
      };
      const onLeave = () => {
        if (hoverIdx !== -1) { hoverIdx = -1; hoverNbrSet = new Set(); onHover(null, 0, 0); }
        if (!rafId) drawFrame(performance.now(), true);
      };
      const onWheel = (e) => {
        e.preventDefault();
        cam.zoom = clamp(cam.zoom * Math.exp(-e.deltaY * 0.0012), 0.65, 3.0);
        if (!rafId) drawFrame(performance.now(), true);
      };
      const onMedia = () => {
        if (isReduced()) {
          if (rafId) { try { cancelAnimationFrame(rafId); } catch (e) { /* ignore */ } rafId = null; }
          drawFrame(performance.now(), true);
        } else if (running && !rafId) {
          rafId = requestAnimationFrame(loop);
        }
      };
      canvas.addEventListener('pointerdown', onDown);
      canvas.addEventListener('pointermove', onMove);
      canvas.addEventListener('pointerup', onUp);
      canvas.addEventListener('pointercancel', onUp);
      canvas.addEventListener('pointerleave', onLeave);
      canvas.addEventListener('wheel', onWheel, { passive: false });
      if (reducedQuery && typeof reducedQuery.addEventListener === 'function') {
        try { reducedQuery.addEventListener('change', onMedia); } catch (e) { /* ignore */ }
      }
      if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => resize());
        try { ro.observe(canvas); } catch (e) { /* ignore */ }
      }
      window.addEventListener('resize', resize);
      resize();
      updateDiag();
      return {
        setTheme(next) {
          const nt = next === 'ink' ? 'ink' : 'obsidian';
          if (nt === theme) { updateDiag(); return; }
          theme = nt; md = NEURAL_MODES[theme];
          refreshColors();
          bakeBg();
          drawStatic();
          updateDiag();
        },
        setGraph(dec) {
          graph = dec || null;
          const N = graph ? graph.nodes.length : 0;
          const E = graph ? graph.edges.length : 0;
          projX = new Float32Array(N); projY = new Float32Array(N); projZ = new Float32Array(N); projS = new Float32Array(N);
          nodeVis = new Float32Array(N); nodeGlow = new Float32Array(N); nodeScale = new Float32Array(N);
          drawOrder = new Array(N);
          for (let i = 0; i < N; i++) drawOrder[i] = i;
          edgeOrder = new Array(E);
          edgeAvgZ = new Float32Array(E); edgeVis = new Float32Array(E); edgeInc = new Uint8Array(E);
          whiteStride = Math.max(1, E);
          whiteSegs = new Float32Array(WHITE_BUCKETS.length * whiteStride * 8);
          whiteCounts.fill(0);
          outerSegs = new Float32Array(Math.max(1, E) * 8);
          outerSegCount = 0; outerActive.length = 0; OUTER_POOL.clear();
          if (selectedIdx >= N) selectedIdx = -1;
          if (hoverIdx >= N) { hoverIdx = -1; hoverNbrSet = new Set(); }
          if (focusRegionKey && graph && !graph.regions.some((r) => r.k === focusRegionKey)) focusRegionKey = null;
          refreshColors();
          deriveActivation();
          initNodeState();
          drawStatic();
          updateDiag();
        },
        setActivation(raw) {
          actRaw = raw || null;
          deriveActivation();
          drawStatic();
          updateDiag();
        },
        play() {
          playStart = performance.now();
          playSeq++;
          if (isReduced()) {
            playing = false;
            drawFrame(performance.now(), true);
          } else {
            playing = true;
            if (!running) start();
            else if (!rafId) rafId = requestAnimationFrame(loop);
          }
          updateDiag();
        },
        start, stop, drawStatic, resize,
        focusRegion(key) {
          focusRegionKey = key || null;
          if (!key || !graph) { drawStatic(); return; }
          const reg = graph.regions.find((r) => r.k === key);
          if (!reg) { drawStatic(); return; }
          if (key === 'global') animateCamTo({ yaw: HOME.yaw, pitch: HOME.pitch, zoom: 1.45 });
          else camToDirection(reg.center, 1.6, 1.1);
        },
        getFocusRegion() { return focusRegionKey; },
        focusNodeIdx(idx) {
          if (!graph || idx < 0) return;
          selectedIdx = idx;
          camToDirection(graph.nodes[idx].pos, 1.7);
          updateDiag();
        },
        selectId(id) {
          if (!id || !graph) { selectedIdx = -1; drawStatic(); updateDiag(); return -1; }
          const idx = graph.byId[id];
          selectedIdx = idx === undefined ? -1 : idx;
          drawStatic();
          updateDiag();
          return selectedIdx;
        },
        resetView() {
          focusRegionKey = null;
          selectedIdx = -1;
          animateCamTo({ yaw: HOME.yaw, pitch: HOME.pitch, zoom: HOME.zoom });
          updateDiag();
        },
        destroy() {
          destroyed = true;
          stop();
          try { canvas.removeEventListener('pointerdown', onDown); } catch (e) { /* ignore */ }
          try { canvas.removeEventListener('pointermove', onMove); } catch (e) { /* ignore */ }
          try { canvas.removeEventListener('pointerup', onUp); } catch (e) { /* ignore */ }
          try { canvas.removeEventListener('pointercancel', onUp); } catch (e) { /* ignore */ }
          try { canvas.removeEventListener('pointerleave', onLeave); } catch (e) { /* ignore */ }
          try { canvas.removeEventListener('wheel', onWheel); } catch (e) { /* ignore */ }
          try { window.removeEventListener('resize', resize); } catch (e) { /* ignore */ }
          if (ro) { try { ro.disconnect(); } catch (e) { /* ignore */ } ro = null; }
          if (reducedQuery && typeof reducedQuery.removeEventListener === 'function') {
            try { reducedQuery.removeEventListener('change', onMedia); } catch (e) { /* ignore */ }
          }
          diag.active = false; diag.loopRunning = false; diag.rafId = null; diag.theme = theme;
        },
      };
    }

    // ------------------------------------------------------------ 共享记忆动作（钉选直发 / 标为过时行内确认；NeuralFull 与 ProjectTab 共用，无原生弹窗）
    function stateLabel(state) {
      if (state === 'active') return '生效中';
      if (state === 'superseded') return '已过时';
      if (state === 'archived') return '已归档';
      if (state === 'tombstoned') return '已删除';
      return state || '';
    }
    const SUP_DEFAULT_REASON = '面板人工标记过时';
    function useMemoryActions(opts) {
      const onSuccessRef = React.useRef(opts && opts.onSuccess);
      onSuccessRef.current = opts && opts.onSuccess;
      const [busyAction, setBusyAction] = React.useState('');
      const [actionError, setActionError] = React.useState('');
      const [confirmSup, setConfirmSup] = React.useState(false);
      const [supReason, setSupReason] = React.useState(SUP_DEFAULT_REASON);
      const busyRef = React.useRef('');
      const setBusy = (v) => { busyRef.current = v; setBusyAction(v); };
      const resetActions = React.useCallback(() => {
        busyRef.current = '';
        setBusyAction('');
        setActionError('');
        setConfirmSup(false);
        setSupReason(SUP_DEFAULT_REASON);
      }, []);
      // MemoryFloat 的 Esc 需要知道确认条是否展开（展开时 Esc 只取消确认、不得关气泡）
      React.useEffect(() => {
        try { shared.supConfirmOpen = confirmSup; } catch (e) { /* ignore */ }
        return () => { try { if (shared.supConfirmOpen === confirmSup) shared.supConfirmOpen = false; } catch (e) { /* ignore */ } };
      }, [confirmSup]);
      const openSupConfirm = React.useCallback(() => {
        if (busyRef.current) return;
        setActionError('');
        setSupReason(SUP_DEFAULT_REASON);
        setConfirmSup(true);
      }, []);
      const cancelSupConfirm = React.useCallback(() => {
        if (busyRef.current === 'sup') return;
        setConfirmSup(false);
        setSupReason(SUP_DEFAULT_REASON);
      }, []);
      const doPin = async (m) => {
        if (!m || busyRef.current) return;
        const next = m.pinned ? 0 : 1;
        setBusy('pin'); setActionError('');
        try {
          const r = await api('/memories/' + encodeURIComponent(m.id) + '/pin', { method: 'POST', body: JSON.stringify({ pinned: next }) });
          if (!r.ok) { setActionError((r.data && r.data.error) || '操作失败'); return; }
          shared.bumpGraph();
          if (onSuccessRef.current) onSuccessRef.current(m, 'pin');
        } catch (e) {
          setActionError('请求失败：' + String(e && e.message ? e.message : e));
        } finally { setBusy(''); }
      };
      const confirmSupersede = async (m) => {
        if (!m || busyRef.current) return;
        const reason = String(supReason || '').trim() || SUP_DEFAULT_REASON;
        setBusy('sup'); setActionError('');
        try {
          const r = await api('/memories/' + encodeURIComponent(m.id) + '/supersede', { method: 'POST', body: JSON.stringify({ reason }) });
          if (!r.ok) { setActionError((r.data && r.data.error) || '操作失败'); return; }
          setConfirmSup(false);
          setSupReason(SUP_DEFAULT_REASON);
          shared.bumpGraph();
          if (onSuccessRef.current) onSuccessRef.current(m, 'supersede');
        } catch (e) {
          setActionError('请求失败：' + String(e && e.message ? e.message : e));
        } finally { setBusy(''); }
      };
      return {
        busyAction, actionError, setActionError,
        confirmSup, supReason, setSupReason,
        resetActions, openSupConfirm, cancelSupConfirm, doPin, confirmSupersede,
      };
    }
    function SupersedeConfirmBar(props) {
      const a = props.actions;
      const m = props.memory;
      const barRef = React.useRef(null);
      const inputRef = React.useRef(null);
      const confirmOpen = !!(a && a.confirmSup);
      React.useEffect(() => {
        if (!confirmOpen) return;
        try { if (inputRef.current) inputRef.current.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
        try {
          if (barRef.current) {
            let reducedMotion = false;
            try { reducedMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { /* ignore */ }
            barRef.current.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
          }
        } catch (e) { /* ignore */ }
      }, [confirmOpen]);
      if (!a || !a.confirmSup || !m) return null;
      const busy = a.busyAction === 'sup';
      const neural = props.variant === 'neural';
      const btnCls = neural ? 'chimera-neural-btn' : 'chimera-btn';
      const btnStyle = neural
        ? { width: 'auto', padding: '0 10px', fontSize: 11 }
        : { height: 24, padding: '0 8px', fontSize: 11 };
      const wrapStyle = neural ? undefined : {
        marginTop: 10, padding: 10, borderRadius: 'var(--dsw-radius-sm)',
        border: '0.5px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-interactive-bg-hover)',
        display: 'flex', flexDirection: 'column', gap: 8,
      };
      const textStyle = neural ? undefined : { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-primary)' };
      const inputStyle = neural ? undefined : {
        width: '100%', height: 28, boxSizing: 'border-box', padding: '0 9px',
        borderRadius: 'var(--dsw-radius-sm)', border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        font: '12px/18px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif',
      };
      return h('div', {
        key: 'supconfirm', ref: barRef, role: 'group', 'aria-label': '确认标为过时',
        className: neural ? 'chimera-neural-confirm' : undefined, style: wrapStyle,
      }, [
        h('div', { key: 't', className: neural ? 'chimera-neural-confirm-text' : undefined, style: textStyle }, '标记为过时？旧记录不会删除，会写账本与修订'),
        h('input', {
          key: 'in', ref: inputRef, type: 'text', value: a.supReason, placeholder: SUP_DEFAULT_REASON,
          'aria-label': '过时原因', disabled: busy,
          className: neural ? 'chimera-neural-confirm-input' : undefined, style: inputStyle,
          onChange: (e) => a.setSupReason(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); a.confirmSupersede(m); } },
        }),
        h('div', { key: 'b', style: { display: 'flex', gap: 8, flexWrap: 'wrap' } }, [
          h('button', { key: 'ok', type: 'button', className: neural ? btnCls + ' chimera-neural-btn-confirm' : btnCls + ' chimera-btn-primary', style: btnStyle, disabled: !!a.busyAction, onClick: () => a.confirmSupersede(m) }, busy ? '处理中…' : '确认标为过时'),
          h('button', { key: 'no', type: 'button', className: btnCls, style: btnStyle, disabled: busy, onClick: () => a.cancelSupConfirm() }, '取消'),
        ]),
      ]);
    }

    // ------------------------------------------------------------ UI Spec v2: 记忆气泡迷你星图（200px / 32px 紧凑条）
    function NeuralMini(props) {
      const s = useShared();
      const floatHeight = typeof props.floatHeight === 'number' ? props.floatHeight : 800;
      const cramped = !!props.cramped;
      const sessionId = s.sessionId || '';
      const theme = s.neuralThemeMode || detectHostTheme();
      const isInk = theme === 'ink';
      const [collapsedUser, setCollapsedUser] = React.useState(() => {
        try { return window.localStorage.getItem('chimera.neuralView.collapsed') === '1'; } catch (e) { return false; }
      });
      const autoCompact = floatHeight < 420;
      const collapsed = collapsedUser || autoCompact || cramped;
      const [nodeCount, setNodeCount] = React.useState(() => (neuralCache ? neuralCache.decoded.nodes.length : 0));
      const [graphLoaded, setGraphLoaded] = React.useState(() => !!neuralCache);
      const [badge, setBadge] = React.useState(() => (neuralCache ? neuralBadgeText(neuralCache.decoded, neuralCache.activation) : '记忆星图'));
      const [tip, setTip] = React.useState(null);
      const [fullOpen, setFullOpen] = React.useState(false);
      const canvasRef = React.useRef(null);
      const engineRef = React.useRef(null);
      const decodedRef = React.useRef(neuralCache ? neuralCache.decoded : null);
      const actRef = React.useRef(neuralCache ? neuralCache.activation : null);
      const pendingPlayRef = React.useRef(false);
      const loadedGraphVersionRef = React.useRef(-1);
      const didInitialRef = React.useRef(false);
      const prevSessionRef = React.useRef(sessionId);
      const prevExpandedRef = React.useRef(false);
      const fullOpenRef = React.useRef(false);
      fullOpenRef.current = fullOpen;

      const onHoverNode = React.useCallback((node, x, y) => {
        if (!node) { setTip((prev) => (prev ? null : prev)); return; }
        const dec = decodedRef.current;
        const rn = dec && dec.regions[node.region] ? dec.regions[node.region].n : node.regionKey;
        const cw = (canvasRef.current && canvasRef.current.clientWidth) || 0;
        const half = Math.min(118, Math.max(40, cw / 2 - 6));
        const cx = cw > 0 ? Math.max(half, Math.min(cw - half, x)) : x;
        setTip((prev) => {
          if (prev && prev.id === node.id && Math.abs(prev.x - cx) < 3 && Math.abs(prev.y - y) < 3) return prev;
          return { id: node.id, title: node.title, regionName: rn, x: cx, y };
        });
      }, []);
      const onSelectNode = React.useCallback((node) => {
        if (node && node.id) { try { shared.focusMemory(node.id); } catch (e) { /* ignore */ } }
      }, []);

      function loadGraph(playAfter) {
        const sess = shared.sessionId || '';
        const qs = new URLSearchParams();
        if (sess) qs.set('sessionId', sess);
        return api('/graph?' + qs.toString()).then((r) => {
          if (!r.ok || !r.data || r.data.ok !== true) return;
          const dec = decodeGraphPayload(r.data);
          decodedRef.current = dec;
          actRef.current = r.data.activation || null;
          neuralCache = { decoded: dec, activation: actRef.current, sessionId: sess };
          loadedGraphVersionRef.current = shared.graphVersion || 0;
          setGraphLoaded(true);
          setNodeCount(dec.nodes.length);
          setBadge(neuralBadgeText(dec, actRef.current));
          const eng = engineRef.current;
          if (eng) {
            eng.setGraph(dec);
            eng.setActivation(actRef.current);
            if (playAfter) eng.play();
          } else if (playAfter) {
            pendingPlayRef.current = true;
          }
        }).catch(() => { /* 服务未起时静默 */ });
      }
      const loadRef = React.useRef(loadGraph);
      React.useEffect(() => { loadRef.current = loadGraph; });

      // 引擎生命周期：折叠/卸载即销毁（rAF 归零）；展开时创建并回放最近一轮
      React.useEffect(() => {
        if (collapsed) {
          if (engineRef.current) { engineRef.current.destroy(); engineRef.current = null; }
          return undefined;
        }
        const canvas = canvasRef.current;
        if (!canvas) return undefined;
        const eng = createNeuralEngine(canvas, { mode: 'mini', theme, onHover: onHoverNode, onSelect: onSelectNode });
        engineRef.current = eng;
        if (decodedRef.current) {
          eng.setGraph(decodedRef.current);
          eng.setActivation(actRef.current);
          const actSess = actRef.current && actRef.current.sessionId ? actRef.current.sessionId : '';
          if (!actSess || !shared.sessionId || actSess === shared.sessionId) eng.play();
          else pendingPlayRef.current = true;
        }
        eng.start();
        if (pendingPlayRef.current && !decodedRef.current) pendingPlayRef.current = false;
        return () => { eng.destroy(); if (engineRef.current === eng) engineRef.current = null; };
      }, [collapsed, onHoverNode, onSelectNode]);

      // 换配色：只重烘焙精灵与底图，不重建引擎/不中断激活回放。
      React.useEffect(() => {
        const eng = engineRef.current;
        if (eng) eng.setTheme(theme);
      }, [theme]);

      // 加载门控：展开/切会话/版本脏时拉图；全屏打开或页面隐藏时不请求；无轮询
      React.useEffect(() => {
        const expandedNow = !collapsed && !fullOpen;
        const wasExpanded = prevExpandedRef.current;
        prevExpandedRef.current = expandedNow;
        if (!expandedNow) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        const ver = shared.graphVersion || 0;
        const dirty = loadedGraphVersionRef.current !== ver;
        const first = !didInitialRef.current;
        const sessChanged = prevSessionRef.current !== sessionId;
        prevSessionRef.current = sessionId;
        if (first || sessChanged || !decodedRef.current) {
          didInitialRef.current = true;
          loadRef.current(true);
        } else if (dirty) {
          loadRef.current(!wasExpanded);
        }
      }, [collapsed, fullOpen, sessionId, s.graphVersion]);

      // 全屏打开时迷你引擎停帧；页面隐藏时停帧；恢复且条件满足时继续
      React.useEffect(() => {
        const eng = engineRef.current;
        if (!eng) return;
        if (collapsed || fullOpen || (typeof document !== 'undefined' && document.hidden)) eng.stop();
        else eng.start();
      }, [collapsed, fullOpen, nodeCount]);
      React.useEffect(() => {
        const onVis = () => {
          const eng = engineRef.current;
          if (typeof document !== 'undefined' && document.hidden) { if (eng) eng.stop(); return; }
          if (!collapsed && !fullOpenRef.current) {
            if ((shared.graphVersion || 0) !== loadedGraphVersionRef.current) loadRef.current(true);
            else if (eng) eng.start();
          }
        };
        document.addEventListener('visibilitychange', onVis);
        return () => document.removeEventListener('visibilitychange', onVis);
      }, [collapsed]);

      // 零轮询激活：noteTurn 的稳定新轮次才触发（气泡可见且展开、非全屏时）
      React.useEffect(() => {
        return shared.onTurn(() => {
          if (!collapsed && !fullOpenRef.current && !(typeof document !== 'undefined' && document.hidden)) loadRef.current(true);
        });
      }, [collapsed]);

      React.useEffect(() => {
        shared.setFullscreenOpen(fullOpen);
        return () => { shared.setFullscreenOpen(false); };
      }, [fullOpen]);

      const toggleCollapsed = () => {
        const next = !collapsedUser;
        setCollapsedUser(next);
        try { window.localStorage.setItem('chimera.neuralView.collapsed', next ? '1' : '0'); } catch (e) { /* ignore */ }
      };
      const closeFull = React.useCallback(() => setFullOpen(false), []);

      const iconBtn = (key, label, title, onClick, text) => h('button', {
        key, type: 'button', className: 'chimera-neural-btn', 'aria-label': label, title, onClick,
      }, text);

      let main;
      if (collapsed) {
        if (cramped) {
          main = h('div', { key: 'nc', className: 'chimera-neural-compact is-tight is-cramped theme-' + theme, 'data-chimera-neural-compact': '1', title: '奇美拉记忆 · 空间不足，收起上方会话面板可展开' }, [
            h('span', { key: 'dot', className: 'chimera-neural-pulse', 'aria-hidden': 'true' }),
            h('span', { key: 't', className: 'chimera-neural-cramped-text' }, '空间不足 · 收起上方会话面板可展开'),
            h('span', { key: 'sp', style: { flex: 1 } }),
            iconBtn('fs', '全屏展开星图', '全屏展开', () => setFullOpen(true), '⛶'),
            h('button', { key: 'x', type: 'button', className: 'chimera-neural-btn', 'aria-label': '收起奇美拉记忆', title: '收起', onClick: () => { if (shared.floatMode === 'overlay') shared.clearOverlay(); else shared.setFloatOpen(false); } }, '×'),
          ]);
        } else {
          main = h('div', { key: 'nc', className: 'chimera-neural-compact' + (autoCompact ? ' is-tight' : '') + ' theme-' + theme, 'data-chimera-neural-compact': '1' }, [
            h('span', { key: 'dot', className: 'chimera-neural-pulse', 'aria-hidden': 'true' }),
            h('span', { key: 't', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              (badge ? badge + ' · ' : '') + (nodeCount > 0 ? nodeCount + ' 节点' : '记忆星图')),
            h('span', { key: 'sp', style: { flex: 1 } }),
            iconBtn('th', isInk ? '切换到深色 · 暗夜神经丛' : '切换到浅色 · 细丝白芯', isInk ? '当前：浅色 · 细丝白芯（点击切换深色 · 暗夜神经丛）' : '当前：深色 · 暗夜神经丛（点击切换浅色 · 细丝白芯）', toggleNeuralTheme, '◐'),
            iconBtn('fs', '全屏展开星图', '全屏展开', () => setFullOpen(true), '⛶'),
            autoCompact ? null : iconBtn('tg', collapsedUser ? '展开星图' : '折叠星图', collapsedUser ? '展开星图' : '折叠星图', toggleCollapsed, collapsedUser ? '▸' : '▾'),
          ]);
        }
      } else {
        main = h('div', { key: 'nv', className: 'chimera-neural theme-' + theme, 'data-neural-theme': theme, style: { height: '200px' } }, [
          h('canvas', { key: 'cv', ref: canvasRef, className: 'chimera-neural-canvas', 'aria-label': '记忆星图（拖拽旋转，点击节点查看详情）' }),
          h('div', { key: 'bar', className: 'chimera-neural-bar' }, [
            h('span', { key: 'badge', className: 'chimera-neural-badge', title: badge }, badge),
            h('span', { key: 'sp', style: { flex: 1 } }),
            iconBtn('th', isInk ? '切换到深色 · 暗夜神经丛' : '切换到浅色 · 细丝白芯', isInk ? '当前：浅色 · 细丝白芯（点击切换深色 · 暗夜神经丛）' : '当前：深色 · 暗夜神经丛（点击切换浅色 · 细丝白芯）', toggleNeuralTheme, '◐'),
            iconBtn('rp', '重放本轮激活', '重放本轮激活', () => {
              const eng = engineRef.current;
              if (eng && actRef.current) eng.play();
              else loadRef.current(true);
            }, '↺'),
            iconBtn('fs', '全屏展开星图', '全屏展开', () => setFullOpen(true), '⛶'),
            iconBtn('tg', '折叠星图', '折叠星图', toggleCollapsed, '▾'),
          ]),
          tip ? h('div', { key: 'tip', className: 'chimera-neural-tip', style: { left: tip.x + 'px', top: tip.y + 'px', transform: tip.y < 46 ? 'translate(-50%, 14px)' : undefined } }, [
            h('div', { key: 'a' }, tip.title),
            h('div', { key: 'b', className: 'chimera-neural-tip-sub' }, tip.regionName),
          ]) : null,
          nodeCount === 0 ? h('div', { key: 'ld', className: 'chimera-neural-empty', style: { padding: '0 14px', textAlign: 'center', pointerEvents: 'none' } },
            graphLoaded ? '记忆库还是空的 · 开始对话或让助手记住关键结论后将自动生长' : '星图加载中…') : null,
        ]);
      }
      return h(React.Fragment, null, [
        h('style', { key: 'ncss' }, NEURAL_CSS_TEXT),
        main,
        fullOpen ? h(NeuralFull, { key: 'full', onClose: closeFull, theme, isInk }) : null,
      ]);
    }

    // ------------------------------------------------------------ UI Spec v2: 全屏星图大窗（86vw×84vh，shell.overlay 顶层浮层）
    function NeuralFull(props) {
      const s = useShared();
      const onClose = props.onClose;
      const theme = props.theme || s.neuralThemeMode || detectHostTheme();
      const isInk = props.isInk !== undefined ? props.isInk : theme === 'ink';
      const [includeSup, setIncludeSup] = React.useState(false);
      const [tick, setTick] = React.useState(0);
      const [focusRegion, setFocusRegion] = React.useState(null);
      const [selectedId, setSelectedId] = React.useState('');
      const [tip, setTip] = React.useState(null);
      const [query, setQuery] = React.useState('');
      const [detail, setDetail] = React.useState(null);
      const [detailLoading, setDetailLoading] = React.useState(false);
      const actions = useMemoryActions({
        onSuccess: (m) => { setTick((t) => t + 1); loadFullRef.current(false, m.id); },
      });
      const detailErr = actions.actionError;
      const setDetailErr = actions.setActionError;
      const busyAction = actions.busyAction;
      const canvasRef = React.useRef(null);
      const engineRef = React.useRef(null);
      const decodedRef = React.useRef(null);
      const fullRef = React.useRef(null);
      const selectedRef = React.useRef('');
      selectedRef.current = selectedId;
      const includeSupRef = React.useRef(false);
      includeSupRef.current = includeSup;
      const loadSeqRef = React.useRef(0);

      const onHoverNode = React.useCallback((node, x, y) => {
        if (!node) { setTip((prev) => (prev ? null : prev)); return; }
        const dec = decodedRef.current;
        const rn = dec && dec.regions[node.region] ? dec.regions[node.region].n : node.regionKey;
        const cw = (canvasRef.current && canvasRef.current.clientWidth) || 0;
        const half = Math.min(118, Math.max(40, cw / 2 - 6));
        const cx = cw > 0 ? Math.max(half, Math.min(cw - half, x)) : x;
        setTip((prev) => {
          if (prev && prev.id === node.id && Math.abs(prev.x - cx) < 3 && Math.abs(prev.y - y) < 3) return prev;
          return { id: node.id, title: node.title, regionName: rn, x: cx, y };
        });
      }, []);
      const onSelectNode = React.useCallback((node) => {
        setSelectedId(node && node.id ? node.id : '');
      }, []);

      function loadFull(playAfter, preserveId) {
        const seq = ++loadSeqRef.current;
        const sess = shared.sessionId || '';
        const qs = new URLSearchParams();
        if (sess) qs.set('sessionId', sess);
        if (includeSupRef.current) qs.set('includeSuperseded', '1');
        return api('/graph?' + qs.toString()).then((r) => {
          if (seq !== loadSeqRef.current) return;
          if (!r.ok || !r.data || r.data.ok !== true) return;
          const dec = decodeGraphPayload(r.data);
          decodedRef.current = dec;
          setTick((t) => t + 1);
          const eng = engineRef.current;
          if (eng) {
            eng.setGraph(dec);
            eng.setActivation(r.data.activation || null);
            if (preserveId && dec.byId[preserveId] !== undefined) eng.selectId(preserveId);
            if (playAfter) eng.play();
          }
        }).catch(() => { /* ignore */ });
      }
      const loadFullRef = React.useRef(loadFull);
      React.useEffect(() => { loadFullRef.current = loadFull; });

      // Esc 只关大窗（capture 监听阻止冒泡；MemoryFloat 的 capture 监听会先看到 fullscreenOpen 并让行）；
      // 行内确认条展开时 Esc 只取消确认，不关大窗。
      React.useEffect(() => {
        const onKey = (e) => {
          if (e.key !== 'Escape') return;
          if (e.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          e.stopPropagation();
          if (actions.confirmSup) { actions.cancelSupConfirm(); return; }
          onClose();
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [onClose, actions.confirmSup, actions.cancelSupConfirm]);

      React.useEffect(() => {
        const prev = document.activeElement;
        const el = fullRef.current;
        if (el && typeof el.focus === 'function') { try { el.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
        return () => { try { if (prev && typeof prev.focus === 'function') prev.focus({ preventScroll: true }); } catch (e) { /* ignore */ } };
      }, []);

      React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return undefined;
        const eng = createNeuralEngine(canvas, { mode: 'full', theme, onHover: onHoverNode, onSelect: onSelectNode });
        engineRef.current = eng;
        if (neuralCache && neuralCache.decoded && (!shared.sessionId || neuralCache.sessionId === shared.sessionId)) {
          decodedRef.current = neuralCache.decoded;
          eng.setGraph(neuralCache.decoded);
          eng.setActivation(neuralCache.activation);
        }
        eng.start();
        loadFullRef.current(true, '');
        return () => { eng.destroy(); if (engineRef.current === eng) engineRef.current = null; };
      }, [onHoverNode, onSelectNode]);

      React.useEffect(() => {
        const eng = engineRef.current;
        if (eng) eng.setTheme(theme);
      }, [theme]);

      const firstSupRef = React.useRef(true);
      React.useEffect(() => {
        const onVis = () => {
          const eng = engineRef.current;
          if (!eng) return;
          if (typeof document !== 'undefined' && document.hidden) eng.stop();
          else eng.start();
        };
        document.addEventListener('visibilitychange', onVis);
        return () => document.removeEventListener('visibilitychange', onVis);
      }, []);

      React.useEffect(() => {
        if (firstSupRef.current) { firstSupRef.current = false; return; } // 挂载时的首次拉图由引擎 effect 负责（带播放）
        loadFullRef.current(false, selectedRef.current);
      }, [includeSup]);

      React.useEffect(() => {
        if (!selectedId) { setDetail(null); actions.resetActions(); return undefined; }
        let alive = true;
        setDetailLoading(true); actions.resetActions();
        api('/memories/' + encodeURIComponent(selectedId)).then((r) => {
          if (!alive) return;
          if (r.ok && r.data) setDetail(r.data);
          else { setDetail(null); setDetailErr((r.data && r.data.error) || '读取失败'); }
        }).catch((e2) => { if (alive) setDetailErr('请求失败：' + String(e2 && e2.message ? e2.message : e2)); })
          .finally(() => { if (alive) setDetailLoading(false); });
        return () => { alive = false; };
      }, [selectedId, tick]);

      const dec = decodedRef.current;
      const matchCount = (() => {
        const q = query.trim().toLowerCase();
        if (!q || !dec) return 0;
        return dec.nodes.reduce((acc, n) => acc + ((n.title.toLowerCase().includes(q) || n.id.toLowerCase().includes(q)) ? 1 : 0), 0);
      })();
      const doSearch = () => {
        const q = query.trim().toLowerCase();
        if (!q || !dec) return;
        const idx = dec.nodes.findIndex((n) => n.title.toLowerCase().includes(q) || n.id.toLowerCase().includes(q));
        if (idx >= 0) {
          const eng = engineRef.current;
          setSelectedId(dec.nodes[idx].id);
          if (eng) { eng.focusNodeIdx(idx); }
        }
      };
      const clickRegion = (k) => {
        const next = focusRegion === k ? null : k;
        setFocusRegion(next);
        if (engineRef.current) engineRef.current.focusRegion(next);
      };
      const detailCard = (() => {
        if (!selectedId) return null;
        const m = detail && detail.memory ? detail.memory : null;
        const children = [
          h('div', { key: 'x', style: { display: 'flex', alignItems: 'flex-start', gap: 8 } }, [
            h('div', { key: 'ttl', className: 'chimera-neural-card-title', style: { flex: 1 } }, dec && dec.byId[selectedId] !== undefined ? dec.nodes[dec.byId[selectedId]].title : (m ? m.title : '记忆详情')),
            h('button', { key: 'cx', type: 'button', className: 'chimera-neural-btn', 'aria-label': '关闭详情', onClick: () => { actions.resetActions(); setSelectedId(''); if (engineRef.current) engineRef.current.selectId(null); } }, '×'),
          ]),
        ];
        if (detailLoading && !m) children.push(h('div', { key: 'ld', style: { padding: '14px 2px', color: isInk ? '#64748B' : '#A8A29E', fontSize: 12 } }, '正在读取…'));
        if (detailErr) children.push(h('div', { key: 'err', role: 'alert', style: { marginTop: 8, fontSize: 11, color: isInk ? '#b91c1c' : '#f87171' } }, detailErr));
        if (m) {
          children.push(h('div', { key: 'sum', className: 'chimera-neural-card-sum' }, m.summary || ''));
          children.push(h('div', { key: 'tags', style: { display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 8 } }, [
            h('span', { key: 'mut', className: 'chimera-neural-tag' }, MUT_LABEL[m.mutability] || m.mutability || 'fact'),
            m.pinned ? h('span', { key: 'pin', className: 'chimera-neural-tag' }, '已钉选') : null,
            h('span', { key: 'st', className: 'chimera-neural-tag' }, stateLabel(m.state)),
            h('span', { key: 'ev', className: 'chimera-neural-tag' }, '证据 ' + (m.evidenceCount || 0)),
            dec && dec.byId[selectedId] !== undefined ? h('span', { key: 'rg', className: 'chimera-neural-tag' }, dec.regions[dec.nodes[dec.byId[selectedId]].region].n) : null,
          ]));
          if (detail.body && detail.body.text) {
            children.push(h('div', { key: 'body', className: 'chimera-neural-body' }, formatBody(detail.body.text)));
          }
          children.push(h('div', { key: 'acts', style: { display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' } }, [
            typeof s.openFile === 'function' && detail.body && detail.body.path
              ? h('button', { key: 'open', type: 'button', className: 'chimera-neural-btn', style: { width: 'auto', padding: '0 10px', fontSize: 11 }, onClick: () => { try { s.openFile(detail.body.path); } catch (e) { /* ignore */ } } }, '打开原文 .md')
              : null,
            h('button', { key: 'pin', type: 'button', className: 'chimera-neural-btn', style: { width: 'auto', padding: '0 10px', fontSize: 11 }, disabled: !!busyAction, onClick: () => actions.doPin(m) }, busyAction === 'pin' ? '处理中…' : (m.pinned ? '取消钉选' : '钉选')),
            m.state === 'active'
              ? h('button', { key: 'sup', type: 'button', className: 'chimera-neural-btn', style: { width: 'auto', padding: '0 10px', fontSize: 11 }, disabled: !!busyAction, onClick: () => actions.openSupConfirm() }, busyAction === 'sup' ? '处理中…' : '标为过时')
              : null,
          ]));
          children.push(h(SupersedeConfirmBar, { key: 'supbar', actions, memory: m, variant: 'neural' }));
        }
        return h('aside', { key: 'card', className: 'chimera-neural-card', 'aria-label': '记忆详情' }, children);
      })();

      return h(React.Fragment, null, [
        h('style', { key: 'ncss' }, NEURAL_CSS_TEXT),
        h('div', {
          key: 'mask', className: 'chimera-neural-full-mask',
          onMouseDown: (e) => { if (e.target === e.currentTarget) onClose(); },
        }, h('div', { key: 'full', ref: fullRef, tabIndex: -1, className: 'chimera-neural-full theme-' + theme, 'data-neural-theme': theme, role: 'dialog', 'aria-modal': 'true', 'aria-label': '记忆星图全屏' }, [
          h('canvas', { key: 'cv', ref: canvasRef, className: 'chimera-neural-full-canvas', 'aria-label': '记忆星图（拖拽旋转，滚轮缩放，点击节点查看详情）' }),
          dec ? h('div', { key: 'legend', className: 'chimera-neural-legend', role: 'group', 'aria-label': '脑区图例' },
            dec.regions.map((r) => h('button', {
              key: r.k, type: 'button', className: 'chimera-neural-cap', 'aria-pressed': focusRegion === r.k ? 'true' : 'false',
              title: r.k + ' · ' + r.count + ' 个节点', onClick: () => clickRegion(r.k),
            }, [
              h('span', { key: 'd', className: 'chimera-neural-dot', style: { background: neuralRegionColor(r, theme, r.count, 0) } }),
              r.n,
              h('span', { key: 'c', style: { opacity: 0.7 } }, String(r.count)),
            ]))) : null,
          h('div', { key: 'tools', className: 'chimera-neural-full-tools' }, [
            h('label', { key: 'sup', className: 'chimera-neural-check' }, [
              h('input', { key: 'cb', type: 'checkbox', checked: includeSup, onChange: (e) => setIncludeSup(e.target.checked) }),
              '显示已过时节点',
            ]),
            h('input', {
              key: 'q', className: 'chimera-neural-search', type: 'search', placeholder: '搜索标题定位节点…', value: query,
              'aria-label': '搜索节点', onChange: (e) => setQuery(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') doSearch(); },
            }),
            query.trim() ? h('span', { key: 'mc', style: { fontSize: 11, color: isInk ? '#64748B' : '#B6AD9C' } }, '匹配 ' + matchCount) : null,
            h('button', { key: 'loc', type: 'button', className: 'chimera-neural-btn', style: { width: 'auto', padding: '0 9px', fontSize: 11 }, 'aria-label': '定位到第一个匹配节点', onClick: doSearch }, '定位'),
            h('button', { key: 'th', type: 'button', className: 'chimera-neural-btn', 'aria-label': isInk ? '切换到深色 · 暗夜神经丛' : '切换到浅色 · 细丝白芯', title: isInk ? '当前：浅色 · 细丝白芯（点击切换深色 · 暗夜神经丛）' : '当前：深色 · 暗夜神经丛（点击切换浅色 · 细丝白芯）', onClick: toggleNeuralTheme }, '◐'),
            h('button', { key: 'rp', type: 'button', className: 'chimera-neural-btn', 'aria-label': '重放本轮激活', title: '重放本轮激活', onClick: () => { if (engineRef.current) engineRef.current.play(); } }, '↺'),
            h('button', { key: 'rst', type: 'button', className: 'chimera-neural-btn', style: { width: 'auto', padding: '0 9px', fontSize: 11 }, 'aria-label': '视角复位', onClick: () => { setFocusRegion(null); setSelectedId(''); if (engineRef.current) engineRef.current.resetView(); } }, '复位'),
            h('button', { key: 'x', type: 'button', className: 'chimera-neural-btn', 'aria-label': '关闭全屏星图', title: '关闭', onClick: onClose }, '×'),
          ]),
          tip ? h('div', { key: 'tip', className: 'chimera-neural-tip', style: { left: tip.x + 'px', top: tip.y + 'px', transform: tip.y < 46 ? 'translate(-50%, 14px)' : undefined } }, [
            h('div', { key: 'a' }, tip.title),
            h('div', { key: 'b', className: 'chimera-neural-tip-sub' }, tip.regionName),
          ]) : null,
          dec ? h('div', { key: 'stats', className: 'chimera-neural-stats' },
            dec.nodes.length + ' 节点 · ' + dec.edges.length + ' 边 · ' + dec.regions.length + ' 脑区') : null,
          !dec ? h('div', { key: 'full-ld', className: 'chimera-neural-empty', style: { pointerEvents: 'none', padding: '0 24px', textAlign: 'center' } }, '星图加载中…')
            : (dec.nodes.length === 0 ? h('div', { key: 'full-empty', className: 'chimera-neural-empty', style: { pointerEvents: 'none', padding: '0 24px', textAlign: 'center', fontSize: 12 } }, '当前记忆库为空 · 对话会自动积累记忆，或让助手调用 project_register / remember 创建第一个项目与记忆') : null),
          detailCard,
        ])),
      ]);
    }

    // ------------------------------------------------------------ memory bubble: 与原生 Session 面板同级、独立开合
    // 记忆气泡单独打开时：和原生面板一样停在 Chat 右侧（top 12 / right 8 / 同宽），通过宿主约定的
    // --dsh-chat-end-reserve: 348px 让对话内容与输入框向左避让，动画与原生一致（160ms）。
    // 原生面板若也在打开：记忆气泡自动贴到它正下方（8px 间距），两张独立卡片；原生保持原样、不参与滚动，
    // 只有记忆气泡 body 内部滚动；原生内容高度变化时气泡自动跟随。
    function applyEndReserve(on, delayedOff) {
      try {
        for (const el of document.querySelectorAll('[data-conversation-content]:not([data-conversation-variant="embedded"])')) {
          if (on) el.style.setProperty('--dsh-chat-end-reserve', '348px');
          else el.style.removeProperty('--dsh-chat-end-reserve');
        }
        for (const sc of document.querySelectorAll('[data-conversation-scroll]')) {
          if (on) {
            sc.style.transition = 'padding-inline-end 160ms cubic-bezier(0.4, 0, 0.2, 1)';
          } else if (delayedOff) {
            const target = sc;
            setTimeout(() => { if (shared.floatMode !== 'docked') { try { target.style.removeProperty('transition'); } catch (e) { /* ignore */ } } }, 240);
          } else {
            sc.style.removeProperty('transition');
          }
        }
      } catch (e) { /* ignore */ }
    }
    function MemoryFloat() {
      const s = useShared();
      const [rect, setRect] = React.useState(null);
      const sessionId = s.sessionId || '';
      const effSid = sessionId || '__default__';
      const wantAny = !!(s.floatOpen || s.floatOverlaySession);
      const [healthWarn, setHealthWarn] = React.useState('');
      React.useEffect(() => {
        if (!wantAny) return undefined;
        let alive = true;
        api('/health').then((r) => {
          if (!alive || !r.ok || !r.data) return;
          const j = (r.data && r.data.judge) || {};
          if (j.lastError || (!j.keyConfigured && j.baseUrl && !isLoopbackBase(j.baseUrl))) {
            setHealthWarn('判官未配置或调用失败，请在「⚙ 模型设置」或 cordis.patch.yml 中检查');
          } else {
            setHealthWarn('');
          }
        }).catch(() => { /* 静默：健康检查失败不阻塞面板 */ });
        return () => { alive = false; };
      }, [wantAny, s.modelSettingsRev]);

      const computeRect = () => {
        // 硬门禁：非活跃会话页（「新会话」着陆页、「插件」/「插件市场」/「自动化任务」等）
        // 不存在可见的 #chimera-memory-entry 或主会话 [data-chat-aside]，绝不悬浮遮挡标题栏。
        const host = getActiveChatHost();
        if (!host) return null;
        const asideRect = host.asideRect;
        const fits = canDockPanel(asideRect);
        let mode = 'hidden';
        if (fits) {
          if (shared.floatOverlaySession) shared.clearOverlay();
          if (shared.floatOpen) mode = 'docked';
        } else {
          if (shared.floatOverlaySession && shared.floatOverlaySession === effSid) mode = 'overlay';
        }
        if (mode === 'hidden') return null;

        let composerH = 152;
        try {
          const sc = document.querySelector('[data-conversation-scroll]') || document.querySelector('[data-conversation-content]');
          if (sc) {
            const v = parseFloat(getComputedStyle(sc).getPropertyValue('--dsh-composer-height'));
            if (Number.isFinite(v) && v > 0 && v < window.innerHeight * 0.85) composerH = v;
          }
        } catch (e) { /* ignore */ }
        // 读取真实输入卡片 [data-composer-card]；仅水平重叠时避让输入卡片顶部，宽屏分列延展到窗口底缘。
        let composerBox = null;
        try {
          const card = document.querySelector('[data-composer-card]');
          if (card) {
            const r = card.getBoundingClientRect();
            if (r.width > 20 && r.height > 20) composerBox = { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
          }
          if (!composerBox) {
            const seat = document.querySelector('[data-composer-seat]');
            if (seat) {
              const r = seat.getBoundingClientRect();
              if (r.width > 20 && r.height > 20) composerBox = { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
            }
          }
        } catch (e) { /* ignore */ }
        if (!composerBox) composerBox = { left: 0, right: Math.min(window.innerWidth, 920), top: window.innerHeight - composerH, bottom: window.innerHeight };

        // 统一锚定到主会话栏右缘（asideRect.right）：右侧栏打开时自然贴在右侧栏左缘内侧 8px，绝不压到右侧栏上。
        const chatRightInset = Math.max(8, Math.round(window.innerWidth - asideRect.right + 8));
        const baseTop = Math.max(40, Math.round((asideRect.top > 0 ? asideRect.top : host.entryRect.bottom) + 12));

        let geo = null;
        if (mode === 'docked') {
          const toggle = nativeToggleFor(sessionId);
          const nativeOpen = !!toggle && toggle.getAttribute('aria-expanded') === 'true';
          const nativeEl = (sessionId && document.getElementById('dsh-session-panel-' + sessionId)) || document.querySelector('[data-session-panel]');
          if (nativeOpen && nativeEl && nativeEl.getAttribute('data-session-panel') !== 'overlay') {
            const nr = nativeEl.getBoundingClientRect();
            if (nr.width >= 20 && nr.height >= 20) {
              geo = { top: Math.round(nr.bottom + 8), right: Math.max(8, Math.round(window.innerWidth - nr.right)), width: Math.round(nr.width), overlay: false };
            }
          }
          if (!geo) {
            const width = asideRect.width >= 1100 ? 300 : 280;
            geo = { top: baseTop, right: chatRightInset, width, overlay: false };
          }
        } else {
          // overlay 临时浮层（右侧栏打开或窄屏）：对齐原生 SessionPanel overlay，贴主会话栏右缘弹出、不设 end-reserve。
          const width = Math.min(300, Math.max(260, Math.round(asideRect.width - 24)));
          geo = { top: baseTop, right: chatRightInset, width, overlay: true };
        }

        const panelLeft = window.innerWidth - geo.right - geo.width;
        const hOverlap = panelLeft < composerBox.right + 8;
        const bottomLimit = hOverlap
          ? Math.min(window.innerHeight - 12, Math.round(composerBox.top - 12))
          : window.innerHeight - 12;
        const avail = bottomLimit - geo.top;
        if (avail < 140) {
          // 极端矮窗/窄屏：绝不静默蒸发，降级为底部 38px 紧凑提示胶囊（仍可全屏星图 / 关闭）。
          return { top: Math.max(40, bottomLimit - 38), right: geo.right, width: geo.width, height: 38, overlay: true, cramped: true, mode };
        }
        return { top: geo.top, right: geo.right, width: geo.width, height: avail, overlay: geo.overlay, mode };
      };

      React.useLayoutEffect(() => {
        if (!wantAny) { setRect(null); return; }
        let cancelled = false;
        const same = (a, b) => {
          if (a === b) return true;
          if (!a || !b) return false;
          return a.top === b.top && a.right === b.right && a.width === b.width && a.height === b.height && a.overlay === b.overlay && !!a.cramped === !!b.cramped && a.mode === b.mode;
        };
        const measure = () => {
          if (cancelled) return;
          if (shared.floatPeek) shared.setFloatPeek(false);
          const next = computeRect();
          setRect((prev) => (same(prev, next) ? prev : next));
        };
        measure();
        const t = setInterval(measure, 200);
        window.addEventListener('resize', measure);
        let ro = null; let roEl = null; let mo = null; let moF = null; let moRb = null; let rbEl = null; let co = null; let coEl = null; let po = null; let poEl = null;
        const attach = () => {
          try {
            const native = (sessionId && document.getElementById('dsh-session-panel-' + sessionId)) || document.querySelector('[data-session-panel]');
            if (native && native !== roEl && typeof ResizeObserver !== 'undefined') {
              if (ro) ro.disconnect();
              ro = new ResizeObserver(measure); ro.observe(native); roEl = native;
            }
          } catch (e) { /* ignore */ }
          try {
            const probe = document.querySelector('[data-conversation-content]:not([data-conversation-variant="embedded"]) [data-session-panel-probe]')
              || document.querySelector('[data-session-panel-probe]');
            if (probe && probe !== poEl && typeof ResizeObserver !== 'undefined') {
              if (po) po.disconnect();
              po = new ResizeObserver(measure); po.observe(probe); poEl = probe;
            }
          } catch (e) { /* ignore */ }
          try {
            const comp = document.querySelector('[data-composer-card]') || document.querySelector('[data-composer-seat]');
            if (comp && comp !== coEl && typeof ResizeObserver !== 'undefined') {
              if (co) co.disconnect();
              co = new ResizeObserver(measure); co.observe(comp); coEl = comp;
            }
          } catch (e) { /* ignore */ }
          try {
            const rb = document.querySelector('[data-sidebar-right-panel]');
            if (rb && rb !== rbEl && typeof MutationObserver !== 'undefined') {
              if (moRb) moRb.disconnect();
              moRb = new MutationObserver(measure); moRb.observe(rb, { attributes: true, attributeFilter: ['data-sidebar-right-open', 'style', 'class'] }); rbEl = rb;
            }
          } catch (e) { /* ignore */ }
        };
        attach();
        try {
          const aside = findMainChatAside();
          if (aside && typeof MutationObserver !== 'undefined') {
            mo = new MutationObserver(() => { attach(); measure(); });
            mo.observe(aside, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded', 'data-session-panel', 'data-session-panel-motion', 'style', 'class'] });
          }
        } catch (e) { /* ignore */ }
        try {
          const frame = appFrameEl();
          if (frame && typeof MutationObserver !== 'undefined') {
            moF = new MutationObserver(() => { attach(); measure(); });
            moF.observe(frame, { childList: true, attributes: true, attributeFilter: ['data-rightbar-collapsed', 'data-rightbar-fullscreen', 'data-sidebar-collapsed', 'data-sidebar-drawer'] });
          }
        } catch (e) { /* ignore */ }
        return () => {
          cancelled = true; clearInterval(t); window.removeEventListener('resize', measure);
          if (ro) ro.disconnect(); if (po) po.disconnect(); if (mo) mo.disconnect(); if (moF) moF.disconnect(); if (moRb) moRb.disconnect(); if (co) co.disconnect();
        };
      }, [wantAny, s.floatOpen, s.floatOverlaySession, sessionId]);

      const mode = rect ? rect.mode : 'hidden';
      const show = wantAny && !!rect;
      const reserveOn = show && mode === 'docked' && !rect.overlay;
      const dismissCurrent = React.useCallback(() => {
        if (mode === 'overlay') shared.clearOverlay();
        else shared.setFloatOpen(false);
      }, [mode]);
      React.useLayoutEffect(() => { shared.setFloatMode(show ? mode : 'hidden'); }, [show, mode]);
      React.useEffect(() => () => shared.setFloatMode('hidden'), []);
      React.useLayoutEffect(() => {
        if (!reserveOn) return;
        applyEndReserve(true, false);
        return () => applyEndReserve(false, true);
      }, [reserveOn, sessionId]);

      // 与原生 SessionPanel.tsx useOverlayDismissal 一致：仅在 overlay 临时浮层态下点击外部自动收起；
      // docked 停靠态点击外部不关闭；全屏星图打开期间点击大窗内部不误关底层浮层。
      React.useEffect(() => {
        if (!show || mode !== 'overlay') return undefined;
        const onPointerDown = (event) => {
          if (shared.fullscreenOpen) return;
          if (shared.modelSettingsOpen) return;
          const target = event && event.target;
          if (!target) return;
          const el = document.getElementById('chimera-memory-float');
          const toggle = document.getElementById('chimera-memory-entry');
          if (el && el.contains(target)) return;
          if (toggle && toggle.contains(target)) return;
          if (typeof target.closest === 'function' && target.closest('.chimera-neural-full-mask, .chimera-neural-full, [role="menu"]')) return;
          shared.clearOverlay();
        };
        document.addEventListener('pointerdown', onPointerDown);
        return () => document.removeEventListener('pointerdown', onPointerDown);
      }, [show, mode]);

      React.useEffect(() => {
        if (!show) return undefined;
        const onKey = (event) => {
          if (event.key !== 'Escape') return;
          if (event.isComposing || event.keyCode === 229) return;
          if (event.defaultPrevented) return;
          // 全屏星图开着时 Esc 先关大窗（其 capture 监听随后运行），绝不误关底层记忆气泡
          if (shared.fullscreenOpen) return;
          // 模型设置弹层自己处理 Esc；不要连带关掉下面的记忆气泡
          if (shared.modelSettingsOpen) return;
          // 详情卡行内确认条展开时，Esc 只取消确认（由详情卡侧 capture 监听处理），不关气泡
          if (shared.supConfirmOpen) return;
          const el = document.getElementById('chimera-memory-float');
          const focusedInside = !!(el && el.contains(document.activeElement));
          // overlay 态下 Esc 全局可收起（与原生 SessionPanel 一致）；docked 态仅焦点在卡片内时收起。
          if (mode === 'overlay' || focusedInside) {
            event.preventDefault();
            event.stopPropagation();
            dismissCurrent();
            if (focusedInside) setTimeout(() => { try { const b = document.getElementById('chimera-memory-entry'); if (b) b.focus(); } catch (e) { /* ignore */ } }, 0);
          }
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [show, mode, dismissCurrent]);
      if (!show || !rect) return null;
      if (rect.cramped) {
        return h(React.Fragment, null, [
          h('style', { key: 'css' }, CSS_TEXT),
          h('aside', {
            key: 'float', id: 'chimera-memory-float',
            className: 'chimera-float chimera-float-cramped' + (mode === 'overlay' ? ' chimera-float-overlay' : ''),
            'data-chimera-mode': mode,
            role: 'region', 'aria-label': '奇美拉记忆（空间不足）',
            style: { position: 'fixed', top: rect.top + 'px', right: rect.right + 'px', width: rect.width + 'px', height: '38px' },
          }, h(NeuralMini, { key: 'neural', floatHeight: 38, cramped: true })),
        ]);
      }
      const floatNarrow = rect.height < 420;
      return h(React.Fragment, null, [
        h('style', { key: 'css' }, CSS_TEXT),
        h('aside', {
          key: 'float', id: 'chimera-memory-float',
          className: 'chimera-float' + (floatNarrow ? ' chimera-float-narrow' : '') + (mode === 'overlay' ? ' chimera-float-overlay' : ''),
          'data-chimera-mode': mode,
          role: 'region', 'aria-label': '奇美拉记忆',
          style: { position: 'fixed', top: rect.top + 'px', right: rect.right + 'px', width: rect.width + 'px', height: rect.height + 'px' },
        }, [
          h('div', { key: 'head', className: 'chimera-float-head' }, [
            h('span', { key: 't', style: { fontWeight: 600, fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-primary)' } }, '奇美拉记忆'),
            s.pendingCount > 0 ? h('span', { key: 'c', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, '待审 ' + s.pendingCount) : null,
            h('span', { key: 'sp', style: { flex: 1 } }),
            h('button', {
              key: 'ms', type: 'button', className: 'chimera-float-settings',
              'aria-label': '打开模型设置', title: '模型设置：切换判官与向量模型', 'aria-haspopup': 'dialog',
              onClick: () => shared.openModelSettings(),
            }, '⚙ 模型设置'),
            h('button', { key: 'x', type: 'button', className: 'chimera-float-close', 'aria-label': '收起奇美拉记忆', title: '收起', onClick: dismissCurrent }, '×'),
          ]),
          healthWarn ? h('div', { key: 'hwarn', role: 'status', style: { margin: '0 10px 6px', padding: '4px 8px', borderRadius: 'var(--dsw-radius-sm)', border: '0.5px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-state-warn-primary, #b45309)', fontSize: 11, lineHeight: '16px' } }, healthWarn) : null,
          h(NeuralMini, { key: 'neural', floatHeight: rect.height }),
          h('div', { key: 'tabs', role: 'tablist', style: { display: 'flex', gap: 4, padding: '0 10px', borderBottom: '0.5px solid var(--dsw-alias-border-l1)', flex: 'none' } }, [
            h('button', { key: 'p', type: 'button', role: 'tab', className: 'chimera-tab', 'aria-selected': s.tab === 'pending' ? 'true' : 'false', onClick: () => shared.setTab('pending') }, ['待审提案', s.pendingCount > 0 ? h('span', { key: 'n', style: { marginLeft: 5, color: 'var(--dsw-alias-state-error-primary, #dc2626)', fontWeight: 600 } }, String(s.pendingCount)) : null]),
            h('button', { key: 'm', type: 'button', role: 'tab', className: 'chimera-tab', 'aria-selected': s.tab === 'project' ? 'true' : 'false', onClick: () => shared.setTab('project') }, '项目记忆'),
          ]),
          h('div', { key: 'body', style: { flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', padding: '8px 12px 12px' } }, s.tab === 'pending' ? h(PendingTab) : h(ProjectTab)),
        ]),
      ]);
    }

    // ------------------------------------------------------------ sidebar session-row per-session pending badge
    // 宿主官方槽位 sidebar.session.row.trailing（非交互，时间后面/置顶图标前；悬停时宿主自动隐藏）。
    // 只统计归属到该 sessionId 的待审提案；0 条不渲染，审批/拒绝后随 shared 全局刷新即时扣减。
    function SessionPendingBadge(props) {
      const s = useShared();
      const sessionId = props.sessionId || '';
      React.useEffect(() => { shared.startPolling(); }, []);
      const items = Array.isArray(s.pendingItems) ? s.pendingItems : [];
      let count = 0;
      for (const it of items) {
        if (!it) continue;
        const sid = it.sessionId || (it.payload && it.payload.sessionId) || '';
        if (sid && sid === sessionId) count += 1;
      }
      if (count <= 0) return null;
      return h(React.Fragment, null, [
        h('style', { key: 'css' }, CSS_TEXT),
        h('span', { key: 'badge', className: 'chimera-row-badge', role: 'status', 'aria-label': '该会话有 ' + count + ' 条待审记忆提案', 'data-pending': String(count) }, '待审 ' + count),
      ]);
    }

    // ------------------------------------------------------------ Tab 1: pending proposals
    function PendingTab() {
      const s = useShared();
      const [busy, setBusy] = React.useState('');
      const [errors, setErrors] = React.useState({});
      React.useEffect(() => { shared.refreshPending(); }, []);
      const act = async (id, action) => {
        setBusy(id + ':' + action);
        setErrors((e) => { const n = Object.assign({}, e); delete n[id]; return n; });
        try {
          const r = await api('/proposals/' + encodeURIComponent(id) + '/' + action, { method: 'POST' });
          if (!r.ok) {
            setErrors((e) => Object.assign({}, e, { [id]: (r.data && r.data.error) || '操作失败' }));
            return;
          }
          shared.pendingItems = shared.pendingItems.filter((x) => x.id !== id);
          shared.pendingCount = Math.max(0, shared.pendingCount - 1);
          shared.emit();
          await shared.refreshPending();
        } catch (e) {
          setErrors((e2) => Object.assign({}, e2, { [id]: '请求失败：' + String(e && e.message ? e.message : e) }));
        } finally { setBusy(''); }
      };
      const items = Array.isArray(s.pendingItems) ? s.pendingItems : [];
      if (items.length === 0) {
        return h('div', { style: { padding: '32px 12px', textAlign: 'center', color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 } }, [
          h('div', { key: 'a', style: { fontSize: 14, color: 'var(--dsw-alias-label-secondary)', marginBottom: 6 } }, '当前没有待审提案'),
          h('div', { key: 'b' }, '后台提取遇到需要人工确认的写入时会出现在这里；不会进入主会话。'),
        ]);
      }
      const cardStyle = { padding: '10px 12px', marginBottom: 8, cursor: 'default' };
      const btnRow = { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 };
      const metaStyle = { marginLeft: 'auto', fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap' };
      return h('div', null, items.map((r) => {
        const p = r.payload || {};
        const next = p.next || p.proposed || {};
        const title = r.title || next.title || p.title || '(无标题)';
        const summary = r.summary || next.summary || p.summary || '';
        const scope = r.scope || next.scope || (r.op === 'PROMOTE_GLOBAL' ? 'global' : 'project');
        const mut = r.mutability || next.mutability || p.mutability || '';
        const err = errors[r.id];
        return h('div', { key: r.id, className: 'chimera-card', style: cardStyle }, [
          h('div', { key: 'top', style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 6 } }, [
            h('span', { key: 'op', style: { fontSize: 11, fontWeight: 600, padding: '1px 7px', borderRadius: 999, background: 'var(--dsw-alias-interactive-bg-hover)', color: 'var(--dsw-alias-label-primary)' } }, OP_LABEL[r.op] || r.op),
            h('span', { key: 'meta', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, (SCOPE_LABEL[scope] || scope) + (mut ? ' · ' + (MUT_LABEL[mut] || mut) : '')),
            h('span', { key: 'time', style: metaStyle }, fmtTime(r.created_at)),
          ]),
          h('div', { key: 'title', style: { fontWeight: 600, fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-primary)' } }, title),
          summary ? h('div', { key: 'sum', style: { marginTop: 2, fontSize: 12, lineHeight: '19px', color: 'var(--dsw-alias-label-secondary)' } }, summary) : null,
          r.reason ? h('div', { key: 'reason', style: { marginTop: 5, fontSize: 11, lineHeight: '17px', color: 'var(--dsw-alias-label-tertiary)' } }, '拦截原因：' + r.reason) : null,
          h('details', { key: 'raw', style: { marginTop: 7, fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, [
            h('summary', { key: 's', style: { cursor: 'pointer' } }, '查看原始 Payload'),
            h('pre', { key: 'p', style: { margin: '6px 0 0', padding: 8, borderRadius: 'var(--dsw-radius-sm)', background: 'var(--dsw-alias-interactive-bg-hover)', color: 'var(--dsw-alias-label-secondary)', fontSize: 11, lineHeight: '16px', overflow: 'auto', maxHeight: 180, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, JSON.stringify(p, null, 2)),
          ]),
          err ? h('div', { key: 'err', role: 'alert', style: { marginTop: 6, fontSize: 11, color: 'var(--dsw-alias-state-error-primary, #dc2626)' } }, err) : null,
          h('div', { key: 'actions', style: btnRow }, [
            h('button', { key: 'no', type: 'button', className: 'chimera-btn', disabled: !!busy, onClick: () => act(r.id, 'reject') }, busy === r.id + ':reject' ? '处理中…' : '拒绝'),
            h('button', { key: 'ok', type: 'button', className: 'chimera-btn chimera-btn-primary', disabled: !!busy, onClick: () => act(r.id, 'approve') }, busy === r.id + ':approve' ? '处理中…' : '通过'),
          ]),
        ]);
      }));
    }

    // ------------------------------------------------------------ Tab 2: project memories
    function ProjectTab() {
      const s = useShared();
      const sessionId = s.sessionId || '';
      const [filter, setFilter] = React.useState('active');
      const [q, setQ] = React.useState('');
      const [qDeb, setQDeb] = React.useState('');
      const [items, setItems] = React.useState([]);
      const [project, setProject] = React.useState(null);
      const [counts, setCounts] = React.useState({ active: 0, pinned: 0, superseded: 0 });
      const [loading, setLoading] = React.useState(false);
      const [error, setError] = React.useState('');
      const [selectedId, setSelectedId] = React.useState('');
      const [detail, setDetail] = React.useState(null);
      const [detailLoading, setDetailLoading] = React.useState(false);
      const [reloadKey, setReloadKey] = React.useState(0);
      const actions = useMemoryActions({
        onSuccess: () => setReloadKey((k) => k + 1),
      });
      const actionError = actions.actionError;
      const setActionError = actions.setActionError;
      const busyAction = actions.busyAction;

      // 行内确认条展开时 Esc 只取消确认（MemoryFloat 的 Esc 监听会先因 supConfirmOpen 让行）
      React.useEffect(() => {
        if (!actions.confirmSup) return undefined;
        const onKey = (e) => {
          if (e.key !== 'Escape') return;
          if (e.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          e.stopPropagation();
          actions.cancelSupConfirm();
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [actions.confirmSup, actions.cancelSupConfirm]);

      React.useEffect(() => { const t = setTimeout(() => setQDeb(q), 150); return () => clearTimeout(t); }, [q]);
      React.useEffect(() => { actions.resetActions(); setSelectedId(''); setDetail(null); }, [sessionId]);
      // UI Spec v2: 星图点击节点 -> 切到项目记忆详情（focusSeq 变化时生效，含本组件刚挂载时）
      React.useEffect(() => {
        if (s.focusSeq > 0 && s.focusMemoryId) { actions.resetActions(); setSelectedId(s.focusMemoryId); }
      }, [s.focusSeq]);
      React.useEffect(() => {
        if (!sessionId) { setItems([]); setProject(null); setCounts({ active: 0, pinned: 0, superseded: 0 }); return; }
        let alive = true;
        setLoading(true); setError('');
        const qs = new URLSearchParams();
        qs.set('sessionId', sessionId);
        qs.set('state', filter === 'superseded' ? 'superseded' : 'active');
        if (filter === 'pinned') qs.set('pinned', '1');
        if (qDeb.trim() !== '') qs.set('q', qDeb.trim());
        api('/memories?' + qs.toString()).then((r) => {
          if (!alive) return;
          if (r.ok && r.data) {
            setItems(Array.isArray(r.data.items) ? r.data.items : []);
            setProject(r.data.project || null);
            setCounts(r.data.counts || { active: 0, pinned: 0, superseded: 0 });
          } else { setItems([]); setError((r.data && r.data.error) || '读取失败'); }
        }).catch((e) => { if (alive) setError('请求失败：' + String(e && e.message ? e.message : e)); })
          .finally(() => { if (alive) setLoading(false); });
        return () => { alive = false; };
      }, [sessionId, filter, qDeb, reloadKey]);

      React.useEffect(() => {
        if (!selectedId) { setDetail(null); actions.resetActions(); return; }
        let alive = true;
        setDetailLoading(true); actions.resetActions();
        api('/memories/' + encodeURIComponent(selectedId)).then((r) => {
          if (!alive) return;
          if (r.ok && r.data) setDetail(r.data); else { setDetail(null); setActionError((r.data && r.data.error) || '读取失败'); }
        }).catch((e) => { if (alive) setActionError('请求失败：' + String(e && e.message ? e.message : e)); })
          .finally(() => { if (alive) setDetailLoading(false); });
        return () => { alive = false; };
      }, [selectedId, reloadKey]);

      const reload = () => setReloadKey((k) => k + 1);
      const switchFilter = (f) => {
        actions.resetActions();
        setSelectedId('');
        setDetail(null);
        setFilter(f);
      };

      if (!sessionId) return h('div', { style: { padding: '32px 12px', textAlign: 'center', color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 } }, '当前会话还没有绑定项目');
      const tag = { display: 'inline-flex', alignItems: 'center', height: 18, padding: '0 6px', borderRadius: 999, background: 'var(--dsw-alias-interactive-bg-hover)', color: 'var(--dsw-alias-label-secondary)', fontSize: 10, lineHeight: '18px', whiteSpace: 'nowrap' };
      const errBox = actionError ? h('div', { role: 'alert', style: { marginTop: 6, fontSize: 11, color: 'var(--dsw-alias-state-error-primary, #dc2626)' } }, actionError) : null;

      // ---- detail view
      if (selectedId) {
        const m = detail && detail.memory ? detail.memory : null;
        const d = detail;
        return h('div', null, [
          h('button', { key: 'back', type: 'button', className: 'chimera-btn', style: { marginBottom: 8 }, onClick: () => { actions.resetActions(); setSelectedId(''); } }, '← 返回列表'),
          detailLoading && !m ? h('div', { key: 'ld', style: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12, padding: 12 } }, '正在读取…') : null,
          !m && errBox ? h('div', { key: 'e0' }, errBox) : null,
          m ? h('div', { key: 'd', className: 'chimera-card', style: { padding: '11px 12px' } }, [
            h('div', { key: 'title', style: { fontWeight: 600, fontSize: 14, lineHeight: '21px', color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-word' } }, m.title),
            h('div', { key: 'sum', style: { marginTop: 3, fontSize: 12, lineHeight: '19px', color: 'var(--dsw-alias-label-secondary)' } }, m.summary),
            h('div', { key: 'tags', style: { display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 7 } }, [
              h('span', { key: 'mut', style: tag }, MUT_LABEL[m.mutability] || m.mutability || 'fact'),
              m.slot_key ? h('span', { key: 'slot', style: Object.assign({}, tag, { fontFamily: 'ui-monospace,Consolas,monospace' }) }, m.slot_key) : null,
              m.pinned ? h('span', { key: 'pin', style: tag }, '已钉选') : null,
              h('span', { key: 'ev', style: tag }, '证据 ' + (m.evidenceCount || 0)),
              h('span', { key: 'st', style: tag }, stateLabel(m.state)),
            ]),
            h('div', { key: 'meta', style: { marginTop: 9, display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 10, rowGap: 4, fontSize: 11, lineHeight: '17px', color: 'var(--dsw-alias-label-secondary)' } }, [
              h('span', { key: 'k1', style: { color: 'var(--dsw-alias-label-tertiary)' } }, 'id'), h('span', { key: 'v1', style: { wordBreak: 'break-all', fontFamily: 'ui-monospace,Consolas,monospace' } }, m.id),
              h('span', { key: 'k2', style: { color: 'var(--dsw-alias-label-tertiary)' } }, 'rev'), h('span', { key: 'v2' }, String((d.revs && d.revs.length) || 1) + ' 条修订'),
              h('span', { key: 'k3', style: { color: 'var(--dsw-alias-label-tertiary)' } }, 'scope'), h('span', { key: 'v3', style: { wordBreak: 'break-all' } }, String(m.scope || '') + (m.scope_key ? ' · ' + m.scope_key : '')),
              h('span', { key: 'k4', style: { color: 'var(--dsw-alias-label-tertiary)' } }, 'observed_at'), h('span', { key: 'v4' }, m.observed_at || '—'),
              h('span', { key: 'k5', style: { color: 'var(--dsw-alias-label-tertiary)' } }, 'applies'), h('span', { key: 'v5' }, m.applies || 'conditional'),
            ]),
            d && d.body && d.body.text ? h('div', { key: 'body', style: { marginTop: 11 } }, [
              h('div', { key: 'h', style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 5 } }, [
                h('span', { key: 'l', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', flex: 1 } }, '正文预览' + (d.body.truncated ? '（已截断）' : '')),
                typeof s.openFile === 'function' && d.body.path ? h('button', { key: 'open', type: 'button', className: 'chimera-btn', style: { height: 24, padding: '0 8px', fontSize: 11 }, onClick: () => { try { s.openFile(d.body.path); } catch (e) { /* ignore */ } } }, '打开原文 .md') : null,
              ]),
              h('div', { key: 't', style: { maxHeight: 260, overflowY: 'auto', padding: '8px 9px', borderRadius: 'var(--dsw-radius-sm)', border: '0.5px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-interactive-bg-hover)', color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: '1.75', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, formatBody(d.body.text)),
            ]) : null,
            d && ((d.revs && d.revs.length) || (d.edges && d.edges.length)) ? h('details', { key: 'hist', style: { marginTop: 10, fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, [
              h('summary', { key: 's', style: { cursor: 'pointer' } }, '演化线（rev ' + ((d.revs && d.revs.length) || 0) + (d.edges && d.edges.length ? ' · 关联边 ' + d.edges.length : '') + '）'),
              h('div', { key: 'c', style: { marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 } }, [
                ...(d.revs || []).slice().reverse().map((r, i) => h('div', { key: 'r' + i, style: { fontSize: 11, lineHeight: '17px', color: 'var(--dsw-alias-label-secondary)' } }, 'r' + r.rev + ' · ' + fmtTime(r.ts) + ' · ' + (r.why || '') + (r.actor ? '（' + r.actor + '）' : ''))),
                ...(d.edges || []).map((e, i) => h('div', { key: 'e' + i, style: { fontSize: 11, lineHeight: '17px', color: 'var(--dsw-alias-label-tertiary)' } }, e.rel + ' · ' + (e.src === m.id ? '→ ' + e.dst : '← ' + e.src) + (e.note ? ' · ' + e.note : ''))),
              ]),
            ]) : null,
            errBox ? h('div', { key: 'e1' }, errBox) : null,
            h('div', { key: 'acts', style: { display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' } }, [
              h('button', { key: 'pin', type: 'button', className: 'chimera-btn', disabled: !!busyAction, onClick: () => actions.doPin(m) }, busyAction === 'pin' ? '处理中…' : (m.pinned ? '取消钉选' : '钉选')),
              m.state === 'active' ? h('button', { key: 'sup', type: 'button', className: 'chimera-btn', disabled: !!busyAction, onClick: () => actions.openSupConfirm() }, busyAction === 'sup' ? '处理中…' : '标为过时') : null,
            ]),
            h(SupersedeConfirmBar, { key: 'supbar', actions, memory: m, variant: 'host' }),
          ]) : null,
        ]);
      }

      // ---- list view
      return h('div', null, [
        h('div', { key: 'proj', style: { display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 8 } }, [
          h('div', { key: 'name', style: { fontWeight: 600, fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, project ? project.name : '项目记忆'),
          h('div', { key: 'cnt', style: { marginLeft: 'auto', flex: 'none', fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, '共 ' + ((counts.active || 0) + (counts.superseded || 0)) + ' 条 · 生效 ' + (counts.active || 0)),
        ]),
        h('input', { key: 'q', className: 'chimera-input', type: 'search', placeholder: '搜索标题 / 摘要 / slot_key / id', value: q, onChange: (e) => setQ(e.target.value), 'aria-label': '搜索项目记忆' }),
        h('div', { key: 'filters', role: 'group', 'aria-label': '记忆状态筛选', style: { display: 'flex', gap: 6, marginTop: 8, marginBottom: 10 } }, [
          h('button', { key: 'a', type: 'button', className: 'chimera-pill', 'aria-pressed': filter === 'active' ? 'true' : 'false', onClick: () => switchFilter('active') }, '生效中 ' + (counts.active || 0)),
          h('button', { key: 'p', type: 'button', className: 'chimera-pill', 'aria-pressed': filter === 'pinned' ? 'true' : 'false', onClick: () => switchFilter('pinned') }, '已钉选 ' + (counts.pinned || 0)),
          h('button', { key: 's', type: 'button', className: 'chimera-pill', 'aria-pressed': filter === 'superseded' ? 'true' : 'false', onClick: () => switchFilter('superseded') }, '已过时 ' + (counts.superseded || 0)),
        ]),
        error ? h('div', { key: 'err', role: 'alert', style: { padding: '12px 4px', fontSize: 12, color: 'var(--dsw-alias-state-error-primary, #dc2626)' } }, error) : null,
        loading && items.length === 0 ? h('div', { key: 'ld', style: { padding: '20px 4px', fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' } }, '正在读取…') : null,
        !loading && !error && items.length === 0 ? h('div', { key: 'empty', style: { padding: '24px 8px', fontSize: 12, lineHeight: '19px', textAlign: 'center', color: 'var(--dsw-alias-label-tertiary)' } },
          q.trim() ? '没有匹配的记忆'
            : filter === 'pinned' ? '当前项目暂无已钉选记忆'
            : filter === 'superseded' ? '当前项目暂无已过时记忆'
            : '当前项目暂无记忆 · 对话会自动提取持久结论，或直接让助手用 remember / project_register 记录第一条') : null,
        ...items.map((m) => h('button', {
          key: m.id, type: 'button', className: 'chimera-card chimera-mem-card', onClick: () => { actions.resetActions(); setSelectedId(m.id); },
        }, [
          h('div', { key: 't', style: { display: 'flex', alignItems: 'baseline', gap: 6 } }, [
            h('span', { key: 'title', style: { flex: 1, minWidth: 0, fontWeight: 600, fontSize: 13, lineHeight: '19px', color: 'var(--dsw-alias-label-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, m.title),
            m.pinned ? h('span', { key: 'pin', style: { flex: 'none', fontSize: 10, color: 'var(--dsw-alias-state-business-primary, var(--dsw-alias-label-secondary))' } }, '已钉选') : null,
          ]),
          h('div', { key: 's', style: { marginTop: 2, fontSize: 11, lineHeight: '17px', color: 'var(--dsw-alias-label-tertiary)', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' } }, m.summary || ''),
          h('div', { key: 'tags', style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 } }, [
            h('span', { key: 'mut', style: tag }, MUT_LABEL[m.mutability] || m.mutability || 'fact'),
            m.slot_key ? h('span', { key: 'slot', style: Object.assign({}, tag, { fontFamily: 'ui-monospace,Consolas,monospace', maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis' }) }, m.slot_key) : null,
            h('span', { key: 'ev', style: tag }, '证据 ' + (m.evidenceCount || 0)),
            m.state !== 'active' ? h('span', { key: 'st', style: tag }, stateLabel(m.state)) : null,
          ]),
        ])),
      ]);
    }

    // ============================================================ 模型设置 UI（判官 / 向量）
    // 设计约束：只经 127.0.0.1:17890 的 /settings/models* 接口读写；表单里永远不包含已存密钥，
    // 密钥留空 = 保持原值，显式点清除才会清空；所有反馈都在组件内，不使用原生弹窗。
    const MS_PRESET_LABELS = {
      'opencode-go': 'OpenCode Go', opencode: 'OpenCode', deepseek: 'DeepSeek', openrouter: 'OpenRouter',
      glm: '智谱 GLM', 'zai-coding-cn': 'Z.ai Coding（国内）', zai: 'Z.ai Coding', qwen: '通义千问（DashScope）',
      'qwen-token-plan-cn': '通义千问 Token Plan', siliconflow: 'SiliconFlow', moonshot: 'Kimi / Moonshot',
      'kimi-coding': 'Kimi Coding', xiaomi: '小米 MiMo', volcengine: '火山方舟', minimax: 'MiniMax',
      openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Google Gemini', groq: 'Groq', together: 'Together AI',
      xai: 'xAI', mistral: 'Mistral', ollama: 'Ollama', vllm: 'vLLM', lmstudio: 'LM Studio', llamacpp: 'llama.cpp',
    };
    const MS_JUDGE_PRESET_ORDER = [
      'opencode-go', 'deepseek', 'openrouter', 'glm', 'zai-coding-cn', 'zai', 'qwen', 'qwen-token-plan-cn',
      'moonshot', 'kimi-coding', 'xiaomi', 'siliconflow', 'volcengine', 'minimax', 'openai', 'anthropic',
      'gemini', 'ollama', 'llamacpp', 'vllm', 'lmstudio', 'groq', 'together', 'xai', 'mistral', 'opencode',
    ];
    const MS_EMBED_PRESET_ORDER = ['glm', 'openai', 'qwen', 'siliconflow', 'ollama', 'llamacpp', 'vllm', 'lmstudio'];
    const MS_EMBED_MODEL_DEFAULT = {
      glm: 'embedding-2', openai: 'text-embedding-3-small', qwen: 'text-embedding-v3',
      siliconflow: 'BAAI/bge-m3', ollama: 'nomic-embed-text', llamacpp: '', vllm: '', lmstudio: '',
    };
    const MS_EMBED_MODEL_HINT = {
      glm: '例如 embedding-2', openai: '例如 text-embedding-3-small', qwen: '例如 text-embedding-v3',
      siliconflow: '例如 BAAI/bge-m3', ollama: '例如 nomic-embed-text', llamacpp: '例如服务已加载的嵌入模型名',
      vllm: '例如服务已加载的嵌入模型名', lmstudio: '例如 text-embedding-nomic-embed-text-v1.5',
    };
    const MS_RERANK_VENDORS = [
      { id: 'siliconflow', label: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', apiKeyEnv: 'SILICONFLOW_API_KEY', backendPreset: 'siliconflow', model: 'BAAI/bge-reranker-v2-m3' },
      { id: 'jina', label: 'Jina', baseUrl: 'https://api.jina.ai/v1', apiKeyEnv: 'JINA_API_KEY', backendPreset: null, model: 'jina-reranker-v2-base-multilingual' },
      { id: 'cohere', label: 'Cohere', baseUrl: 'https://api.cohere.ai/v1', apiKeyEnv: 'COHERE_API_KEY', backendPreset: null, model: '' },
      { id: 'dashscope', label: 'DashScope / 百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKeyEnv: 'DASHSCOPE_API_KEY', backendPreset: 'qwen', model: 'gte-rerank-v2' },
      { id: 'vllm', label: 'vLLM Reranker', baseUrl: 'http://127.0.0.1:8000/v1', apiKeyEnv: '', backendPreset: 'vllm', model: '' },
      { id: 'tei', label: 'Hugging Face TEI', baseUrl: 'http://127.0.0.1:8080', apiKeyEnv: '', backendPreset: null, model: '' },
      { id: 'custom', label: '自定义 Reranker', baseUrl: '', apiKeyEnv: '', backendPreset: null, model: '' },
    ];
    const MS_CSS_TEXT = `
.chimera-ms-overlay{position:fixed;inset:0;z-index:1300;display:flex;align-items:center;justify-content:center;padding:22px;box-sizing:border-box;background:var(--dsw-alias-bg-mask-1,rgba(15,23,42,.34))}
.chimera-ms-dialog{width:min(780px,calc(100vw - 24px));max-height:min(92vh,940px);display:flex;flex-direction:column;overflow:hidden;box-sizing:border-box;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1e293b);border:1px solid var(--dsw-alias-border-l2,rgba(148,163,184,.4));box-shadow:var(--dsw-elevation-panel,0 18px 52px rgba(15,23,42,.24));font:13px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.chimera-ms-embedded{width:100%;max-width:900px;box-sizing:border-box;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1e293b);border:1px solid var(--dsw-alias-border-l1,rgba(148,163,184,.3));font:13px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.chimera-ms-head{display:flex;align-items:flex-start;gap:12px;padding:16px 20px 13px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(148,163,184,.25));flex:none}
.chimera-ms-title{font-size:16px;line-height:23px;font-weight:650;letter-spacing:.01em;color:var(--dsw-alias-label-primary,#1e293b)}
.chimera-ms-sub{margin-top:2px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#64748b)}
.chimera-ms-close{flex:none;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-tertiary,#64748b);font-size:18px;line-height:24px;cursor:pointer}
.chimera-ms-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(148,163,184,.14));color:var(--dsw-alias-label-primary,#1e293b)}
.chimera-ms-close:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#2563eb));outline-offset:1px}
.chimera-ms-body{padding:16px 20px 8px;overflow-y:auto;flex:1;min-height:0}
.chimera-ms-embedded .chimera-ms-body{padding:18px 20px 10px}
.chimera-ms-section{box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1,rgba(148,163,184,.28));border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-layer-1,#fff);padding:15px 15px 13px;margin:0 0 14px}
.chimera-ms-sec-head{display:flex;align-items:flex-start;gap:10px;margin-bottom:11px}
.chimera-ms-sec-num{flex:none;width:24px;height:24px;border-radius:7px;display:inline-flex;align-items:center;justify-content:center;background:var(--dsw-alias-interactive-bg-hover,rgba(148,163,184,.12));color:var(--dsw-alias-state-business-primary,#2563eb);font:700 12px/24px ui-monospace,Consolas,monospace}
.chimera-ms-sec-title{font-size:14px;line-height:20px;font-weight:650;color:var(--dsw-alias-label-primary,#1e293b)}
.chimera-ms-sec-desc{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#64748b);margin-top:1px}
.chimera-ms-src-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:0 0 12px}
.chimera-ms-src-grid.three{grid-template-columns:repeat(3,minmax(0,1fr))}
.chimera-ms-src{display:flex;flex-direction:column;align-items:flex-start;gap:1px;text-align:left;box-sizing:border-box;min-width:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,rgba(148,163,184,.38));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,#1e293b);cursor:pointer;font:inherit}
.chimera-ms-src:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(148,163,184,.1))}
.chimera-ms-src[aria-checked="true"]{border-color:var(--dsw-alias-state-business-primary,#2563eb);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary,#2563eb);background:var(--dsw-alias-interactive-bg-hover,rgba(37,99,235,.07))}
.chimera-ms-src:focus-visible,.chimera-ms-btn:focus-visible,.chimera-ms-model:focus-visible,.chimera-ms-link:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#2563eb));outline-offset:1px}
.chimera-ms-src:disabled{opacity:.55;cursor:default}
.chimera-ms-src strong{font-size:12.5px;font-weight:600;line-height:18px;overflow-wrap:anywhere}
.chimera-ms-src small{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#64748b)}
.chimera-ms-grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.chimera-ms-grid3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.chimera-ms-field{display:flex;flex-direction:column;gap:4px;min-width:0;margin:0 0 10px;font-size:12px;color:var(--dsw-alias-label-secondary,#475569)}
.chimera-ms-grid2>.chimera-ms-field,.chimera-ms-grid3>.chimera-ms-field{margin-bottom:0}
.chimera-ms-label{font-size:11.5px;line-height:17px;font-weight:550;color:var(--dsw-alias-label-secondary,#475569)}
.chimera-ms-input,.chimera-ms-select,.chimera-ms-textarea{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2,rgba(148,163,184,.4));border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-primary,#1e293b);font:12.5px/18px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;outline:none}
.chimera-ms-input,.chimera-ms-select{height:32px;padding:0 9px}
.chimera-ms-select{padding-right:4px}
.chimera-ms-select option{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1e293b)}
.chimera-ms-textarea{min-height:76px;padding:7px 9px;resize:vertical;font-family:ui-monospace,Consolas,monospace;font-size:11.5px;line-height:17px}
.chimera-ms-input::placeholder,.chimera-ms-textarea::placeholder{color:var(--dsw-alias-label-tertiary,#94a3b8)}
.chimera-ms-input:focus,.chimera-ms-select:focus,.chimera-ms-textarea:focus{border-color:var(--dsw-alias-state-business-primary,#2563eb);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 18%,transparent)}
.chimera-ms-input:disabled,.chimera-ms-select:disabled{opacity:.55;cursor:not-allowed}
.chimera-ms-note{margin-top:2px;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#64748b);overflow-wrap:anywhere}
.chimera-ms-err{color:var(--dsw-alias-state-error-primary,#dc2626)}
.chimera-ms-ok{color:var(--dsw-alias-state-success-primary,#15803d)}
.chimera-ms-warn{color:var(--dsw-alias-state-warn-primary,#b45309)}
.chimera-ms-row{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.chimera-ms-grow{flex:1;min-width:140px}
.chimera-ms-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2,rgba(148,163,184,.4));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,#fff);max-width:100%;flex-wrap:wrap}
.chimera-ms-seg button{height:26px;padding:0 9px;border:0;border-radius:calc(var(--dsw-radius-sm,8px) - 2px);background:transparent;color:var(--dsw-alias-label-secondary,#475569);cursor:pointer;font:500 12px/18px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;white-space:nowrap}
.chimera-ms-seg button:hover{color:var(--dsw-alias-label-primary,#1e293b)}
.chimera-ms-seg button[aria-pressed="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(148,163,184,.16));color:var(--dsw-alias-label-primary,#1e293b);box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2,rgba(148,163,184,.35));font-weight:600}
.chimera-ms-seg button:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#2563eb));outline-offset:1px}
.chimera-ms-seg button:disabled{opacity:.55;cursor:default}
.chimera-ms-tag{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(148,163,184,.4));background:transparent;color:var(--dsw-alias-label-secondary,#475569);font:500 10.5px/20px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;white-space:nowrap}
.chimera-ms-tag.accent{border-color:var(--dsw-alias-state-business-primary,#2563eb);color:var(--dsw-alias-state-business-primary,#2563eb)}
.chimera-ms-provider-list{border:1px solid var(--dsw-alias-border-l1,rgba(148,163,184,.28));border-radius:var(--dsw-radius-sm,8px);padding:4px 10px;max-height:238px;overflow-y:auto;overscroll-behavior:contain}
.chimera-ms-provider{padding:9px 0;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(148,163,184,.22))}
.chimera-ms-provider:last-child{border-bottom:0}
.chimera-ms-provider-head{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,#1e293b)}
.chimera-ms-provider-id{font:11px/16px ui-monospace,Consolas,monospace;color:var(--dsw-alias-label-tertiary,#64748b);font-weight:400}
.chimera-ms-model-grid{display:flex;flex-wrap:wrap;gap:6px;margin-top:7px}
.chimera-ms-model{display:inline-flex;flex-direction:column;align-items:flex-start;gap:0;padding:5px 10px;border:1px solid var(--dsw-alias-border-l2,rgba(148,163,184,.4));border-radius:999px;background:transparent;color:var(--dsw-alias-label-primary,#1e293b);cursor:pointer;font:12px/17px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;text-align:left;max-width:100%}
.chimera-ms-model:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(148,163,184,.12))}
.chimera-ms-model[aria-checked="true"]{border-color:var(--dsw-alias-state-business-primary,#2563eb);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary,#2563eb);background:var(--dsw-alias-interactive-bg-hover,rgba(37,99,235,.08));font-weight:600}
.chimera-ms-model small{font-size:10.5px;line-height:14px;color:var(--dsw-alias-label-tertiary,#64748b);font-weight:400}
.chimera-ms-model:disabled{opacity:.55;cursor:default}
.chimera-ms-adv{margin-top:3px;padding-top:9px;border-top:1px dashed var(--dsw-alias-border-l2,rgba(148,163,184,.35))}
.chimera-ms-link{display:inline-flex;align-items:center;gap:4px;padding:2px 0;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#475569);cursor:pointer;font:500 12px/18px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.chimera-ms-link:hover{color:var(--dsw-alias-label-primary,#1e293b)}
.chimera-ms-head-row{display:flex;align-items:center;gap:8px;margin:0 0 8px;flex-wrap:wrap}
.chimera-ms-head-row>b{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,#1e293b)}
.chimera-ms-inline{margin:0 0 5px 2px;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#64748b);overflow-wrap:anywhere}
.chimera-ms-detail{padding:10px 12px;border:1px dashed var(--dsw-alias-border-l2,rgba(148,163,184,.4));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-interactive-bg-hover,rgba(148,163,184,.07));color:var(--dsw-alias-label-secondary,#475569);font-size:11.5px;line-height:18px;overflow-wrap:anywhere}
.chimera-ms-foot{display:flex;align-items:center;gap:10px;padding:12px 20px;border-top:1px solid var(--dsw-alias-border-l1,rgba(148,163,184,.25));flex-wrap:wrap;flex:none;background:var(--dsw-alias-bg-layer-1,#fff)}
.chimera-ms-status{flex:1;min-width:180px;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#64748b);overflow-wrap:anywhere}
.chimera-ms-actions{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.chimera-ms-btn{display:inline-flex;align-items:center;justify-content:center;min-height:30px;box-sizing:border-box;padding:0 11px;border:1px solid var(--dsw-alias-border-l2,rgba(148,163,184,.45));border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-primary,#1e293b);cursor:pointer;font:500 12px/18px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;white-space:nowrap}
.chimera-ms-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(148,163,184,.12))}
.chimera-ms-btn:disabled{opacity:.5;cursor:not-allowed}
.chimera-ms-btn.primary{border-color:var(--dsw-alias-state-business-primary,#2563eb);background:var(--dsw-alias-state-business-primary,#2563eb);color:var(--dsw-alias-label-primary-inverted,#fff);font-weight:600}
.chimera-ms-btn.primary:hover{filter:brightness(1.06)}
.chimera-ms-btn.danger{border-color:var(--dsw-alias-state-error-primary,#dc2626);color:var(--dsw-alias-state-error-primary,#dc2626)}
.chimera-ms-btn.text{border-color:transparent;padding:0 7px;color:var(--dsw-alias-label-secondary,#475569)}
.chimera-ms-empty{padding:18px 8px;text-align:center;color:var(--dsw-alias-label-tertiary,#64748b);font-size:12px}
.chimera-ms-loading{padding:26px 12px;text-align:center;color:var(--dsw-alias-label-secondary,#475569);font-size:12.5px}
.chimera-ms-testline{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}
.chimera-ms-testline .ok{color:var(--dsw-alias-state-success-primary,#15803d)}
.chimera-ms-testline .fail{color:var(--dsw-alias-state-error-primary,#dc2626)}
@media (max-width:560px){.chimera-ms-overlay{padding:8px}.chimera-ms-src-grid,.chimera-ms-src-grid.three{grid-template-columns:1fr 1fr}.chimera-ms-grid2,.chimera-ms-grid3{grid-template-columns:1fr}.chimera-ms-foot{padding:10px 14px}.chimera-ms-body{padding:12px 14px 6px}.chimera-ms-head{padding:13px 14px 11px}.chimera-ms-actions{width:100%;justify-content:flex-end}}
@media (prefers-reduced-motion: reduce){.chimera-ms-dialog{animation:none}}
`;

    function msPresetLabel(id) {
      return MS_PRESET_LABELS[id] || String(id || '自定义');
    }
    function msPresetList(snapshot) {
      return Array.isArray(snapshot && snapshot.presets) ? snapshot.presets : [];
    }
    function msFindPreset(snapshot, id) {
      return msPresetList(snapshot).find((p) => p && p.id === id) || null;
    }
    function msTrimUrl(v) { return String(v || '').trim().replace(/\/+$/, '').toLowerCase(); }
    function msSourceOfJudge(provider) {
      const k = String(provider || 'cloud').toLowerCase();
      if (k === 'host' || k === 'dsh') return 'host';
      if (k === 'rerank' || k === 'http-rerank') return 'rerank';
      if (k === 'local') return 'local';
      return 'api';
    }
    function msSourceOfEmbed(provider) {
      const raw = provider === false ? 'none' : String(provider ?? 'glm').toLowerCase();
      if (raw === 'none' || raw === 'off' || raw === '') return 'none';
      if (raw === 'local') return 'local';
      return 'api';
    }
    function msInitialKeyMode(cfg) {
      if (!cfg) return 'none';
      const source = cfg.apiKeySource ?? cfg.judgeApiKeySource ?? cfg.embedApiKeySource ?? cfg._keySource;
      if (source === 'stored') return 'direct';
      const envName = cfg.apiKeyEnv ?? cfg.judgeApiKeyEnv ?? cfg.embedApiKeyEnv ?? cfg.keyEnv ?? cfg._keyEnvBackup;
      if (String(envName || '').trim() !== '') return 'env';
      return 'none';
    }
    function msInferJudgePreset(cfg, snapshot) {
      const list = msPresetList(snapshot);
      const ids = new Set(list.map((p) => p.id));
      const preset = String(cfg.judgeApiPreset || '').trim();
      if (preset && ids.has(preset)) return preset;
      const prov = String(cfg.judgeProvider || '').trim().toLowerCase();
      if (ids.has(prov)) return prov;
      const base = msTrimUrl(cfg.judgeApiBase);
      const byBase = list.find((p) => msTrimUrl(p.baseUrl) === base && base !== '');
      if (byBase) return byBase.id;
      return 'custom';
    }
    function msInferEmbedPreset(cfg, snapshot) {
      const list = msPresetList(snapshot).filter((p) => MS_EMBED_PRESET_ORDER.includes(p.id));
      const ids = new Set(list.map((p) => p.id));
      const preset = String(cfg.embedApiPreset || '').trim();
      if (preset && ids.has(preset)) return preset;
      const prov = String(cfg.embedProvider || '').trim().toLowerCase();
      if (ids.has(prov)) return prov;
      const base = msTrimUrl(cfg.embedApiBase);
      const byBase = list.find((p) => msTrimUrl(p.baseUrl) === base && base !== '');
      if (byBase) return byBase.id;
      return 'custom';
    }
    function msInferRerankVendor(baseUrl) {
      const b = msTrimUrl(baseUrl);
      if (!b) return 'siliconflow';
      const found = MS_RERANK_VENDORS.find((v) => v.id !== 'custom' && msTrimUrl(v.baseUrl) === b);
      return found ? found.id : 'custom';
    }
    function msHeadersFromView(list) {
      return (Array.isArray(list) ? list : []).map((x) => ({
        key: String((x && x.key) || ''), value: String((x && x.value) || ''), masked: !!(x && x.masked),
      }));
    }
    function msDraftFromSnapshot(snapshot) {
      const cj = (snapshot && snapshot.config && snapshot.config.judge) || {};
      const ce = (snapshot && snapshot.config && snapshot.config.embed) || {};
      const srcJ = msSourceOfJudge(cj.judgeProvider);
      const srcE = msSourceOfEmbed(ce.embedProvider);
      const defaultApiPreset = msFindPreset(snapshot, 'deepseek') || { id: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY', defaultModel: 'deepseek-chat' };
      const apiBase = srcJ === 'rerank' ? defaultApiPreset.baseUrl : (cj.judgeApiBase || defaultApiPreset.baseUrl);
      const apiModel = srcJ === 'rerank' ? (defaultApiPreset.defaultModel || 'deepseek-chat') : (cj.judgeApiModel || '');
      const apiEnv = srcJ === 'rerank' ? (defaultApiPreset.apiKeyEnv || '') : (cj.judgeApiKeyEnv || '');
      const apiKeyMode = srcJ === 'rerank' ? (apiEnv ? 'env' : 'none') : msInitialKeyMode(cj);
      const rrCfg = srcJ === 'rerank'
        ? { base: cj.judgeApiBase || '', model: cj.judgeApiModel || '', keyEnv: cj.judgeApiKeyEnv || '', _keyMode: msInitialKeyMode(cj),
            headers: msHeadersFromView(cj.judgeApiHeaders), extraBodyText: cj.judgeApiExtraBody ? JSON.stringify(cj.judgeApiExtraBody, null, 2) : '',
            scoreSpace: cj.judgeRerankScoreSpace || 'auto', vendor: msInferRerankVendor(cj.judgeApiBase),
            _keySource: cj.judgeApiKeySource || 'none', _keyConfigured: !!cj.judgeApiKeyConfigured,
            _keyEnvBackup: cj.judgeApiKeyEnv || '' }
        : (() => {
            const v = MS_RERANK_VENDORS.find((x) => x.id === 'siliconflow');
            return { base: v.baseUrl, model: v.model, keyEnv: v.apiKeyEnv, _keyMode: 'env', headers: [], extraBodyText: '', scoreSpace: 'auto', vendor: 'siliconflow', _keySource: 'none', _keyConfigured: false, _keyEnvBackup: v.apiKeyEnv };
          })();
      const apiHeaders = srcJ === 'rerank' ? [] : msHeadersFromView(cj.judgeApiHeaders);
      const apiExtra = srcJ === 'rerank' ? '' : (cj.judgeApiExtraBody ? JSON.stringify(cj.judgeApiExtraBody, null, 2) : '');
      const embedKeyMode = msInitialKeyMode(ce);
      return {
        judge: {
          _source: srcJ,
          _presetId: srcJ === 'rerank' ? defaultApiPreset.id : msInferJudgePreset(cj, snapshot),
          judgeHostProvider: cj.judgeHostProvider || '',
          judgeHostModel: cj.judgeHostModel || '',
          judgeApiPreset: cj.judgeApiPreset || null,
          judgeApiBase: apiBase,
          judgeApiModel: apiModel,
          judgeApiKeyEnv: apiEnv,
          judgeApiFormat: cj.judgeApiFormat || 'auto',
          judgeApiHeaders: apiHeaders,
          _extraBodyText: apiExtra,
          judgeApiEffort: cj.judgeApiEffort || '',
          judgeApiNoThink: cj.judgeApiNoThink === undefined ? 'auto' : cj.judgeApiNoThink,
          judgeApiJsonMode: cj.judgeApiJsonMode === undefined ? 'auto' : cj.judgeApiJsonMode,
          judgeApiConcurrency: cj.judgeApiConcurrency || 3,
          _keyMode: apiKeyMode,
          _keyInput: '',
          _keyClear: false,
          _keySource: cj.judgeApiKeySource || 'none',
          _keyConfigured: !!cj.judgeApiKeyConfigured,
          _keyEnvBackup: apiEnv,
          _rerank: rrCfg,
        },
        embed: {
          _source: srcE,
          _presetId: msInferEmbedPreset(ce, snapshot),
          embedApiPreset: ce.embedApiPreset || null,
          embedApiBase: ce.embedApiBase || '',
          embedApiModel: ce.embedApiModel || '',
          embedApiKeyEnv: ce.embedApiKeyEnv || '',
          embedApiHeaders: msHeadersFromView(ce.embedApiHeaders),
          _extraBodyText: ce.embedApiExtraBody ? JSON.stringify(ce.embedApiExtraBody, null, 2) : '',
          embedTimeoutMs: ce.embedTimeoutMs ?? 2500,
          embedWriteTimeoutMs: ce.embedWriteTimeoutMs ?? 15000,
          embedApiDim: ce.embedApiDim ?? '',
          embedApiDimensions: ce.embedApiDimensions ?? '',
          embedDevice: ce.embedDevice || 'cpu',
          embedModel: ce.embedModel || '',
          _keyMode: embedKeyMode,
          _keyInput: '',
          _keyClear: false,
          _keySource: ce.embedApiKeySource || 'none',
          _keyConfigured: !!ce.embedApiKeyConfigured,
          _keyEnvBackup: ce.embedApiKeyEnv || '',
        },
      };
    }

    function msParseExtraBody(text) {
      const trimmed = String(text || '').trim();
      if (trimmed === '') return { ok: true, value: null };
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, error: '附加 JSON 必须是一个 JSON 对象（不能是数组或纯文本）' };
        }
        return { ok: true, value: parsed };
      } catch (e) {
        return { ok: false, error: '附加 JSON 解析失败：' + String((e && e.message) || e) };
      }
    }
    function msHeadersForPayload(rows) {
      const out = [];
      const list = Array.isArray(rows) ? rows : [];
      for (let i = 0; i < list.length; i++) {
        const key = String((list[i] && list[i].key) || '').trim();
        const value = String((list[i] && list[i].value) || '');
        if (key === '' && value === '') continue;
        if (key === '') return { ok: false, error: '第 ' + (i + 1) + ' 个请求头缺少名称' };
        if (/[\r\n]/.test(value)) return { ok: false, error: '请求头 ' + key + ' 含非法换行' };
        out.push({ key, value });
      }
      return { ok: true, value: out };
    }
    function msApplyKeyFields(obj, apiPrefix, cfg, label) {
      const keyField = apiPrefix + 'Key';
      const envField = apiPrefix + 'KeyEnv';
      const direct = cfg._keyMode === 'direct';
      const input = String(cfg._keyInput || '').trim();
      if (direct && !cfg._keyClear && input !== '') {
        obj[keyField] = input;
      } else {
        obj[keyField] = '';
      }
      const clear = !!cfg._keyClear || (cfg._keySource === 'stored' && cfg._keyMode !== 'direct');
      if (clear) obj[apiPrefix + 'KeyClear'] = true;
      if (cfg._keyMode === 'none') {
        obj[envField] = '';
      } else if (cfg._keyMode === 'env') {
        obj[envField] = String(obj[envField] || '').trim();
        if (obj[envField] === '') return label + '：使用环境变量时请填写环境变量名，或切换为直接填 Key / 本机免 Key';
      } else {
        obj[envField] = String(obj[envField] || '').trim();
      }
      return null;
    }
    function msBuildPayload(draft) {
      const j = draft && draft.judge;
      const e = draft && draft.embed;
      if (!j || !e) return { ok: false, error: '模型设置尚未加载' };
      const jExtra = msParseExtraBody(j._extraBodyText);
      if (!jExtra.ok) return { ok: false, error: '判官：' + jExtra.error };
      const jHeaders = msHeadersForPayload(j.judgeApiHeaders);
      if (!jHeaders.ok) return { ok: false, error: '判官：' + jHeaders.error };
      const eExtra = msParseExtraBody(e._extraBodyText);
      if (!eExtra.ok) return { ok: false, error: '向量：' + eExtra.error };
      const eHeaders = msHeadersForPayload(e.embedApiHeaders);
      if (!eHeaders.ok) return { ok: false, error: '向量：' + eHeaders.error };
      const judge = {
        judgeProvider: 'cloud',
        judgeHostProvider: String(j.judgeHostProvider || '').trim(),
        judgeHostModel: String(j.judgeHostModel || '').trim(),
        judgeApiPreset: j.judgeApiPreset || null,
        judgeApiBase: String(j.judgeApiBase || '').trim(),
        judgeApiModel: String(j.judgeApiModel || '').trim(),
        judgeApiKeyEnv: String(j.judgeApiKeyEnv || '').trim(),
        judgeApiFormat: j.judgeApiFormat || 'auto',
        judgeApiHeaders: jHeaders.value,
        judgeApiExtraBody: jExtra.value,
        judgeApiEffort: String(j.judgeApiEffort || '').trim() || null,
        judgeApiNoThink: j.judgeApiNoThink === undefined ? 'auto' : j.judgeApiNoThink,
        judgeApiJsonMode: j.judgeApiJsonMode === undefined ? 'auto' : j.judgeApiJsonMode,
        judgeApiConcurrency: Number(j.judgeApiConcurrency) || 3,
        judgeRerankScoreSpace: 'auto',
      };
      let err = null;
      if (j._source === 'host') {
        judge.judgeProvider = 'host';
        judge.judgeApiPreset = j.judgeApiPreset || null;
        if (!judge.judgeHostProvider || !judge.judgeHostModel) return { ok: false, error: '请选择一个 DSH 已配置的模型（供应商 + 模型）' };
      } else if (j._source === 'local') {
        judge.judgeProvider = 'local';
        judge.judgeApiPreset = j.judgeApiPreset || null;
      } else if (j._source === 'rerank') {
        const rr = j._rerank || {};
        const vendor = MS_RERANK_VENDORS.find((v) => v.id === rr.vendor) || MS_RERANK_VENDORS[MS_RERANK_VENDORS.length - 1];
        const rrExtra = msParseExtraBody(rr.extraBodyText);
        if (!rrExtra.ok) return { ok: false, error: 'Reranker：' + rrExtra.error };
        const rrHeaders = msHeadersForPayload(rr.headers);
        if (!rrHeaders.ok) return { ok: false, error: 'Reranker：' + rrHeaders.error };
        judge.judgeProvider = 'rerank';
        judge.judgeApiPreset = vendor.backendPreset || null;
        judge.judgeApiBase = String(rr.base || '').trim();
        judge.judgeApiModel = String(rr.model || '').trim();
        judge.judgeApiKeyEnv = String(rr.keyEnv || '').trim();
        judge.judgeApiFormat = 'auto';
        judge.judgeApiHeaders = rrHeaders.value;
        judge.judgeApiExtraBody = rrExtra.value;
        judge.judgeRerankScoreSpace = rr.scoreSpace || 'auto';
        err = msApplyKeyFields(judge, 'judgeApi', rr, 'Reranker');
      } else {
        const pid = j._presetId || 'custom';
        if (pid !== 'custom') {
          judge.judgeProvider = pid;
          judge.judgeApiPreset = pid;
        } else {
          judge.judgeProvider = 'cloud';
          judge.judgeApiPreset = null;
        }
        err = msApplyKeyFields(judge, 'judgeApi', j, '判官 API');
      }
      if (err) return { ok: false, error: err };

      const embed = {
        embedProvider: 'http',
        embedApiPreset: e.embedApiPreset || null,
        embedApiBase: String(e.embedApiBase || '').trim(),
        embedApiModel: String(e.embedApiModel || '').trim(),
        embedApiKeyEnv: String(e.embedApiKeyEnv || '').trim(),
        embedApiHeaders: eHeaders.value,
        embedApiExtraBody: eExtra.value,
        embedTimeoutMs: Number(e.embedTimeoutMs),
        embedWriteTimeoutMs: Number(e.embedWriteTimeoutMs),
        embedApiDim: e.embedApiDim === '' || e.embedApiDim === null || e.embedApiDim === undefined ? null : Number(e.embedApiDim),
        embedApiDimensions: e.embedApiDimensions === '' || e.embedApiDimensions === null || e.embedApiDimensions === undefined ? null : Number(e.embedApiDimensions),
        embedDevice: String(e.embedDevice || 'cpu').trim() || 'cpu',
        embedModel: String(e.embedModel || '').trim(),
      };
      if (!Number.isFinite(embed.embedTimeoutMs) || embed.embedTimeoutMs < 1000 || embed.embedTimeoutMs > 60000) {
        return { ok: false, error: '向量：读取超时需为 1000..60000 的整数毫秒' };
      }
      if (!Number.isFinite(embed.embedWriteTimeoutMs) || embed.embedWriteTimeoutMs < 1000 || embed.embedWriteTimeoutMs > 120000) {
        return { ok: false, error: '向量：写入超时需为 1000..120000 的整数毫秒' };
      }
      if (e._source === 'none') {
        embed.embedProvider = 'none';
        embed.embedApiPreset = null;
      } else if (e._source === 'local') {
        embed.embedProvider = 'local';
        embed.embedApiPreset = null;
      } else {
        const pid = e._presetId || 'custom';
        if (pid !== 'custom') {
          embed.embedProvider = pid;
          embed.embedApiPreset = pid;
        } else {
          embed.embedProvider = 'http';
          embed.embedApiPreset = null;
        }
        err = msApplyKeyFields(embed, 'embedApi', e, '向量 API');
        if (err) return { ok: false, error: err };
      }
      return { ok: true, payload: { judge, embed } };
    }

    function MsField(props) {
      return h('label', { className: 'chimera-ms-field' }, [
        h('span', { key: 'label', className: 'chimera-ms-label' }, props.label),
        props.children,
        props.hint ? h('span', { key: 'hint', className: 'chimera-ms-note' }, props.hint) : null,
      ]);
    }

    function MsKeyEditor(props) {
      const { mode, env, configured, source, input, clear, hint, envPlaceholder, disabled } = props;
      const keyPlaceholder = clear ? '已标记清除，保存后生效' : (configured ? '已保存；留空保持不变' : '粘贴新的 API Key');
      let hintText = hint || '';
      if (!hintText) {
        if (configured) hintText = source === 'stored' ? '已保存自定义密钥' : '已检测到环境/凭据文件中的密钥';
        else hintText = '尚未检测到该来源的密钥';
      }
      return h('div', { className: 'chimera-ms-field' }, [
        h('span', { key: 'label', className: 'chimera-ms-label' }, 'API Key 来源'),
        h('div', { key: 'mode', className: 'chimera-ms-seg', role: 'group', 'aria-label': 'API Key 来源' }, [
          [['env', '环境变量名'], ['direct', '直接填 Key'], ['none', '本机免 Key']].map(([m, label]) => h('button', {
            key: m, type: 'button', 'aria-pressed': mode === m ? 'true' : 'false', disabled,
            onClick: () => props.onMode(m),
          }, label)),
        ]),
        mode === 'env' ? h('input', {
          key: 'env', className: 'chimera-ms-input', type: 'text', value: env || '',
          placeholder: envPlaceholder || '例如 OPENAI_API_KEY', autoComplete: 'off', disabled,
          'aria-label': 'API Key 环境变量名', onChange: (e) => props.onEnv(e.target.value),
        }) : null,
        mode === 'direct' ? h('div', { key: 'direct', className: 'chimera-ms-row' }, [
          h('input', {
            key: 'key', className: 'chimera-ms-input chimera-ms-grow', type: 'password', value: input || '',
            placeholder: keyPlaceholder, autoComplete: 'new-password', disabled,
            'aria-label': 'API Key（仅保存在本机）', onChange: (e) => props.onInput(e.target.value),
          }),
          (configured || clear) ? h('button', {
            key: 'clear', type: 'button', className: 'chimera-ms-btn text', disabled,
            onClick: () => props.onClear(),
          }, clear ? '撤销清除' : '清除已保存密钥') : null,
        ]) : null,
        mode === 'none' ? h('span', { key: 'none', className: 'chimera-ms-note' }, '不回传认证 Key（回环地址通常可免 Key）') : null,
        h('span', { key: 'hint', className: 'chimera-ms-note' }, hintText + (mode === 'direct' && configured && !clear ? '；留空保持不变，只有重新输入才会覆盖' : '')),
      ]);
    }

    function MsHeadersEditor(props) {
      const list = Array.isArray(props.rows) ? props.rows : [];
      const disabled = !!props.disabled;
      const setRow = (index, patch) => props.onChange(list.map((r, i) => (i === index ? { ...r, ...patch } : r)));
      return h('div', { className: 'chimera-ms-field' }, [
        h('span', { key: 'label', className: 'chimera-ms-label' }, '自定义请求头'),
        ...list.map((row, i) => h('div', { key: 'hrow-' + i, className: 'chimera-ms-row', style: { marginBottom: 6 } }, [
          h('input', {
            key: 'k', className: 'chimera-ms-input', style: { flex: '0 0 38%', width: '38%' }, type: 'text',
            value: row.key || '', placeholder: 'Header 名称', autoComplete: 'off', disabled,
            'aria-label': '请求头 ' + (i + 1) + ' 名称', onChange: (e) => setRow(i, { key: e.target.value }),
          }),
          h('input', {
            key: 'v', className: 'chimera-ms-input chimera-ms-grow', type: row.masked ? 'password' : 'text',
            value: row.value || '', placeholder: row.masked ? '已保存（留空保持不变）' : 'Header 值', autoComplete: 'off', disabled,
            'aria-label': '请求头 ' + (i + 1) + ' 值', onChange: (e) => setRow(i, { value: e.target.value }),
          }),
          h('button', {
            key: 'd', type: 'button', className: 'chimera-ms-btn text', disabled,
            'aria-label': '删除请求头 ' + (i + 1), onClick: () => props.onChange(list.filter((_r, idx) => idx !== i)),
          }, '删除'),
        ])),
        h('button', {
          key: 'add', type: 'button', className: 'chimera-ms-btn', disabled,
          onClick: () => props.onChange([...list, { key: '', value: '', masked: false }]),
        }, '＋ 添加请求头'),
        h('span', { key: 'hint', className: 'chimera-ms-note' }, '敏感请求头读取时只显示是否已保存；留空表示保持原值。'),
      ]);
    }

    function msTestStatus(label, res) {
      if (!res) return null;
      if (res.ok) {
        const d = res.detail || {};
        let extra = '';
        if (d.disabled) extra = '（' + (d.message || '已关闭') + '）';
        else if (d.dim) extra = ' · ' + d.dim + ' 维';
        else if (Array.isArray(d.probabilities) && d.probabilities.length > 0) extra = ' · 相关候选 p=' + d.probabilities[0];
        return h('span', { key: label, className: 'ok' }, label + '：通过' + (d.disabled ? '' : ' · ' + res.latencyMs + ' ms') + extra);
      }
      return h('span', { key: label, className: 'fail' }, label + '：' + (res.error || '测试失败'));
    }

    function msActiveLabel(a, snapshot) {
      if (!a) return '未配置';
      if (a.mode === 'host') return '复用 DSH · ' + (a.hostProvider || '未选供应商') + ' / ' + (a.hostModel || '未选模型');
      if (a.mode === 'none') return '已关闭（仅字面与精确召回）';
      if (a.mode === 'local') return '本地 Python · ' + (a.model || '默认模型');
      if (a.mode === 'rerank') return 'HTTP Reranker · ' + (a.model || a.provider || '');
      const presets = (snapshot && Array.isArray(snapshot.presets)) ? snapshot.presets : [];
      const byBase = presets.find((p) => msTrimUrl(p.baseUrl) === msTrimUrl(a.baseUrl) && p.baseUrl);
      const providerLabel = byBase
        ? msPresetLabel(byBase.id)
        : (['cloud', 'llm', 'http'].includes(a.provider) ? '自定义 API' : msPresetLabel(a.provider));
      return providerLabel + ' · ' + (a.model || '未填写模型');
    }

    function ModelSettingsPanel(props) {
      const embedded = !!(props && props.embedded);
      const onClose = props && typeof props.onClose === 'function' ? props.onClose : null;
      const [snapshot, setSnapshot] = React.useState(null);
      const [draft, setDraft] = React.useState(null);
      const [loading, setLoading] = React.useState(true);
      const [refreshing, setRefreshing] = React.useState(false);
      const [loadError, setLoadError] = React.useState('');
      const [saving, setSaving] = React.useState(false);
      const [testing, setTesting] = React.useState(false);
      const [resetting, setResetting] = React.useState(false);
      const [resetArmed, setResetArmed] = React.useState(false);
      const [notice, setNotice] = React.useState(null);
      const [testResults, setTestResults] = React.useState(null);
      const [advJudge, setAdvJudge] = React.useState(false);
      const [advEmbed, setAdvEmbed] = React.useState(false);
      const [advRerank, setAdvRerank] = React.useState(false);
      const aliveRef = React.useRef(true);
      const resetTimer = React.useRef(null);
      const busy = saving || testing || resetting;

      const fetchSettings = React.useCallback(async (refreshHost, keepDraft) => {
        if (refreshHost) setRefreshing(true); else setLoading(true);
        try {
          const r = await api('/settings/models' + (refreshHost ? '?refresh=1' : ''));
          if (!aliveRef.current) return;
          if (r.data && r.data.ok === true) {
            setSnapshot(r.data);
            if (!keepDraft) setDraft(msDraftFromSnapshot(r.data));
            setLoadError('');
          } else {
            setLoadError((r.data && r.data.error) || ('加载模型设置失败（HTTP ' + r.status + '）'));
          }
        } catch (e) {
          if (aliveRef.current) setLoadError('无法连接本地记忆服务：' + String((e && e.message) || e));
        } finally {
          if (aliveRef.current) { if (refreshHost) setRefreshing(false); else setLoading(false); }
        }
      }, []);

      React.useEffect(() => {
        aliveRef.current = true;
        fetchSettings(false, false);
        return () => {
          aliveRef.current = false;
          if (resetTimer.current) clearTimeout(resetTimer.current);
        };
      }, [fetchSettings]);

      React.useEffect(() => {
        if (embedded) return undefined;
        const onKey = (ev) => {
          if (ev.key !== 'Escape' || ev.defaultPrevented) return;
          if (ev.isComposing || ev.keyCode === 229) return;
          ev.preventDefault();
          ev.stopPropagation();
          if (onClose) onClose();
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [embedded, onClose]);

      const mutateDraft = (fn) => {
        if (resetTimer.current) { clearTimeout(resetTimer.current); resetTimer.current = null; }
        setResetArmed(false);
        setNotice(null);
        setTestResults(null);
        setDraft((prev) => (prev ? fn(prev) : prev));
      };
      const updateSide = (side, updater) => mutateDraft((prev) => {
        const cur = prev[side];
        const next = typeof updater === 'function' ? updater(cur) : { ...cur, ...updater };
        return { ...prev, [side]: next };
      });
      const updateRerank = (updater) => mutateDraft((prev) => {
        const cur = prev.judge;
        const rr = cur._rerank || {};
        const next = typeof updater === 'function' ? updater(rr) : { ...rr, ...updater };
        return { ...prev, judge: { ...cur, _rerank: next } };
      });

      const chooseJudgeSource = (source) => mutateDraft((prev) => {
        if (prev.judge._source === source) return prev;
        return { ...prev, judge: { ...prev.judge, _source: source } };
      });
      const chooseEmbedSource = (source) => mutateDraft((prev) => {
        if (prev.embed._source === source) return prev;
        return { ...prev, embed: { ...prev.embed, _source: source } };
      });
      const chooseJudgePreset = (id) => mutateDraft((prev) => {
        const j = prev.judge;
        if (j._presetId === id && j._source === 'api') {
          if (id === 'custom') {
            const nextJ = { ...j, judgeProvider: 'cloud', judgeApiPreset: null };
            return { ...prev, judge: nextJ };
          }
          return prev;
        }
        if (id === 'custom') {
          return { ...prev, judge: { ...j, _source: 'api', _presetId: 'custom', judgeProvider: 'cloud', judgeApiPreset: null } };
        }
        const p = msFindPreset(snapshot, id);
        if (!p) return prev;
        const oldStored = j._keySource === 'stored';
        const newMode = p.apiKeyEnv ? 'env' : 'none';
        return {
          ...prev,
          judge: {
            ...j, _source: 'api', _presetId: p.id, judgeProvider: p.id, judgeApiPreset: p.id,
            judgeApiBase: p.baseUrl, judgeApiKeyEnv: p.apiKeyEnv,
            judgeApiModel: p.defaultModel || '',
            _keyMode: newMode, _keyInput: '', _keyClear: oldStored,
            _keySource: oldStored ? 'none' : j._keySource, _keyConfigured: oldStored ? false : j._keyConfigured,
            _keyEnvBackup: p.apiKeyEnv,
          },
        };
      });
      const chooseEmbedPreset = (id) => mutateDraft((prev) => {
        const e = prev.embed;
        if (e._presetId === id && e._source === 'api') {
          if (id === 'custom') return { ...prev, embed: { ...e, embedProvider: 'http', embedApiPreset: null } };
          return prev;
        }
        if (id === 'custom') {
          return { ...prev, embed: { ...e, _source: 'api', _presetId: 'custom', embedProvider: 'http', embedApiPreset: null } };
        }
        const p = msFindPreset(snapshot, id);
        if (!p) return prev;
        const oldStored = e._keySource === 'stored';
        const newMode = p.apiKeyEnv ? 'env' : 'none';
        return {
          ...prev,
          embed: {
            ...e, _source: 'api', _presetId: p.id, embedProvider: p.id, embedApiPreset: p.id,
            embedApiBase: p.baseUrl, embedApiKeyEnv: p.apiKeyEnv,
            embedApiModel: MS_EMBED_MODEL_DEFAULT[p.id] || '',
            _keyMode: newMode, _keyInput: '', _keyClear: oldStored,
            _keySource: oldStored ? 'none' : e._keySource, _keyConfigured: oldStored ? false : e._keyConfigured,
            _keyEnvBackup: p.apiKeyEnv,
          },
        };
      });
      const chooseRerankVendor = (id) => updateRerank((rr) => {
        if (rr.vendor === id) return rr;
        if (id === 'custom') return { ...rr, vendor: 'custom' };
        const v = MS_RERANK_VENDORS.find((x) => x.id === id);
        if (!v) return rr;
        const oldStored = rr._keySource === 'stored';
        const newMode = v.apiKeyEnv ? 'env' : 'none';
        return {
          ...rr, vendor: v.id, base: v.baseUrl, model: v.model || '', keyEnv: v.apiKeyEnv,
          headers: [], extraBodyText: '', scoreSpace: 'auto',
          _keyMode: newMode, _keyInput: '', _keyClear: oldStored,
          _keySource: oldStored ? 'none' : rr._keySource, _keyConfigured: oldStored ? false : rr._keyConfigured,
          _keyEnvBackup: v.apiKeyEnv,
        };
      });

      const handleApiKeyMode = (side, mode) => updateSide(side, (cur) => {
        const envField = side === 'judge' ? 'judgeApiKeyEnv' : 'embedApiKeyEnv';
        const stored = cur._keySource === 'stored';
        const wasDirect = cur._keyMode === 'direct';
        const next = { ...cur, _keyMode: mode, _keyInput: '' };
        if (mode === 'direct') {
          next._keyClear = false;
          next[envField] = cur[envField] || cur._keyEnvBackup || '';
        } else if (mode === 'env') {
          next._keyClear = wasDirect && stored;
          next[envField] = cur[envField] || cur._keyEnvBackup || '';
          next._keyEnvBackup = next[envField];
        } else {
          next._keyClear = wasDirect && stored;
          next._keyEnvBackup = cur[envField] || cur._keyEnvBackup || '';
          next[envField] = '';
        }
        return next;
      });
      const handleApiKeyEnv = (side, value) => updateSide(side, (cur) => ({
        ...cur, [side === 'judge' ? 'judgeApiKeyEnv' : 'embedApiKeyEnv']: value, _keyEnvBackup: value,
      }));
      const handleApiKeyInput = (side, value) => updateSide(side, (cur) => ({ ...cur, _keyInput: value, _keyClear: false }));
      const handleApiKeyClear = (side) => updateSide(side, (cur) => ({ ...cur, _keyClear: !cur._keyClear, _keyInput: '' }));

      const handleRerankMode = (mode) => updateRerank((rr) => {
        const stored = rr._keySource === 'stored';
        const wasDirect = rr._keyMode === 'direct';
        const next = { ...rr, _keyMode: mode, _keyInput: '' };
        if (mode === 'direct') {
          next._keyClear = false;
          next.keyEnv = rr.keyEnv || rr._keyEnvBackup || '';
        } else if (mode === 'env') {
          next._keyClear = wasDirect && stored;
          next.keyEnv = rr.keyEnv || rr._keyEnvBackup || '';
          next._keyEnvBackup = next.keyEnv;
        } else {
          next._keyClear = wasDirect && stored;
          next._keyEnvBackup = rr.keyEnv || rr._keyEnvBackup || '';
          next.keyEnv = '';
        }
        return next;
      });

      const handleTest = async () => {
        if (!draft || busy) return;
        const built = msBuildPayload(draft);
        if (!built.ok) { setNotice({ kind: 'err', text: built.error }); return; }
        setTesting(true); setNotice(null); setTestResults(null);
        const results = {};
        for (const target of ['judge', 'embed']) {
          try {
            const r = await api('/settings/models/test', {
              method: 'POST',
              body: JSON.stringify({ target, judge: built.payload.judge, embed: built.payload.embed }),
            });
            results[target] = (r.data && typeof r.data === 'object')
              ? r.data
              : { ok: false, latencyMs: 0, detail: null, error: 'HTTP ' + r.status };
          } catch (e) {
            results[target] = { ok: false, latencyMs: 0, detail: null, error: '网络错误：' + String((e && e.message) || e) };
          }
          if (aliveRef.current) setTestResults({ ...results });
        }
        if (aliveRef.current) setTesting(false);
      };
      const handleSave = async () => {
        if (!draft || busy) return;
        const built = msBuildPayload(draft);
        if (!built.ok) { setNotice({ kind: 'err', text: built.error }); return; }
        setSaving(true); setNotice(null);
        try {
          const r = await api('/settings/models', { method: 'POST', body: JSON.stringify(built.payload) });
          if (!aliveRef.current) return;
          if (r.ok && r.data && r.data.ok === true) {
            setSnapshot(r.data);
            setDraft(msDraftFromSnapshot(r.data));
            setNotice({ kind: 'ok', text: '已保存并立即生效（无需重启 DSH）' });
            setTestResults(null);
            setResetArmed(false);
            try { shared.notifyModelSettingsSaved(); } catch (e) { /* ignore */ }
          } else {
            const e = r.data || {};
            setNotice({ kind: 'err', text: e.error || ('保存失败（HTTP ' + r.status + '）') });
          }
        } catch (e) {
          if (aliveRef.current) setNotice({ kind: 'err', text: '保存失败：' + String((e && e.message) || e) });
        } finally {
          if (aliveRef.current) setSaving(false);
        }
      };
      const handleReset = async () => {
        if (!draft || busy) return;
        if (!resetArmed) {
          setResetArmed(true);
          setNotice({ kind: 'info', text: '再次点击「确认恢复默认」将删除界面保存的覆盖，恢复为 cordis.patch.yml 中的默认配置。' });
          if (resetTimer.current) clearTimeout(resetTimer.current);
          resetTimer.current = setTimeout(() => { resetTimer.current = null; if (aliveRef.current) setResetArmed(false); }, 4500);
          return;
        }
        if (resetTimer.current) { clearTimeout(resetTimer.current); resetTimer.current = null; }
        setResetArmed(false);
        setResetting(true); setNotice(null);
        try {
          const r = await api('/settings/models/reset', { method: 'POST', body: '{}' });
          if (!aliveRef.current) return;
          if (r.ok && r.data && r.data.ok === true) {
            setSnapshot(r.data);
            setDraft(msDraftFromSnapshot(r.data));
            setNotice({ kind: 'ok', text: '已恢复为配置文件默认并立即生效' });
            setTestResults(null);
            try { shared.notifyModelSettingsSaved(); } catch (e) { /* ignore */ }
          } else {
            setNotice({ kind: 'err', text: (r.data && r.data.error) || ('恢复默认失败（HTTP ' + r.status + '）') });
          }
        } catch (e) {
          if (aliveRef.current) setNotice({ kind: 'err', text: '恢复默认失败：' + String((e && e.message) || e) });
        } finally {
          if (aliveRef.current) setResetting(false);
        }
      };

      let content;
      if (loading && !snapshot) {
        content = h('div', { key: 'loading', className: 'chimera-ms-loading' }, '正在读取模型设置…');
      } else if (!snapshot || !draft) {
        content = h('div', { key: 'err', className: 'chimera-ms-empty' }, [
          h('div', { key: 't', className: 'chimera-ms-err', style: { marginBottom: 8 } }, loadError || '模型设置加载失败'),
          h('button', { key: 'retry', type: 'button', className: 'chimera-ms-btn', onClick: () => fetchSettings(false, false) }, '重试'),
        ]);
      } else {
        const presets = msPresetList(snapshot);
        const presetIds = new Set(presets.map((p) => p.id));
        const orderedJudgePresets = MS_JUDGE_PRESET_ORDER.filter((id) => presetIds.has(id))
          .concat(presets.map((p) => p.id).filter((id) => !MS_JUDGE_PRESET_ORDER.includes(id)));
        const embedPresets = MS_EMBED_PRESET_ORDER.filter((id) => presetIds.has(id));
        const j = draft.judge;
        const e = draft.embed;
        const rr = j._rerank || {};
        const active = snapshot.active || {};
        const host = snapshot.host || { available: false, providers: [] };
        const hostProviders = Array.isArray(host.providers) ? host.providers : [];

        // ---- 01 判官 ----
        const judgeSourceOptions = [
          ['host', '复用 DSH 已配置模型', '账号或 API Key 由 DSH 托管，不用重复填'],
          ['api', '外部 / 本地 API', 'OpenAI / Anthropic 兼容接口或预设'],
          ['rerank', 'HTTP Reranker', 'SiliconFlow / Jina / Cohere / vLLM / TEI 等'],
          ['local', '本地 Python 模型', '本机 Reranker，路径与模型沿用 cordis 配置'],
        ];
        const jSrcGrid = h('div', { key: 'jsrc', className: 'chimera-ms-src-grid', role: 'radiogroup', 'aria-label': '判官模型来源' },
          judgeSourceOptions.map(([value, title, desc]) => h('button', {
            key: value, type: 'button', role: 'radio', className: 'chimera-ms-src',
            'aria-checked': j._source === value ? 'true' : 'false', disabled: busy,
            onClick: () => chooseJudgeSource(value),
          }, [
            h('strong', { key: 't' }, title),
            h('small', { key: 'd' }, desc),
          ])));
        let judgeSourceBody = null;
        if (j._source === 'host') {
          const authLabel = (k) => (k === 'account' ? '账号登录' : (k === 'api-key' ? 'API Key' : '本地 / 其他'));
          const selectedHost = j.judgeHostProvider && j.judgeHostModel;
          judgeSourceBody = h('div', { key: 'host-body' }, [
            h('div', { key: 'hint', className: 'chimera-ms-row', style: { marginBottom: 8 } }, [
              h('span', { key: 't', className: 'chimera-ms-note chimera-ms-grow' }, '直接使用 DSH 主路由已配置的供应商与模型，不需要也不读取任何密钥值。'),
              h('button', {
                key: 'refresh', type: 'button', className: 'chimera-ms-btn', disabled: refreshing || busy,
                onClick: () => fetchSettings(true, true),
              }, refreshing ? '刷新中…' : '刷新列表'),
            ]),
            !host.available
              ? h('div', { key: 'unavail', className: 'chimera-ms-note chimera-ms-warn' }, host.error || '当前宿主未提供 llm 服务；可改用外部 / 本地 API。')
              : (hostProviders.length === 0
                ? h('div', { key: 'nodata', className: 'chimera-ms-note chimera-ms-warn' }, 'DSH 当前没有可用的模型路由。请先在 DSH 设置中配置模型，或改用下方的外部 / 本地 API。')
                : h('div', { key: 'plist', className: 'chimera-ms-provider-list', role: 'group', 'aria-label': 'DSH 已配置的供应商与模型' },
                  hostProviders.map((p) => h('div', { key: p.providerId, className: 'chimera-ms-provider' }, [
                    h('div', { key: 'head', className: 'chimera-ms-provider-head' }, [
                      h('span', { key: 'n' }, p.providerName || p.providerId),
                      p.providerName && p.providerName !== p.providerId ? h('span', { key: 'id', className: 'chimera-ms-provider-id' }, p.providerId) : null,
                      h('span', { key: 'auth', className: 'chimera-ms-tag' + (p.authKind === 'account' ? ' accent' : '') }, authLabel(p.authKind)),
                    ]),
                    p.error ? h('div', { key: 'err', className: 'chimera-ms-note chimera-ms-warn' }, '目录读取失败：' + p.error) : null,
                    (Array.isArray(p.models) && p.models.length > 0)
                      ? h('div', { key: 'models', className: 'chimera-ms-model-grid', role: 'radiogroup', 'aria-label': (p.providerName || p.providerId) + ' 的模型' },
                        p.models.map((m) => {
                          const on = j.judgeHostProvider === p.providerId && j.judgeHostModel === m.id;
                          return h('button', {
                            key: m.id, type: 'button', role: 'radio', className: 'chimera-ms-model',
                            'aria-checked': on ? 'true' : 'false', disabled: busy, title: m.id,
                            onClick: () => updateSide('judge', { judgeHostProvider: p.providerId, judgeHostModel: m.id }),
                          }, [
                            h('span', { key: 'name' }, m.name || m.id),
                            m.name && m.name !== m.id ? h('small', { key: 'mid' }, m.id) : null,
                          ]);
                        }))
                      : h('div', { key: 'nomodels', className: 'chimera-ms-note' }, p.error ? '' : '此供应商暂无已启用模型'),
                  ])))),
            h('div', { key: 'sel', className: 'chimera-ms-inline', style: { marginTop: 8 } },
              selectedHost ? '已选择：' + j.judgeHostProvider + ' / ' + j.judgeHostModel + '（保存后立即生效）' : '尚未选择模型。选一个即可，无需填写 API Key。'),
          ]);
        } else if (j._source === 'local') {
          judgeSourceBody = h('div', { key: 'local-body', className: 'chimera-ms-detail' },
            '使用 cordis.patch.yml 中配置的本地 Python 判官（judgeModel / judgeDevice / judgeService 等）；这里只切换判官来源，不修改 Python 路径与模型参数。');
        } else if (j._source === 'rerank') {
          const vendor = MS_RERANK_VENDORS.find((v) => v.id === rr.vendor) || MS_RERANK_VENDORS[MS_RERANK_VENDORS.length - 1];
          judgeSourceBody = h('div', { key: 'rr-body' }, [
            h('div', { key: 'vrow', className: 'chimera-ms-grid2' }, [
              h(MsField, { key: 'vendor', label: 'Reranker 供应商' }, h('select', {
                className: 'chimera-ms-select', value: vendor.id, disabled: busy, 'aria-label': 'Reranker 供应商',
                onChange: (ev) => chooseRerankVendor(ev.target.value),
              }, MS_RERANK_VENDORS.map((v) => h('option', { key: v.id, value: v.id }, v.label)))),
              h(MsField, { key: 'score', label: '分数空间' }, h('select', {
                className: 'chimera-ms-select', value: rr.scoreSpace || 'auto', disabled: busy, 'aria-label': 'Reranker 分数空间',
                onChange: (ev) => updateRerank({ scoreSpace: ev.target.value }),
              }, [
                h('option', { key: 'auto', value: 'auto' }, '自动识别'),
                h('option', { key: 'prob', value: 'prob' }, '概率（0..1）'),
                h('option', { key: 'logit', value: 'logit' }, '原始 logit'),
              ])),
            ]),
            h('div', { key: 'brow', className: 'chimera-ms-grid2' }, [
              h(MsField, { key: 'base', label: 'Base URL' }, h('input', {
                className: 'chimera-ms-input', type: 'url', value: rr.base || '', disabled: busy,
                placeholder: vendor.id === 'custom' ? 'https://example.com/v1 或直接填 .../rerank' : (vendor.baseUrl || ''),
                'aria-label': 'Reranker Base URL', onChange: (ev) => updateRerank({ base: ev.target.value }),
              })),
              h(MsField, { key: 'model', label: 'Model', hint: vendor.id === 'tei' ? 'TEI 等部分本地服务可不填 Model' : undefined }, h('input', {
                className: 'chimera-ms-input', type: 'text', value: rr.model || '', disabled: busy,
                placeholder: vendor.model || '模型名称（本地服务可留空）', 'aria-label': 'Reranker 模型',
                onChange: (ev) => updateRerank({ model: ev.target.value }),
              })),
            ]),
            h('div', { key: 'key', style: { marginTop: 10 } }, h(MsKeyEditor, {
              mode: rr._keyMode || 'env', env: rr.keyEnv || '', configured: !!rr._keyConfigured, source: rr._keySource || 'none',
              input: rr._keyInput || '', clear: !!rr._keyClear, hint: rr._keyConfigured ? (rr._keySource === 'stored' ? '已保存自定义密钥' : (rr.keyEnv ? rr.keyEnv + '（已配置）' : '已配置')) : undefined,
              envPlaceholder: vendor.apiKeyEnv ? '例如 ' + vendor.apiKeyEnv : '环境变量名（本地服务可留空）', disabled: busy,
              onMode: handleRerankMode, onEnv: (v) => updateRerank({ keyEnv: v, _keyEnvBackup: v }),
              onInput: (v) => updateRerank({ _keyInput: v, _keyClear: false }),
              onClear: () => updateRerank((cur) => ({ ...cur, _keyClear: !cur._keyClear, _keyInput: '' })),
            })),
            h('div', { key: 'advbtn', style: { marginTop: 4 } }, h('button', {
              type: 'button', className: 'chimera-ms-link', 'aria-expanded': advRerank ? 'true' : 'false', disabled: busy,
              onClick: () => setAdvRerank(!advRerank),
            }, (advRerank ? '▾ ' : '▸ ') + '高级选项：自定义请求头 / 附加 JSON Body')),
            advRerank ? h('div', { key: 'adv', className: 'chimera-ms-adv' }, [
              h(MsHeadersEditor, { key: 'h', rows: rr.headers || [], disabled: busy, onChange: (rows) => updateRerank({ headers: rows }) }),
              h(MsField, { key: 'body', label: '附加 JSON Body（可选）', hint: '浅合并到请求体；例如 {"top_n": 5}' }, h('textarea', {
                className: 'chimera-ms-textarea', value: rr.extraBodyText || '', disabled: busy, spellCheck: false,
                placeholder: '{ "return_documents": false }', 'aria-label': 'Reranker 附加 JSON Body',
                onChange: (ev) => updateRerank({ extraBodyText: ev.target.value }),
              })),
            ]) : null,
          ]);
        } else {
          // 外部 / 本地 API（预设或自定义）
          const pid = j._presetId || 'custom';
          const basePlaceholder = pid !== 'custom' ? ((msFindPreset(snapshot, pid) || {}).baseUrl || '') : 'https://api.example.com/v1（OpenAI 兼容）或 Anthropic 端点';
          judgeSourceBody = h('div', { key: 'api-body' }, [
            h('div', { key: 'preset-row', className: 'chimera-ms-grid2' }, [
              h(MsField, { key: 'preset', label: '供应商预设' }, h('select', {
                className: 'chimera-ms-select', value: pid, disabled: busy, 'aria-label': '判官供应商预设',
                onChange: (ev) => chooseJudgePreset(ev.target.value),
              }, [
                ...orderedJudgePresets.map((id) => h('option', { key: id, value: id }, msPresetLabel(id))),
                h('option', { key: 'custom', value: 'custom' }, '自定义 / 其他 OpenAI·Anthropic 兼容端点'),
              ])),
              h(MsField, { key: 'model', label: 'Model', hint: pid === 'opencode-go' ? '例如 deepseek-v4.1-flash' : undefined }, h('input', {
                className: 'chimera-ms-input', type: 'text', value: j.judgeApiModel || '', disabled: busy,
                placeholder: '模型名称（如 deepseek-v4.1-flash / gpt-4o-mini）', 'aria-label': '判官模型名称',
                onChange: (ev) => updateSide('judge', { judgeApiModel: ev.target.value }),
              })),
            ]),
            h('div', { key: 'base-row', className: 'chimera-ms-grid2' }, [
              h(MsField, { key: 'base', label: 'Base URL' }, h('input', {
                className: 'chimera-ms-input', type: 'url', value: j.judgeApiBase || '', disabled: busy,
                placeholder: basePlaceholder, 'aria-label': '判官 Base URL',
                onChange: (ev) => updateSide('judge', { judgeApiBase: ev.target.value }),
              })),
              h(MsField, { key: 'format', label: '协议格式' }, h('select', {
                className: 'chimera-ms-select', value: j.judgeApiFormat || 'auto', disabled: busy, 'aria-label': '判官协议格式',
                onChange: (ev) => updateSide('judge', { judgeApiFormat: ev.target.value }),
              }, [
                h('option', { key: 'auto', value: 'auto' }, '自动识别（推荐）'),
                h('option', { key: 'openai', value: 'openai' }, 'OpenAI 兼容（/chat/completions）'),
                h('option', { key: 'anthropic', value: 'anthropic' }, 'Anthropic 兼容（/v1/messages）'),
              ])),
            ]),
            h('div', { key: 'key', style: { marginTop: 10 } }, h(MsKeyEditor, {
              mode: j._keyMode, env: j.judgeApiKeyEnv, configured: !!j._keyConfigured, source: j._keySource,
              input: j._keyInput, clear: !!j._keyClear,
              hint: j._keyConfigured ? (j._keySource === 'stored' ? '已保存自定义密钥' : (j.judgeApiKeyEnv ? j.judgeApiKeyEnv + '（已配置）' : '已配置')) : '尚未检测到该来源的密钥',
              envPlaceholder: '例如 OPENCODE_API_KEY / DEEPSEEK_API_KEY', disabled: busy,
              onMode: (m) => handleApiKeyMode('judge', m), onEnv: (v) => handleApiKeyEnv('judge', v),
              onInput: (v) => handleApiKeyInput('judge', v), onClear: () => handleApiKeyClear('judge'),
            })),
            h('div', { key: 'advbtn', style: { marginTop: 4 } }, h('button', {
              type: 'button', className: 'chimera-ms-link', 'aria-expanded': advJudge ? 'true' : 'false', disabled: busy,
              onClick: () => setAdvJudge(!advJudge),
            }, (advJudge ? '▾ ' : '▸ ') + '高级选项：自定义请求头 / 附加 JSON Body')),
            advJudge ? h('div', { key: 'adv', className: 'chimera-ms-adv' }, [
              h(MsHeadersEditor, {
                key: 'h', rows: j.judgeApiHeaders || [], disabled: busy,
                onChange: (rows) => updateSide('judge', { judgeApiHeaders: rows }),
              }),
              h(MsField, { key: 'body', label: '附加 JSON Body（可选）', hint: '浅合并到请求体，适合自定义中转网关的额外字段' }, h('textarea', {
                className: 'chimera-ms-textarea', value: j._extraBodyText || '', disabled: busy, spellCheck: false,
                placeholder: '{ "max_tokens": 512 }', 'aria-label': '判官附加 JSON Body',
                onChange: (ev) => updateSide('judge', { _extraBodyText: ev.target.value }),
              })),
            ]) : null,
          ]);
        }
        const judgeSection = h('section', { key: 'judge', className: 'chimera-ms-section', 'aria-label': '判官模型' }, [
          h('div', { key: 'head', className: 'chimera-ms-sec-head' }, [
            h('span', { key: 'n', className: 'chimera-ms-sec-num' }, '01'),
            h('div', { key: 'txt', style: { flex: 1, minWidth: 0 } }, [
              h('div', { key: 't', className: 'chimera-ms-sec-title' }, '判官模型'),
              h('div', { key: 'd', className: 'chimera-ms-sec-desc' }, '负责筛选真正有用的记忆；支持复用 DSH 主路由，或独立配置任意兼容接口、HTTP Reranker 与本地模型。'),
            ]),
            h('span', { key: 'cur', className: 'chimera-ms-tag' }, active.judge ? msActiveLabel(active.judge, snapshot) : '未配置'),
          ]),
          jSrcGrid,
          judgeSourceBody,
        ]);

        // ---- 02 向量 ----
        const embedSourceOptions = [
          ['api', '外部 / 本地 Embedding API', 'OpenAI 兼容 /embeddings 接口或预设'],
          ['local', '本地 Python 嵌入', '本机嵌入模型（cpu/cuda）'],
          ['none', '关闭向量检索', '只用字面与精确召回'],
        ];
        const eSrcGrid = h('div', { key: 'esrc', className: 'chimera-ms-src-grid three', role: 'radiogroup', 'aria-label': '向量模型来源' },
          embedSourceOptions.map(([value, title, desc]) => h('button', {
            key: value, type: 'button', role: 'radio', className: 'chimera-ms-src',
            'aria-checked': e._source === value ? 'true' : 'false', disabled: busy,
            onClick: () => chooseEmbedSource(value),
          }, [
            h('strong', { key: 't' }, title),
            h('small', { key: 'd' }, desc),
          ])));
        let embedSourceBody = null;
        if (e._source === 'none') {
          embedSourceBody = h('div', { key: 'none-body', className: 'chimera-ms-detail' }, '向量检索已关闭：本轮只用字面、精确和挂载召回，不会发送任何嵌入请求。');
        } else if (e._source === 'local') {
          embedSourceBody = h('div', { key: 'local-body' }, [
            h('div', { key: 'grid', className: 'chimera-ms-grid2' }, [
              h(MsField, { key: 'model', label: '本地嵌入模型', hint: '需要在 Python 环境可加载该模型；留空则使用默认 Qwen3-Embedding-0.6B' }, h('input', {
                className: 'chimera-ms-input', type: 'text', value: e.embedModel || '', disabled: busy,
                placeholder: 'Qwen/Qwen3-Embedding-0.6B', 'aria-label': '本地嵌入模型',
                onChange: (ev) => updateSide('embed', { embedModel: ev.target.value }),
              })),
              h(MsField, { key: 'device', label: '运行设备' }, h('select', {
                className: 'chimera-ms-select', value: e.embedDevice || 'cpu', disabled: busy, 'aria-label': '本地嵌入运行设备',
                onChange: (ev) => updateSide('embed', { embedDevice: ev.target.value }),
              }, [
                h('option', { key: 'cpu', value: 'cpu' }, 'CPU（推荐，省显存）'),
                h('option', { key: 'cuda', value: 'cuda' }, 'CUDA GPU'),
              ])),
            ]),
            h('div', { key: 'hint', className: 'chimera-ms-note' }, 'Python 路径、服务脚本与设备参数沿用 cordis.patch.yml 配置。'),
          ]);
        } else {
          const epid = e._presetId || 'custom';
          const embedBasePlaceholder = epid !== 'custom' ? ((msFindPreset(snapshot, epid) || {}).baseUrl || '') : 'https://api.example.com/v1（到 /embeddings 之前）';
          embedSourceBody = h('div', { key: 'api-body' }, [
            h('div', { key: 'grid1', className: 'chimera-ms-grid2' }, [
              h(MsField, { key: 'preset', label: '供应商预设' }, h('select', {
                className: 'chimera-ms-select', value: epid, disabled: busy, 'aria-label': '向量供应商预设',
                onChange: (ev) => chooseEmbedPreset(ev.target.value),
              }, [
                ...embedPresets.map((id) => h('option', { key: id, value: id }, msPresetLabel(id))),
                h('option', { key: 'custom', value: 'custom' }, '自定义 OpenAI 兼容接口'),
              ])),
              h(MsField, { key: 'model', label: '嵌入模型' }, h('input', {
                className: 'chimera-ms-input', type: 'text', value: e.embedApiModel || '', disabled: busy,
                placeholder: (MS_EMBED_MODEL_HINT[epid] || '例如 text-embedding-3-small / bge-m3'), 'aria-label': '向量模型名称',
                onChange: (ev) => updateSide('embed', { embedApiModel: ev.target.value }),
              })),
            ]),
            h('div', { key: 'base-row', className: 'chimera-ms-grid2' }, [
              h(MsField, { key: 'base', label: 'Base URL' }, h('input', {
                className: 'chimera-ms-input', type: 'url', value: e.embedApiBase || '', disabled: busy,
                placeholder: embedBasePlaceholder, 'aria-label': '向量 Base URL',
                onChange: (ev) => updateSide('embed', { embedApiBase: ev.target.value }),
              })),
              h(MsField, { key: 'timeout', label: '读取超时（ms）' }, h('input', {
                className: 'chimera-ms-input', type: 'number', min: 1000, max: 60000, step: 500,
                value: e.embedTimeoutMs ?? '', disabled: busy, 'aria-label': '向量读取超时毫秒',
                onChange: (ev) => updateSide('embed', { embedTimeoutMs: ev.target.value === '' ? '' : Number(ev.target.value) }),
              })),
            ]),
            h('div', { key: 'key', style: { marginTop: 10 } }, h(MsKeyEditor, {
              mode: e._keyMode, env: e.embedApiKeyEnv, configured: !!e._keyConfigured, source: e._keySource,
              input: e._keyInput, clear: !!e._keyClear,
              hint: e._keyConfigured ? (e._keySource === 'stored' ? '已保存自定义密钥' : (e.embedApiKeyEnv ? e.embedApiKeyEnv + '（已配置）' : '已配置')) : '尚未检测到该来源的密钥',
              envPlaceholder: '例如 GLM_API_KEY / OPENAI_API_KEY（回环可留空）', disabled: busy,
              onMode: (m) => handleApiKeyMode('embed', m), onEnv: (v) => handleApiKeyEnv('embed', v),
              onInput: (v) => handleApiKeyInput('embed', v), onClear: () => handleApiKeyClear('embed'),
            })),
            h('div', { key: 'advbtn', style: { marginTop: 4 } }, h('button', {
              type: 'button', className: 'chimera-ms-link', 'aria-expanded': advEmbed ? 'true' : 'false', disabled: busy,
              onClick: () => setAdvEmbed(!advEmbed),
            }, (advEmbed ? '▾ ' : '▸ ') + '高级选项：自定义请求头 / 附加 JSON Body / 维度')),
            advEmbed ? h('div', { key: 'adv', className: 'chimera-ms-adv' }, [
              h(MsHeadersEditor, {
                key: 'h', rows: e.embedApiHeaders || [], disabled: busy,
                onChange: (rows) => updateSide('embed', { embedApiHeaders: rows }),
              }),
              h(MsField, { key: 'body', label: '附加 JSON Body（可选）', hint: '浅合并到 /embeddings 请求体，例如 {"encoding_format":"float"}' }, h('textarea', {
                className: 'chimera-ms-textarea', value: e._extraBodyText || '', disabled: busy, spellCheck: false,
                placeholder: '{ "encoding_format": "float" }', 'aria-label': '向量附加 JSON Body',
                onChange: (ev) => updateSide('embed', { _extraBodyText: ev.target.value }),
              })),
              h('div', { key: 'dims', className: 'chimera-ms-grid2', style: { marginTop: 10 } }, [
                h(MsField, { key: 'dim', label: '期望向量维度（可选）', hint: '留空则自动适应任意一致维度' }, h('input', {
                  className: 'chimera-ms-input', type: 'number', min: 1, max: 8192, step: 1,
                  value: e.embedApiDim === null || e.embedApiDim === undefined ? '' : e.embedApiDim, disabled: busy,
                  placeholder: '例如 1024', 'aria-label': '期望向量维度',
                  onChange: (ev) => updateSide('embed', { embedApiDim: ev.target.value === '' ? '' : Number(ev.target.value) }),
                })),
                h(MsField, { key: 'dims2', label: '请求 dimensions（可选）', hint: '部分模型支持降维，如 text-embedding-3-*' }, h('input', {
                  className: 'chimera-ms-input', type: 'number', min: 1, max: 8192, step: 1,
                  value: e.embedApiDimensions === null || e.embedApiDimensions === undefined ? '' : e.embedApiDimensions, disabled: busy,
                  placeholder: '留空不发送 dimensions', 'aria-label': '请求 dimensions',
                  onChange: (ev) => updateSide('embed', { embedApiDimensions: ev.target.value === '' ? '' : Number(ev.target.value) }),
                })),
              ]),
            ]) : null,
          ]);
        }
        const embedSection = h('section', { key: 'embed', className: 'chimera-ms-section', 'aria-label': '向量模型' }, [
          h('div', { key: 'head', className: 'chimera-ms-sec-head' }, [
            h('span', { key: 'n', className: 'chimera-ms-sec-num' }, '02'),
            h('div', { key: 'txt', style: { flex: 1, minWidth: 0 } }, [
              h('div', { key: 't', className: 'chimera-ms-sec-title' }, '向量模型（语义检索）'),
              h('div', { key: 'd', className: 'chimera-ms-sec-desc' }, '把问题和记忆转成向量，补足字面匹配找不到的同义表达；也可以完全关闭。'),
            ]),
            h('span', { key: 'cur', className: 'chimera-ms-tag' }, active.embed ? msActiveLabel(active.embed, snapshot) : '未配置'),
          ]),
          eSrcGrid,
          embedSourceBody,
        ]);

        const busyNow = busy || loading;
        const footer = h('div', { key: 'foot', className: 'chimera-ms-foot' }, [
          h('div', { key: 'status', className: 'chimera-ms-status', role: 'status', 'aria-live': 'polite' }, [
            notice ? h('div', { key: 'notice', className: notice.kind === 'ok' ? 'chimera-ms-ok' : (notice.kind === 'err' ? 'chimera-ms-err' : '') }, notice.text) : null,
            testResults ? h('div', { key: 'tests', className: 'chimera-ms-testline' }, [
              msTestStatus('判官', testResults.judge),
              msTestStatus('向量', testResults.embed),
            ]) : null,
            (!notice && !testResults) ? h('div', { key: 'hint' }, '界面设置保存在本机 _meta/model-settings.json，不改写 cordis.patch.yml；保存后无需重启。') : null,
          ]),
          h('div', { key: 'actions', className: 'chimera-ms-actions' }, [
            h('button', {
              key: 'reset', type: 'button', className: 'chimera-ms-btn text' + (resetArmed ? ' danger' : ''),
              disabled: busyNow, onClick: handleReset,
            }, resetting ? '恢复中…' : (resetArmed ? '确认恢复默认' : '恢复默认配置')),
            h('button', {
              key: 'test', type: 'button', className: 'chimera-ms-btn', disabled: busyNow,
              onClick: handleTest,
            }, testing ? '测试中…' : '测试连接'),
            h('button', {
              key: 'save', type: 'button', className: 'chimera-ms-btn primary', disabled: busyNow,
              onClick: handleSave,
            }, saving ? '保存中…' : '保存并立即生效'),
          ]),
        ]);

        const header = h('div', { key: 'head', className: 'chimera-ms-head' }, [
          h('div', { key: 'titles', style: { flex: 1, minWidth: 0 } }, [
            h('div', { key: 't', className: 'chimera-ms-title' }, '模型设置'),
            h('div', { key: 's', className: 'chimera-ms-sub' }, '判官决定哪些记忆值得注入；向量模型负责语义检索。两边可以独立选择来源。'),
          ]),
          !embedded ? h('button', {
            key: 'close', type: 'button', className: 'chimera-ms-close', 'aria-label': '关闭模型设置', title: '关闭',
            onClick: onClose, disabled: busyNow,
          }, '×') : null,
        ]);
        const inner = h(React.Fragment, null, [
          h('div', { key: 'top', className: 'chimera-ms-body' }, [
            h('div', { key: 'active', className: 'chimera-ms-detail', style: { marginBottom: 14 } }, [
              h('div', { key: 'aj', style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, '当前生效判官：' + msActiveLabel(active.judge, snapshot)),
              h('div', { key: 'ae', style: { marginTop: 2 } }, '当前生效向量：' + msActiveLabel(active.embed, snapshot)),
              snapshot.storage && snapshot.storage.hasOverrides
                ? h('div', { key: 'ov', style: { marginTop: 2 } }, '当前有界面保存的覆盖' + (snapshot.storage.updatedAt ? ' · 更新于 ' + String(snapshot.storage.updatedAt).slice(0, 19).replace('T', ' ') : '') + '（重置可回到配置文件默认）')
                : null,
              snapshot.storage && snapshot.storage.error ? h('div', { key: 'se', className: 'chimera-ms-err', style: { marginTop: 2 } }, snapshot.storage.error) : null,
            ]),
            judgeSection,
            embedSection,
          ]),
          footer,
        ]);
        content = h(React.Fragment, null, [header, inner]);
      }
      const withCss = h(React.Fragment, null, [h('style', { key: 'css' }, MS_CSS_TEXT), content]);
      if (embedded) {
        return h('div', { key: 'wrap', className: 'chimera-ms-embedded', 'data-chimera-model-settings': 'embedded' }, withCss);
      }
      return h('div', { key: 'overlay', className: 'chimera-ms-overlay' },
        h('div', { key: 'dialog', className: 'chimera-ms-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': '奇美拉记忆 · 模型设置', 'data-chimera-model-settings': 'modal', tabIndex: -1 }, withCss));
    }

    function ModelSettingsSection() {
      return h('div', { style: { padding: '18px 24px 32px', boxSizing: 'border-box', width: '100%' } },
        h(ModelSettingsPanel, { embedded: true }));
    }

    // ------------------------------------------------------------ registration
    return {
      inject: ['slots'],
      apply(ctx) {
        // turnTail：只保留 RecallPanel（ProjectTree 已彻底摘除）
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail', id: 'chimera-memory-recall', order: 45,
        }, RecallPanel));
        // A′：贴靠原生 session-panel 开关（原生 order -10），我们占 -9；纯图标 + 角标
        try {
          ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
            name: 'conversation.session.header.utilities', id: 'chimera-memory-entry', order: -9,
          }, MemoryEntry));
        } catch (e) { /* 旧宿主没有该 seat 时忽略 */ }
        // 记忆气泡：shell.overlay（z20）里一张独立卡片，定位在原生 Session 面板正下方；原生面板不被塞内容、不被滚。
        try {
          ctx.slots.inject('shell.overlay', () => ctx.slots.register({
            name: 'shell.overlay', id: 'chimera-memory-float', order: 96,
          }, MemoryFloat));
        } catch (e) { /* 旧宿主没有 shell.overlay 时忽略 */ }
        // 侧边栏会话行：按会话显示待审数，不打开会话也能看到（与宿主绿点并排共存，不替代绿点）。
        try {
          ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
            name: 'sidebar.session.row.trailing', id: 'chimera-memory-pending', order: 20,
          }, SessionPendingBadge));
        } catch (e) { /* 旧宿主没有该槽位时忽略 */ }
        // DSH 官方设置分区槽位（settings.section）：有该槽位时在「设置」里挂同一份模型设置页；
        // 旧宿主或未启用设置 UI 时忽略，记忆气泡里的「⚙ 模型设置」始终可用。
        try {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section', id: 'chimera-memory-models', order: 55, label: () => '奇美拉记忆 · 模型',
          }, ModelSettingsSection));
        } catch (e) { /* 旧宿主没有 settings.section 时忽略 */ }
      },
    };
  },
});
