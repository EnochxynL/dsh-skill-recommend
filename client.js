// v0.1.0 preview: a full-width recommendation strip above the composer.
//
// Slot choice (verified by experiment on the web/rescue profile, blank home):
//   conversation.composer.dock  → absent until a Session exists ("below the composer").
//   conversation.input.dock     → present on the blank home, full width, directly above the
//                                 composer card. Chosen because it allocates space and needs
//                                 no overlay positioning.
//
// Mock data for now; ctx.skills + candidate generation + judge come next.
window.__ModuleLoader__.load({
  id: '@local/dsh-skill-suggest',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const SUGGESTIONS = [
      {
        skill: 'beautiful-article',
        title: '把一份现成文章做成可离线分享的网页长文',
        prompt: '把这份材料做成单文件 HTML 长文，可离线打开和分享。',
      },
      {
        skill: 'ppt-master',
        title: '生成一份可编辑的 PPTX',
        prompt: '帮我做一份可编辑的 PPTX，先建 Brand/Style 工作区。',
      },
      {
        skill: 'fy-code-animation',
        title: '把一段中文文案做成语义分镜 + 代码动画',
        prompt: '把这段中文文案做成语义分镜和代码动画，先出任务卡。',
      },
    ];

    function useHovered() {
      const [hovered, setHovered] = React.useState(null);
      return [hovered, setHovered];
    }

    function Row({ item, index, hovered, setHovered, onPick }) {
      const active = hovered === index;
      return h('button', {
        type: 'button',
        onClick: () => onPick(item),
        onMouseEnter: () => setHovered(index),
        onMouseLeave: () => setHovered(null),
        title: item.prompt,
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
            opacity: 0.9,
          },
        }, item.skill),
        h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, item.title),
      );
    }

    function SuggestStrip(props) {
      const actions = props && props.inputActions;
      const [hovered, setHovered] = useHovered();

      const pick = (item) => {
        if (actions && typeof actions.setDraft === 'function') {
          actions.setDraft(item.prompt);
        }
      };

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
            opacity: 0.75,
          },
        }, '今天可以做'),
        SUGGESTIONS.map((item, i) => h(Row, {
          key: item.skill,
          item, index: i, hovered, setHovered,
          onPick: pick,
        })),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
          { name: 'conversation.input.dock', id: 'ss-suggest', order: 50, label: 'Skill suggestions' },
          SuggestStrip,
        ));
      },
    };
  },
});
