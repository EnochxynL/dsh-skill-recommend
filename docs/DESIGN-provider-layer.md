# 通用候选层设计（v0.2）

## 为什么

现在的 `dsh-skill-recommend` 只能推荐 skill：候选对象写死在 `buildPool` 里，分族、打分、选取都假定数据源是 skill 目录。
要接 Mnemon、Free Search 或其它内容源，需要先把「候选」和「来源」抽象出来。

本文定义这层抽象，以及从 OpenBiliClaw 移植过来的打分机制。

## 候选对象（Candidate）

一条候选是**平台无关**的，字段只描述「这件事值不值得现在做」，不描述它从哪来。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 规范身份，`<provider>:<localId>`。去重与已读台账都用它 |
| `provider` | string | 来源 id：`skills` / `mnemon` / `search` / … |
| `title` | string | 一句话任务或内容标题，直接显示 |
| `body` | string | 用于打分的正文（skill 的 description、内容的摘要） |
| `tags` | string[] | 主题标签，用于分族与疲劳统计 |
| `cluster` | string | 主题桶；同桶在一次推荐里最多一条 |
| `sourceKey` | string | 来源族（`bundle` / `plugin` / `mnemon-space` / `search-engine`），用于来源单调度 |
| `prompt` | string | 选中后填进输入框的文本 |
| `meta` | object | 来源私有字段，核心层不读 |
| `publishedAt` | number? | 内容发布时间（毫秒）。缺省表示无时效概念 |
| `lane` | `'normal' \| 'explore'` | 探索通道，见「惊喜」 |

## 来源接口（CandidateProvider）

```ts
interface CandidateProvider {
  readonly id: string
  readonly title: string
  /** 该来源是否可用（依赖是否就绪、配置是否开启） */
  available(): Promise<{ ok: boolean, reason?: string }>
  /** 产出候选；失败必须返回空数组并说明原因，不能抛给核心层 */
  fetch(input: { limit: number, cwd?: string, signal?: AbortSignal }): Promise<Candidate[]>
}
```

约束：

- **`fetch` 只负责取，不负责排序。** 排序统一在核心层做，否则每个来源各有一套口径。
- **失败中性**：来源挂了返回 `[]`，核心层当作「这个来源今天没有候选」，不能因此清空卡片。
- **身份稳定**：`id` 必须跨进程稳定，否则已读台账失效。

## 打分（移植自 OpenBiliClaw）

五个维度加权，权重和为 1：

| 维度 | 权重 | 含义 | 取值 |
|---|---|---|---|
| `relevance` | 0.30 | 与当前意图/画像的相关性 | 0..1 |
| `freshness` | 0.10 | 新鲜度，按发布时间半衰期衰减 | 0..1 |
| `topicFatigue` | 0.25 | 近期同主题推过的疲劳（**扣分**） | 0..1 |
| `sourceMonotony` | 0.15 | 近期同来源过多（**扣分**） | 0..1 |
| `serendipity` | 0.20 | 探索加成，仅 `lane === 'explore'` 发放 | 0..1 |

```
score = 0.30*relevance + 0.10*freshness - 0.25*topicFatigue - 0.15*sourceMonotony + 0.20*serendipity
```

**疲劳曲线**（双轴，取 max）：`fatigue = count^1.5 / window * 5`，`count=2` 时已达 0.47。
细轴 = `cluster`，粗轴 = 第一个 tag。

**MMR 去重**（在选取阶段）：`mmr = α*score - β*maxSimilarity(chosen)`，α=0.7、β=0.3。
相似度用词法（token Jaccard），不引入 embedding 依赖。

**硬约束阶梯**（按顺序放宽，永远保住条数）：

1. 每个 `cluster` 最多 1 条
2. 每个 `sourceKey` 最多 1 条（候选 ≥3 个来源时才生效）
3. 每个 skill 最多 1 条（同一条候选只能出现一次）

## 已读台账

`$DSH_HOME/cache/skill-recommend/seen.json`：

```json
{ "items": { "skills:matlab-add-awgn": 1765000000000 }, "rounds": [[...], [...]] }
```

- 永久记账，不靠时间窗
- 每条记录只影响 `relevance` 的轻微扣减与 MMR，**不影响生死**
- 超过 5000 条时按时间淘汰最旧的一半

## 与现有实现的兼容

- 空白会话卡片、候选池、模型调用、换一换、想一想、Settings 面板**全部保留**
- `skills` 来源是默认且唯一启用的来源，行为与 v0.1 一致
- 新增来源只需实现 `CandidateProvider` 并注册，不改核心层

## 预留位

| 来源 | 状态 | 接法 |
|---|---|---|
| `skills` | 已实现 | 读 `ctx.skills.snapshot` |
| `mnemon` | 预留 | 读记忆空间里的「未完成事项/待办」，需 `mnemon_recall` 一类服务 |
| `search` | 预留 | 用 Free Search 的 `web_search` 结果做「今天可以读的东西」，需网络与配额 |

未实现时它们在注册表里存在但 `available()` 返回 `{ok:false}`，不产生候选。
