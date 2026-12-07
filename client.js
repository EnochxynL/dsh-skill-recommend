// v0.1.3: hero-only recommendation card backed by a prebuilt pool.
//
// Slot: conversation.input.dock — the only full-width slot that renders on the
// blank home (composer.dock needs an existing Session, hero.frame does not
// render there). It sits directly above the composer card.
//
// Lifecycle: this card helps write the FIRST prompt. It renders only while the
// Session is blank and no prompt has been attempted, and unmounts otherwise.
//
// Data: the host builds a pool once per catalogue and cheaply selects rows from
// it, so "换一换" is a reshuffle rather than a regeneration — one request, no
// model call, no waiting.
window.__ModuleLoader__.load({
  id: '@local/dsh-skill-suggest',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ROUTE = '/skill-suggest/recommend'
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

    function SuggestCard(props) {
      const actions = props && props.inputActions
      const session = props && props.session
      const sessionId = props && props.sessionId
      const visible = shouldShow(session)

      const [hovered, setHovered] = React.useState(null)
      const [state, setState] = React.useState({ phase: 'idle', data: null })
      const [busy, setBusy] = React.useState(false)

      const query = React.useCallback((extra) => {
        const parts = []
        if (sessionId) parts.push('session=' + encodeURIComponent(sessionId))
        if (extra) parts.push(extra)
        return parts.length ? '?' + parts.join('&') : ''
      }, [sessionId])

      React.useEffect(() => {
        if (!visible) return undefined
        let cancelled = false
        let timer = null
        let polls = 0

        const tick = async () => {
          polls += 1
          try {
            const res = await fetch(ROUTE + query(), { headers: { accept: 'application/json' } })
            if (cancelled) return
            const body = await res.json()
            if (body && body.ready === true) {
              setState({ phase: 'ready', data: body })
              return
            }
            // A terminal failure must stop the poll loop: retrying a 402 or a
            // malformed answer every three seconds helps nobody.
            if (body && body.terminal === true) {
              setState({ phase: 'failed', data: null })
              return
            }
            setState({ phase: 'pending', data: null })
          } catch (error) {
            if (cancelled) return
            setState({ phase: 'pending', data: null })
          }
          if (!cancelled && polls < MAX_POLLS) timer = setTimeout(tick, POLL_MS)
          else if (!cancelled) setState({ phase: 'timeout', data: null })
        }

        setState({ phase: 'pending', data: null })
        void tick()
        return () => { cancelled = true; if (timer) clearTimeout(timer) }
      }, [visible, query])

      // Reshuffle from the pool: the host already has the candidates, so this
      // is one cheap request rather than another generation.
      const shuffle = React.useCallback(async () => {
        if (busy) return
        setBusy(true)
        try {
          const res = await fetch(ROUTE + query('shuffle=1'), { headers: { accept: 'application/json' } })
          const body = await res.json()
          if (body && body.ready === true) setState({ phase: 'ready', data: body })
          else if (body && body.terminal === true) setState({ phase: 'failed', data: null })
        } catch (error) {
          // Keep the current rows; a failed reshuffle should not empty the card.
        } finally {
          setBusy(false)
        }
      }, [busy, query])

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
              padding: '2px 10px 4px',
              fontSize: '11px',
              color: 'var(--dsw-alias-text-secondary, inherit)',
              opacity: 0.85,
            },
          },
            h('span', null, state.phase === 'ready' ? '今天可以做' : '今天可以做 · 正在挑选…'),
            state.phase === 'ready'
              ? h('button', {
                type: 'button',
                onClick: () => { void shuffle() },
                disabled: busy,
                title: '从同一批候选里换一组，不重新生成',
                style: {
                  border: 'none',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: busy ? 'default' : 'pointer',
                  font: 'inherit',
                  opacity: busy ? 0.5 : 1,
                  padding: '0 2px',
                },
              }, busy ? '换一换…' : '换一换')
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
