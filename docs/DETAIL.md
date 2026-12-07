# 技能推荐（Skill suggestions）

在输入框上方推荐「今天可以做的事」，点一下把指令填进输入框。

## 它做什么

读取本 Harness 已发现的 skill，生成候选任务，挑出少量推荐显示在输入框附近。点击某条 → 填入输入框（不自动发送）。

## 当前状态（0.1.0 开发中）

已完成：插槽定位、卡片渲染、点击填入（数据是 mock）。
待做：接 `ctx.skills` 取真实 skill、候选生成、judge 过滤、确定性选择器。

## 插槽选择（实测结论）

在 web profile 的空白首页实测了四个候选插槽：

| 插槽 | 空白首页是否渲染 | 位置 |
|---|---|---|
| `conversation.input.dock` | **是** | 全宽，输入框正上方 |
| `conversation.hero.options` | 是 | 右对齐，New Session 行 |
| `shell.overlay` | 是 | 页面顶部浮层 |
| `conversation.composer.dock` | **否**（需已存在的会话） | 输入框下方 |
| `conversation.hero.frame` | **否** | — |

选用 `conversation.input.dock`：它是唯一「全宽 + 输入框旁 + 空白首页可用」的顺序流插槽，不需要浮层定位。

代价：显示在输入框**上方**而非下方。若必须显示在下方，只能改用 `conversation.composer.dock` 并用绝对定位（`position:absolute; top:100%`）贴到输入卡下沿——但该插槽在空白首页不渲染，因此会失去首页显示。

## 已知限制

- 推荐文案目前硬编码为中文，未接入 Client locale 服务。
- 空白首页与已有会话可能落在不同插槽，未做统一。
