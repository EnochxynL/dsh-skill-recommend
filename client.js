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

    function Row({ item, index, hovered, setHovered, onPick }) {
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

      const pick = (item) => {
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
          rows.map((item, i) => h(Row, {
            key: (item.skill || '') + '|' + item.title,
            item,
            index: i,
            hovered,
            setHovered: (value) => setHovered(value),
            onPick: pick,
          })),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
          { name: 'conversation.input.dock', id: 'ss-suggest', order: 50, label: 'Skill suggestions' },
          SuggestCard,
        ))
      },
    }
  },
})
