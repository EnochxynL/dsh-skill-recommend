// v0.1.4: hero-only recommendation card backed by a prebuilt pool.
//
// Slot: conversation.input.dock — the only full-width slot that renders on the
// blank home (composer.dock needs an existing Session, hero.frame does not
// render there). It sits directly above the composer card.
//
// Lifecycle: this card helps write the FIRST prompt. It renders only while the
// Session is blank and no prompt has been attempted, and unmounts otherwise.
//
// Two controls, deliberately different in cost:
//   换一换 — move the selection cursor inside the existing pool. Milliseconds.
//   想一想 — drop the pool and rebuild it. May spend a model call, so it is the
//            only path that does.
window.__ModuleLoader__.load({
  id: '@local/dsh-skill-recommend',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ROUTE = '/skill-recommend/recommend'
    const POLL_MS = 3000
    const MAX_POLLS = 24

    /** Whether this card still has a job: a blank Session with no prompt sent. */
    function shouldShow(session) {
      if (!session || typeof session !== 'object') return false
      if (session.blank !== true) return false
      if (session.promptAttempted === true) return false
      if (session.running === true) return false
      return true
    }

    function Row({ item, index, hovered, setHovered, onPick, onDismiss, onSave }) {
      const active = hovered === index
      return h('button', {
        type: 'button',
        onClick: () => onPick(item),
        onMouseEnter: () => setHovered(index),
        onMouseLeave: () => setHovered(null),
        title: (item.reason || '') + (item.needs ? '\n需要：' + item.needs : ''),
        style: {
          display: 'flex',
          alignItems: 'baseline',
          gap: '8px',
          width: '100%',
          textAlign: 'left',
          padding: '6px 10px',
          border: 'none',
          borderRadius: '8px',
          background: active ? 'var(--dsw-alias-bg-secondary, rgba(127,127,127,0.12))' : 'transparent',
          color: 'var(--dsw-alias-text-primary, inherit)',
          cursor: 'pointer',
          font: 'inherit',
          fontSize: '13px',
          lineHeight: '20px',
        },
      },
        h('span', {
          style: {
            flex: 'none',
            fontSize: '11px',
            padding: '1px 6px',
            borderRadius: '4px',
            background: 'var(--dsw-alias-bg-tertiary, rgba(127,127,127,0.16))',
            color: 'var(--dsw-alias-text-secondary, inherit)',
          },
        }, item.skill || 'skill'),
        h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, item.title),
        active && typeof onDismiss === 'function'
          ? h('span', {
            role: 'button',
            title: '存起来',
            onClick: (event) => { event.stopPropagation(); if (typeof onSave === 'function') onSave(item) },
            style: { flex: 'none', fontSize: '11px', opacity: 0.6, padding: '0 4px', cursor: 'pointer' },
          }, '存起来')
          : null,
        active && typeof onDismiss === 'function'
          ? h('span', {
            role: 'button',
            title: '不感兴趣',
            onClick: (event) => { event.stopPropagation(); onDismiss(item) },
            style: { flex: 'none', fontSize: '11px', opacity: 0.6, padding: '0 4px', cursor: 'pointer' },
          }, '不感兴趣')
          : null,
      )
    }

    function Action({ label, busyLabel, busy, onClick, title }) {
      return h('button', {
        type: 'button',
        onClick,
        disabled: busy,
        title,
        style: {
          border: 'none',
          background: 'transparent',
          color: 'inherit',
          cursor: busy ? 'default' : 'pointer',
          font: 'inherit',
          fontSize: '11px',
          opacity: busy ? 0.5 : 1,
          padding: '0 4px',
        },
      }, busy ? busyLabel : label)
    }

    function SuggestCard(props) {
      const actions = props && props.inputActions
      const session = props && props.session
      const sessionId = props && props.sessionId
      const visible = shouldShow(session)

      const [hovered, setHovered] = React.useState(null)
      const [state, setState] = React.useState({ phase: 'idle', data: null })
      const [busy, setBusy] = React.useState(false)
      // Last payload that actually rendered rows, so a failed rebuild can fall back.
      const lastGood = React.useRef(null)

      const query = React.useCallback((extra) => {
        const parts = []
        if (sessionId) parts.push('session=' + encodeURIComponent(sessionId))
        if (extra) parts.push(extra)
        return parts.length ? '?' + parts.join('&') : ''
      }, [sessionId])

      /** Poll until the host reports a decision, then settle. */
      const poll = React.useCallback(async (extra, isCancelled) => {
        for (let i = 0; i < MAX_POLLS; i += 1) {
          if (isCancelled()) return
          try {
            const res = await fetch(ROUTE + query(extra), { headers: { accept: 'application/json' } })
            const body = await res.json()
            if (body && body.ready === true) {
              if (body.silent !== true && Array.isArray(body.recommendations) && body.recommendations.length > 0) {
                lastGood.current = body
              }
              setState({ phase: 'ready', data: body })
              return
            }
            if (body && body.terminal === true) { setState({ phase: 'failed', data: null }); return }
            setState({ phase: 'pending', data: null })
          } catch (error) {
            setState({ phase: 'pending', data: null })
          }
          await new Promise((resolve) => setTimeout(resolve, POLL_MS))
        }
        if (!isCancelled()) setState({ phase: 'timeout', data: null })
      }, [query])

      React.useEffect(() => {
        if (!visible) return undefined
        let cancelled = false
        setState({ phase: 'pending', data: null })
        void poll('', () => cancelled)
        return () => { cancelled = true }
      }, [visible, poll])

      /** Reshuffle inside the pool: one cheap request, no model call. */
      const reshuffle = React.useCallback(async () => {
        if (busy) return
        setBusy(true)
        try {
          const next = (state.data && typeof state.data.offset === 'number' ? state.data.offset : 0) + 1
          const res = await fetch(ROUTE + query('cursor=' + String(next)), { headers: { accept: 'application/json' } })
          const body = await res.json()
          // A shuffle may only ever replace rows with other rows. If the host
          // answers "pending", "silent" or an error, keep what is on screen:
          // pressing 换一换 must never make the card vanish.
          const hasRows = body && body.ready === true && body.silent !== true
            && Array.isArray(body.recommendations) && body.recommendations.length > 0
          if (hasRows) setState({ phase: 'ready', data: body })
        } catch (error) {
          // Same rule on a network failure.
        } finally {
          setBusy(false)
        }
      }, [busy, query, state.data])

      /** Think again: drop the pool and let the host rebuild it. */
      const rethink = React.useCallback(async () => {
        if (busy) return
        const previous = lastGood.current
        setBusy(true)
        setState({ phase: 'pending', data: null })
        let cancelled = false
        try {
          await fetch(ROUTE + query('rebuild=1'), { headers: { accept: 'application/json' } })
          await poll('', () => cancelled)
        } finally {
          cancelled = true
          setBusy(false)
          // A rebuild that fails or times out leaves the old rows rather than an
          // empty card; the user asked for new suggestions, not for a blank page.
          setState((prev) => (prev.phase === 'ready' ? prev : (previous === null ? prev : { phase: 'ready', data: previous })))
        }
      }, [busy, poll, query])

      if (!visible) return null
      if (state.phase === 'empty' || state.phase === 'timeout' || state.phase === 'failed') return null
      if (state.phase === 'ready' && state.data && state.data.silent) return null

      const rows = state.phase === 'ready' && state.data ? state.data.recommendations.slice(0, 3) : []

      const feedback = (item, action) => {
        if (!item || typeof item.id !== 'string') return
        void fetch('/skill-recommend/feedback', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: item.id, action, topics: [item.skill].filter(Boolean) }),
        }).catch(() => {})
      }

      const saveItem = (item) => {
        if (!item || typeof item.id !== 'string') return
        void fetch('/skill-recommend/library', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: item.id }),
        }).then(() => {
          setState((prev) => (prev.data === null ? prev : { ...prev, data: { ...prev.data, saved: (prev.data.saved || 0) + 1 } }))
        }).catch(() => {})
      }

      const answerProbe = (probe, answer) => {
        if (!probe || typeof probe.topic !== 'string') return
        void fetch('/skill-recommend/probe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ topic: probe.topic, answer }),
        }).then(() => {
          setState((prev) => (prev.data === null ? prev : { ...prev, data: { ...prev.data, probe: null } }))
        }).catch(() => {})
      }

      const pick = (item) => {
        feedback(item, 'accept')
        if (actions && typeof actions.setDraft === 'function') actions.setDraft(item.prompt)
      }

      return h('div', {
        style: {
          width: '100%',
          maxWidth: 'var(--dsh-composer-card-max-width, 720px)',
          margin: '0 auto 6px',
          boxSizing: 'border-box',
        },
      },
        h('div', {
          style: {
            border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,0.22))',
            borderRadius: '12px',
            padding: '6px',
            background: 'var(--dsw-alias-bg-primary, transparent)',
          },
        },
          h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '2px 8px 4px',
              fontSize: '11px',
              color: 'var(--dsw-alias-text-secondary, inherit)',
              opacity: 0.85,
            },
          },
            h('span', null, state.phase === 'ready' ? '今天可以做' : '今天可以做 · 正在挑选…'),
            state.phase === 'ready'
              ? h('span', { style: { display: 'flex', gap: '6px' } },
                h(Action, {
                  label: '换一换',
                  busyLabel: '换一换…',
                  busy,
                  onClick: () => { void reshuffle() },
                  title: '从同一批候选里换一组，不重新生成',
                }),
                h(Action, {
                  label: '想一想',
                  busyLabel: '在想…',
                  busy,
                  onClick: () => { void rethink() },
                  title: '重新生成候选（可能调用一次模型）',
                }),
              )
              : null,
          ),
          state.phase === 'ready' && state.data && state.data.probe
            ? h('div', {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                padding: '4px 10px 8px',
                fontSize: '12px',
                color: 'var(--dsw-alias-text-secondary, inherit)',
                borderBottom: '1px dashed var(--dsw-alias-border-subtle, rgba(127,127,127,0.18))',
                marginBottom: '4px',
              },
            },
              h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, state.data.probe.question),
              ['confirm', 'reject', 'defer'].map((answer) => h('button', {
                key: answer,
                type: 'button',
                onClick: () => answerProbe(state.data.probe, answer),
                style: {
                  border: 'none',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                  font: 'inherit',
                  fontSize: '12px',
                  padding: '0 4px',
                  opacity: 0.85,
                },
              }, answer === 'confirm' ? '要' : answer === 'reject' ? '不要' : '以后再说')),
            )
            : null,
          rows.map((item, i) => h(Row, {
            key: (item.skill || '') + '|' + item.title,
            item,
            index: i,
            hovered,
            setHovered: (value) => setHovered(value),
            onPick: pick,
            onDismiss: (item) => feedback(item, 'dismiss'),
            onSave: saveItem,
          })),
        ),
      )
    }

    const CONFIG_ROUTE = '/skill-recommend/config'

    /** One labelled row in the settings form. */
    function Field({ label, hint, children }) {
      return h('label', {
        style: {
          display: 'grid',
          gridTemplateColumns: '150px 1fr',
          alignItems: 'center',
          gap: '12px',
          padding: '10px 0',
          borderBottom: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,0.18))',
        },
      },
        h('span', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
          h('span', { style: { fontSize: '13px' } }, label),
          hint ? h('span', {
            style: { fontSize: '11px', opacity: 0.65, lineHeight: '15px' },
          }, hint) : null,
        ),
        children,
      )
    }

    const SELECT_STYLE = {
      width: '100%',
      maxWidth: '260px',
      padding: '6px 8px',
      borderRadius: '8px',
      border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,0.3))',
      background: 'var(--dsw-alias-bg-secondary, transparent)',
      color: 'inherit',
      font: 'inherit',
      fontSize: '13px',
    }

    /**
     * Settings section: the four backend switches.
     *
     * Writes go through the host's config editor, which restarts the plugin so
     * `apply` rebuilds its state. Because the restart can race the request, the
     * form re-reads the effective config a moment after saving instead of
     * trusting the reply.
     */
    function SettingsSection() {
      const [state, setState] = React.useState({ phase: 'loading', config: null, writable: false, note: '' })
      const [saved, setSaved] = React.useState([])

      const load = React.useCallback(async () => {
        try {
          const res = await fetch(CONFIG_ROUTE, { headers: { accept: 'application/json' } })
          const body = await res.json()
          setState({ phase: 'ready', config: body.config || null, writable: body.writable === true, note: '' })
        } catch (error) {
          setState({ phase: 'error', config: null, writable: false, note: '读取配置失败' })
        }
      }, [])

      const loadSaved = React.useCallback(async () => {
        try {
          const res = await fetch('/skill-recommend/library', { headers: { accept: 'application/json' } })
          const body = await res.json()
          setSaved(Array.isArray(body.items) ? body.items : [])
        } catch (error) {
          setSaved([])
        }
      }, [])

      React.useEffect(() => { void load() }, [load])
      React.useEffect(() => { void loadSaved() }, [loadSaved])

      const dropSaved = React.useCallback(async (id) => {
        try {
          await fetch('/skill-recommend/library', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id, remove: true }),
          })
        } catch (error) {
          // Leave the row in place; the next load will show the truth.
        }
        void loadSaved()
      }, [loadSaved])

      const save = React.useCallback(async (field, value) => {
        setState((prev) => ({ ...prev, note: '保存中…' }))
        try {
          const res = await fetch(CONFIG_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ field, value }),
          })
          const body = await res.json()
          if (!body.ok) {
            setState((prev) => ({ ...prev, note: '保存失败：' + String(body.error || '未知原因') }))
            return
          }
          // The plugin restarts to apply the change; read back what took effect.
          await new Promise((resolve) => setTimeout(resolve, 1400))
          const after = await fetch(CONFIG_ROUTE, { headers: { accept: 'application/json' } })
          const data = await after.json()
          const applied = data.config && data.config[field] === value
          setState({
            phase: 'ready',
            config: data.config || null,
            writable: data.writable === true,
            note: applied ? '已生效' : '已保存，但未生效——可能被更高层配置覆盖',
          })
        } catch (error) {
          setState((prev) => ({ ...prev, note: '保存失败：网络错误' }))
        }
      }, [])

      if (state.phase === 'loading') {
        return h('div', { style: { padding: '16px 0', fontSize: '13px', opacity: 0.7 } }, '正在读取配置…')
      }
      if (state.phase === 'error') {
        return h('div', { style: { padding: '16px 0', fontSize: '13px', opacity: 0.8 } }, state.note)
      }

      const config = state.config || {}
      const disabled = !state.writable

      return h('div', { style: { maxWidth: '720px' } },
        h('div', {
          style: { fontSize: '12px', opacity: 0.7, lineHeight: '18px', paddingBottom: '4px' },
        }, '这些开关决定推荐卡片的生成方式。改动会重启插件并丢弃已建好的候选池，下次打开空白对话时按新配置重建。'),
        h(Field, { label: '生成候选', hint: 'rules 不调用模型；llm 每次建池调用一次' },
          h('select', {
            value: config.polish || 'rules',
            disabled,
            onChange: (event) => { void save('polish', event.target.value) },
            style: SELECT_STYLE,
          },
            h('option', { value: 'rules' }, 'rules'),
            h('option', { value: 'llm' }, 'llm'),
          ),
        ),
        h(Field, { label: '独立打分', hint: '与生成分开的第二次调用，用来挑掉不合格的任务' },
          h('select', {
            value: config.judge || 'rules',
            disabled,
            onChange: (event) => { void save('judge', event.target.value) },
            style: SELECT_STYLE,
          },
            h('option', { value: 'rules' }, 'rules'),
            h('option', { value: 'llm' }, 'llm'),
          ),
        ),
        h(Field, { label: '分族方式', hint: 'lexical 零依赖；embed 需要下载模型' },
          h('select', {
            value: config.cluster || 'lexical',
            disabled,
            onChange: (event) => { void save('cluster', event.target.value) },
            style: SELECT_STYLE,
          },
            h('option', { value: 'lexical' }, 'lexical'),
            h('option', { value: 'embed' }, 'embed'),
          ),
        ),
        h(Field, { label: '嵌入模型', hint: '仅当分族方式为 embed 时使用' },
          h('input', {
            type: 'text',
            defaultValue: config.embedModel || '',
            disabled,
            onBlur: (event) => {
              const next = event.target.value.trim()
              if (next.length > 0 && next !== config.embedModel) void save('embedModel', next)
            },
            style: { ...SELECT_STYLE, maxWidth: '360px' },
          }),
        ),
        h('div', {
          style: { paddingTop: '16px', fontSize: '12px', opacity: 0.7 },
        }, saved.length === 0 ? '内容库为空：在卡片上把一条建议「存起来」，它会出现在这里。' : '内容库（' + saved.length + ' 件）'),
        saved.map((item) => h('div', {
          key: item.id,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '6px 0',
            borderBottom: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,0.12))',
            fontSize: '12px',
          },
        },
          h('span', { style: { flex: 'none', opacity: 0.6 } }, item.provider || ''),
          h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, item.title),
          h('button', {
            type: 'button',
            onClick: () => { void dropSaved(item.id) },
            style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', fontSize: '11px', opacity: 0.6 },
          }, '删除'),
        )),
        h('div', {
          style: { paddingTop: '10px', fontSize: '12px', minHeight: '18px', opacity: 0.75 },
        },
          state.note || (disabled ? '当前 profile 不允许写入配置' : ''),
        ),
      )
    }

    /** Small icon shown beside the section in the settings list. */
    function SettingsIcon(props) {
      const size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 16
      return h('span', {
        style: { display: 'inline-flex', width: size + 'px', height: size + 'px', alignItems: 'center', justifyContent: 'center' },
        dangerouslySetInnerHTML: {
          __html: '<svg viewBox="0 0 16 16" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.2l1.1 1.9 2.2.5 1.4-1.4 1.2 1.2-1.4 1.4.5 2.2 1.9 1.1-1.9 1.1-.5 2.2 1.4 1.4-1.2 1.2-1.4-1.4-2.2.5L8 15.8l-1.1-1.9-2.2-.5-1.4 1.4-1.2-1.2 1.4-1.4-.5-2.2L1.1 8.9 3 7.8l.5-2.2L2.1 4.2l1.2-1.2 1.4 1.4 2.2-.5z"/></svg>',
        },
      })
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
          { name: 'conversation.input.dock', id: 'ss-suggest', order: 50, label: 'Skill suggestions' },
          SuggestCard,
        ))
        ctx.slots.inject('settings.section', () => ctx.slots.register(
          {
            name: 'settings.section',
            id: 'dsh-skill-recommend',
            order: 240,
            label: () => '技能推荐',
            inject: () => ({}),
          },
          SettingsSection,
        ))
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register(
          {
            name: 'settings.section.icon',
            id: 'dsh-skill-recommend',
            order: 240,
            inject: () => ({}),
          },
          SettingsIcon,
        ))
      },
    }
  },
})
