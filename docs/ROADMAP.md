# Roadmap

版本号是用户划定的阶段，不是发布承诺。每条都写明「为什么现在没做」。

## 0.1.x — 先把 skill 链路做扎实

- [x] **抽出语义层（三个功能一条缝，四档后端）** —— 已完成 R0（纯规则）与 R3（受限辅助调用），
  按 polish / judge 分别可选；R1（CPU 语义模型）、R2（本地 LLM 端点）待做
  见 [DESIGN-semantic-layer.md](DESIGN-semantic-layer.md)。分族 / 润色 / 自评价共用一个
  `SemanticBackend` 接口；后端从纯规则、CPU 语义模型、CPU 本地 LLM 到受限辅助调用可换。
  三者失败代价不对称，应分别选档，不是一档全包。

已完成：原生注册表读取、dmi 过滤、候选生成、独立 judge、确定性挑选、空白会话生命周期。

- [ ] **性能调研**（用户：性能不是功能缺陷，另行调研）
  现状：202 个 skill、菜单 45 行、18 条候选时，LLM #1 约 21–26 s、LLM #2 约 18–20 s，
  合计 41–44 s；非 LLM 部分 < 100 ms。候选方案见 `docs/DETAIL.md` 的「延迟」一节。
- [ ] **分族算法改进**
  现状是「名字第一个连字符之前」，属于前缀启发式。它把 `building-simulink-models`
  和 `authoring-simulink-inputs` 拆成两族，反而削弱了跨族多样性。
  可选：用 LLM #1 输出的 `cluster` 字段做硬约束（零额外成本）；或读 `manifest.yaml`
  的 `toolkit` / `required-products`（更准，但要绕开注册表自己扫盘）。
  注：SKILL.md 里 **没有** `tags` / `category` 字段，201 个 MATLAB skill 实测为 0，标签方案不可用。

## 0.1.2 — judge 可换模型

- [ ] **自定义 model provider 给 judge 用**
  现在 judge 与生成共用部署默认模型（`ctx.agentDefaultModel`）。目标：让 judge 走本地小模型
  或免费 API，降低延迟与成本，也提高独立性（不同模型才有真正的第二意见）。
  机制已具备：`ctx.llm.stream({ provider, model, ... })` 接受任意已注册路由；
  需要新增插件 `Config`（provider / model / 回退策略）并在 UI 里可选。

## 0.2.0 — 接入素材源（依赖记忆系统）

- [ ] **「你手上有素材」作为推荐输入**
  用户明确：这应该在 0.2.0，因为可以借用现有记忆系统，而记忆插件各式各样、联动选择很多。
  现状缺口：judge 明确被告知「不知道用户手上有什么文件/数据/时间」，所以推荐普遍
  停在「需要你有某个模型文件」。补上这一层，13 条 `maybe` 才能真正分层。
- [ ] **记忆作为推荐源**
  本阶段之外。0.1.x 只做纯 skill 推荐。

## UI

- [ ] **把卡片放到 hero 标题与工作区行之间**（用户选 A：先保持现状，后续再做）
  DSH 没有这个插槽。hero 区只提供 `brand.mark`（标题前）、`workspace`、`agentPreset`、
  `options`（行内右端）、`frame`（包裹滚动体）。要做到需要上游新增插槽，或接受绝对定位
  （用户已否决：不稳定、增加复杂度）。

## 设计决定（不是待办）

- **`disable-model-invocation` 的 skill 对推荐不可见。**
  这类 skill 的 description 不进模型上下文，推荐推它就是替用户发明需求。
  与 `dsh-tool-skill` 对模型目录的处理一致。
- **允许沉默。** 没有候选过线时返回空，不硬凑三条。
- **judge 独立于生成。** 第二次调用看不到生成器的任何自评。
- **一次性而非复用。** 每个空白会话生成一次，对话开始即消失。

## 已知依赖与限制

- 生成依赖可用的模型凭据。余额/配额不足时 `finish` 会带 `{"kind":"error","failure":{...}}`，
  插件把它转成 `terminal` 错误并缓存 60 s，客户端停止轮询；卡片不显示。
- `ctx.llm.stream` 传 `maxTokens` 会导致流返回零文本且不报错（本适配器实测），因此未使用。
- 结果缓存按会话 10 分钟；空白会话重新打开会复用同一份。
