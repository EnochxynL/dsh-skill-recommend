// v0.1.0 preview: a full-width recommendation strip above the composer.
//
// Slot choice (verified by experiment on a web profile, blank home):
//   conversation.composer.dock  → absent until a Session exists ("below the composer").
//   conversation.hero.frame     → does not render on the blank home at all.
//   conversation.input.dock     → present, full width, directly above the composer card.
//                                 Chosen: it allocates space, needs no overlay positioning.
//
// Data: the host publishes the model-visible skill catalogue as
// `globalThis.__SKILL_SUGGEST_CATALOG__` through `webserver/index-inject`.
// Candidate generation and ranking are not wired yet, so this lists the first
// few skills directly to prove the registry path end to end.
window.__ModuleLoader__.load({
  id: '@local/dsh-skill-suggest',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const MAX_ROWS = 3

    function readCatalogue() {
      const c = globalThis.__SKILL_SUGGEST_CATALOG__
      if (!c || !Array.isArray(c.skills)) return null
      return c
    }

    /** First sentence of a description, trimmed for a one-line row. */
    function summarize(text, limit) {
      if (typeof text !== 'string' || text.length === 0) return ''
      const cut = text.split(/[。.!?！？\n]/)[0] || text
      return cut.length > limit ? cut.slice(0, limit - 1) + '…' : cut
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

    function SuggestStrip(props) {
      const actions = props && props.inputActions
      const [hovered, setHovered] = React.useState(null)
      const catalogue = readCatalogue()

      if (!catalogue) {
        return h('div', {
          style: {
            padding: '6px 10px',
            marginBottom: '6px',
            fontSize: '12px',
            color: 'var(--dsw-alias-text-secondary, inherit)',
            border: '1px dashed var(--dsw-alias-border-subtle, rgba(127,127,127,0.3))',
            borderRadius: '10px',
          },
        }, 'skill-suggest: 未能读取 skill 目录')
      }

      const rows = catalogue.skills.slice(0, MAX_ROWS)
      const pick = (item) => {
        if (actions && typeof actions.setDraft === 'function') {
          actions.setDraft('用 ' + item.name + ' 这个 skill 帮我做一件事：')
        }
      }

      return h('div', {
        style: {
          border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,0.22))',
          borderRadius: '12px',
          padding: '6px',
          marginBottom: '6px',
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
        }, '今天可以做 · 共 ' + String(catalogue.visible) + '/' + String(catalogue.total) + ' 个可见 skill'
          + (catalogue.complete ? '' : '（发现不完整）')),
        rows.map((item, i) => h(Row, {
          key: item.name, item, index: i, hovered,
          setHovered: (value) => setHovered(value),
          onPick: pick,
        })),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
          { name: 'conversation.input.dock', id: 'ss-suggest', order: 50, label: 'Skill suggestions' },
          SuggestStrip,
        ))
      },
    }
  },
})
