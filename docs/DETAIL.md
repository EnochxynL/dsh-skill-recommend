# 技能推荐（Skill suggestions）

在空白会话页推荐「今天可以做的事」，点一下把指令填进输入框。**只在写第一句话之前出现**，对话一开始就消失。

## 它做什么

读取本 Harness 已发现的 skill（DSH 原生注册表，不扫盘），列出少量可用能力，点击填入输入框。不自动发送。

## 生命周期

只在同时满足以下条件时渲染，否则整个组件卸载：

- `session.blank === true`
- `session.promptAttempted !== true`
- `session.running !== true`

即：空白会话、尚未提交、没有在跑。对话开始后卡片消失，不再占用任何空间。

每个空白会话读取一次目录；新开空白会话会重新读取。

## 数据来源

`GET /skill-suggest/skills` —— 宿主侧从 `ctx.skills` 读取：

- 用 agent 当 `scope`、`cwd` 取自 `ctx.workingDirectory.ensure()`，这是唯一能看到完整 skill 集的读法（`skill-filesystem` 按 agent preset 分层挂载）
- 过滤掉 `disable-model-invocation` 的 skill：模型看不见它，推荐也不该推它
- 附带注入一份到 `globalThis.__SKILL_SUGGEST_CATALOG__` 作为首屏回退

## 插槽与位置

用 `conversation.input.dock`：空白首页可用的唯一全宽顺序流插槽，位于**输入框正上方**。

实测其他候选：

| 插槽 | 空白首页渲染 | 说明 |
|---|---|---|
| `conversation.input.dock` | 是 | 输入框上方，全宽 |
| `conversation.hero.options` | 是 | New Session 行右端，空间小 |
| `shell.overlay` | 是 | 页面顶部浮层，需绝对定位 |
| `conversation.composer.dock` | 否 | 需要已存在的会话（即输入框下方不可用于空白页） |
| `conversation.hero.frame` | 否 | HOC，包裹滚动体；两端都不是目标位置 |

**已知限制**：DSH 没有提供「标题」与「工作区/模式行」之间的插槽，因此卡片无法放在
「Into the Unknown」下方、「工作区行」上方；当前位置是输入框正上方。hero 区可用的
插槽只有 `brand.mark`（标题前）、`workspace`、`agentPreset`、`options`（行内右端）。

## 宽度

dock 行本身是全宽的，卡片因此用 `max-width: var(--dsh-composer-card-max-width, 720px)`
居中，与输入框对齐，避免拉伸到窗口边缘和压住相邻行。

## 当前状态（0.1.1）

推荐内容是**直接列出前 3 个可用 skill**，尚未做候选生成与排序。

待做：簇约束的候选生成、judge 独立评分、确定性选择器。
