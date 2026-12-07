// v0.1.1: hero-only recommendation card.
//
// Slot: conversation.input.dock — the only full-width slot that renders on the
// blank home (composer.dock needs an existing Session, hero.frame does not
// render there). It sits directly above the composer card.
//
// Lifecycle: this card exists to help write the FIRST prompt. It renders only
// while the Session is blank and the user has not submitted yet, and unmounts
// once that is no longer true, so it never competes with a running
// conversation. One read per blank Session; a new blank Session reads again.
//
// Width: the dock row spans the window, so the card is centred at the
// composer's own max width instead of stretching to the edges.
window.__ModuleLoader__.load({
  id: '@local/dsh-skill-suggest',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ROUTE = '/skill-suggest/skills'
    const MAX_ROWS = 3

    /** First sentence of a description, trimmed for a one-line row. */
    function summarize(text, limit) {
      if (typeof text !== 'string' || text.length === 0) return ''
      const cut = text.split(/[。.!?！？\n]/)[0] || text
      return cut.length > limit ? cut.slice(0, limit - 1) + '…' : cut
    }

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
        title: item.description || '',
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
        }, item.name),
        h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, summarize(item.description, 46)),
      )
    }

    function SuggestCard(props) {
      const actions = props && props.inputActions
      const session = props && props.session
      const visible = shouldShow(session)
      const sessionId = props && props.sessionId

      const [hovered, setHovered] = React.useState(null)
      const [data, setData] = React.useState(null)

      React.useEffect(() => {
        if (!visible) return undefined
        let cancelled = false
        void (async () => {
          try {
            const res = await fetch(ROUTE, { headers: { accept: 'application/json' } })
            if (!res.ok) return
            const body = await res.json()
            if (!cancelled && Array.isArray(body.skills)) setData(body)
          } catch (error) {
            // A failed read simply leaves the card out; it must never block the composer.
          }
        })()
        return () => { cancelled = true }
      }, [visible, sessionId])

      // Unmount the whole thing once the conversation starts.
      if (!visible) return null
      if (data === null || data.skills.length === 0) return null

      const rows = data.skills.slice(0, MAX_ROWS)
      const pick = (item) => {
        if (actions && typeof actions.setDraft === 'function') {
          actions.setDraft('用 ' + item.name + ' 这个 skill 帮我做一件事：')
        }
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
              fontSize: '11px',
              padding: '2px 10px 4px',
              color: 'var(--dsw-alias-text-secondary, inherit)',
              opacity: 0.8,
            },
          }, '今天可以做 · ' + String(data.visible) + ' 个可用 skill'),
          rows.map((item, i) => h(Row, {
            key: item.name,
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
