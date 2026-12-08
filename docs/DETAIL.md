# 技能推荐（Skill suggestions）

在空白会话页推荐「今天可以做的事」，点一下把指令填进输入框。**只在写第一句话之前出现**，对话一开始就消失。

## 它做什么

读 DSH 原生 skill 注册表 → 让模型基于这份能力清单提出候选任务 → 用**独立的第二次调用**给候选打分 → 用确定性规则挑出最多 3 条。

不是「列出几个 skill」，而是「根据这些 skill 提出今天能动手做的事」。

## 流水线

1. **读目录**：`ctx.skills.snapshot({ cwd, scope: agent })`
   - `scope` 决定读哪几层；省略只读全局层（`skill-filesystem` 按 agent preset 分层挂载）
   - `cwd` 取自 `ctx.workingDirectory.ensure(agent, signal)`
2. **过滤**：丢弃 `disable-model-invocation` 的 skill——模型看不见它，推荐也不该推它
3. **组菜单**：按「名字第一段」分族，**轮转采样**（每族最多 6 条、总共 90 行）
   - 目录可能极度偏斜（MATLAB 安装占 95%），照搬比例会让模型和 judge 只会提那一族
4. **生成候选**：一次 LLM 调用，要求 14–18 条，并明确要求跨族分布
5. **judge**：**独立第二次调用**，只拿到任务标题/skill/needs，拿不到生成器的任何自评；输出 executable / value / fit 与 verdict
6. **确定性挑选**：`score = 0.4·executable + 0.3·value + 0.3·fit`
   - verdict=reject 或 score < 40 淘汰
   - 同簇内 skill 集合真包含 → 视为同一任务，去重
   - 每簇最多 1 条；保留 1 个维护位
   - **全军覆没时返回空**（silent）：宁可不说，也不硬凑

## 延迟与缓存

两次模型调用约 40 秒，所以：

- `agent/created` 时后台**预热**该会话的推荐（用户还在看空白页时就开跑）
- `GET /skill-suggest/recommend?session=<id>` 立即返回 `202 {pending:true}`，客户端每 3 秒轮询
- 同一会话结果缓存 10 分钟

## 生命周期

只在 `session.blank === true`、未提交、未运行时渲染，否则整个组件卸载。

## 插槽与位置

`conversation.input.dock`：空白首页可用的唯一全宽顺序流插槽，位于**输入框正上方**。

| 插槽 | 空白首页渲染 | 说明 |
|---|---|---|
| `conversation.input.dock` | 是 | 输入框上方，全宽 ← 采用 |
| `conversation.hero.options` | 是 | New Session 行右端，空间小 |
| `shell.overlay` | 是 | 页面顶部浮层，需绝对定位 |
| `conversation.composer.dock` | 否 | 需要已存在的会话 |
| `conversation.hero.frame` | 否 | HOC，包裹滚动体 |

**已知限制**：DSH 没有「标题」与「工作区/模式行」之间的插槽，因此卡片无法放在
「Into the Unknown」下方、「工作区行」上方。位置优化留作后续。

## 宽度

dock 行是全宽的，卡片用 `max-width: var(--dsh-composer-card-max-width, 720px)` 居中，
与输入框对齐。

## 接口

- `GET /skill-suggest/skills` — 当前目录（agent 视角）
- `GET /skill-suggest/recommend?session=<id>` — 推荐；`202` 表示生成中
- `GET /skill-suggest/ping` — 路由连通性探针

## 失败处理

模型调用失败（余额不足、配额、无有效候选）时：

- `finish` 分片若带 `{"kind":"error",...}` 就视为失败，**不会**被当成「空回答」
- 失败结果缓存 60 秒并标记 `terminal`，避免客户端每 3 秒重试造成调用风暴
- 客户端收到 `terminal` 立即停止轮询，卡片不渲染

## 路线图

见 [ROADMAP.md](ROADMAP.md)。
## 语义后端（可切换）

三个阶段各选一个后端，配置在 `cordis.patch.yml`：

```yaml
config:
  polish: rules   # rules | llm
  judge: rules    # rules | llm
```

| 后端 | 分族 | 润色 | 自评价 | 成本 |
|---|---|---|---|---|
| `rules` | 名字前缀 | 描述首句（去路由套话、按词/子句截断） | 关键词信号 + 新鲜度 + 簇冷却 | 0，毫秒级 |
| `llm` | 名字前缀 | 受限辅助调用（14–18 条候选） | 独立受限辅助调用 | 约 40 s / 两次调用 |

默认两者都是 `rules`：**没有模型余额也能用**，实测一次生成约 0.5 s。
把 `judge` 单独设为 `llm` 就是「规则出候选 + 模型打分」的中间形态。

设计取舍与四档后端（含 CPU 语义模型、本地 LLM）见
[DESIGN-semantic-layer.md](DESIGN-semantic-layer.md)。

### rules 后端的已知短板

- **不翻译**：MATLAB 那批 skill 的 description 是英文，标题就是英文
- **打分粗糙**：靠关键词信号，同分常见；区分度远低于模型判断
- 这两点是 `llm` 后端的价值所在，也是保留它的原因
## 池化与「换一换」

两个阶段分开，这是「换一换」能便宜的前提：

| 阶段 | 频率 | 做什么 | 可否花模型 |
|---|---|---|---|
| **建池** | 每个目录一次（TTL 30 分钟，目录签名变化即失效） | 组菜单 → 生成候选 → 打**内在分** | 是 |
| **选取** | 每次请求 / 每次换一换 | 从池里挑 3 条，套新鲜度与簇冷却 | 否 |

关键分离：**评分只反映任务本身，不掺「什么时候展示过」**。新鲜度（最近 3 轮推过的 skill −25）
与簇冷却（30 分钟内推过的簇 −12）只在选取时施加。否则池子会被「此刻」污染，
换一换就只能是换个说法。

换一换的实现是**在池内前 12 名的窗口里旋转游标**，仍然服从簇上限与沉默阈值——
不是随机洗牌，所以质量下限不变。

实测（202 个 skill，规则后端）：

- 首次响应 **23 ms**（池由预热构建）
- 换一换 **14 ms**，连续三次结果互不重复

接口：`GET /skill-suggest/recommend?session=<id>`，追加 `&shuffle=1` 即换一换。
## 工作区与池的协作

目录按来源分两类：

| 类别 | 判定 | 归属 |
|---|---|---|
| **基线** | `source` 不以 `project` 开头 | 全局池，跨工作区复用 |
| **叠加** | `source` 为 `project-dsh` / `project-agents` | 每次选取时并入 |

在这个 profile 里实测 `user-agents=201 / bundled=1 / project-dsh=1`——**99% 是用户级、
与工作区无关**。所以全局池建在基线上，切工作区不重建，只换叠加部分。

- 池签名 = 基线名字集合的哈希（**不是数量**；数量相同但名字不同必须视为不同池）
- 叠加候选一律用**规则后端**生成与打分：它在每次切工作区时都要重算，
  若走模型会让"池分离"失去意义。叠加通常只有一两条。

实测：从 DSH_LIFE 切到 BROWSER_CDP 后请求 **14 ms、直接 200、无重建**。

## 两个按钮的语义

| 按钮 | 重置什么 | 成本 | 实现 |
|---|---|---|---|
| **换一换** | 选取游标（池内重排） | 毫秒 | `?cursor=N`（幂等，重试不会多推） |
| **想一想** | **池本身** | 规则后端几十 ms；llm 后端一次模型调用 | `?rebuild=1`，随后轮询 |

池的 TTL 是 **24 小时**：每天首次打开自动重建一次，其余时间靠「换一换」在今天的候选里浏览。
想提前刷新就点「想一想」。
## 配置项

改 `cordis.patch.yml` 的 `config`。曾尝试声明 `Config` schema 以生成 GUI 表单，但面板没有出现，
判定为死代码并移除（历史见 commit `5f74425`）。

| 字段 | 取值 | 默认 | 含义 |
|---|---|---|---|
| `polish` | `rules` / `llm` | `llm` | 生成候选：规则模板，或每次建池一次模型调用 |
| `judge` | `rules` / `llm` | `llm` | 打分：关键词信号，或独立的第二次调用 |
| `cluster` | `prefix` / `embed` | `embed` | 分族：名字前缀，或本地句向量聚类 |
| `embedModel` | 模型 ID | `Xenova/multilingual-e5-small` | `cluster: embed` 用的模型 |

任一项改回 `rules` / `prefix` 即可在不消耗模型额度的情况下运行。

## 本地嵌入分族（cluster: embed）

- 依赖 `@huggingface/transformers`（Apache-2.0），`onnxruntime-node` 自带 win-x64 预编译，
  **不需要编译工具链**
- 模型 `Xenova/multilingual-e5-small` q8：118 MB、384 维、MIT
- 实测：首次加载含下载 **79.9 s**；模型缓存后单次 10 条 **1.07 s**；202 条建池全程 **20.9 s**
  （含两次 llm 调用）
- 模型缓存在 `$DSH_HOME/cache/skill-suggest-models`
- 用 **k-means** 而不是余弦阈值：实测不相关短文本相似度也在 0.79 左右、相关在 0.92+
  （e5 有高基线），单一绝对阈值会把所有东西并成一簇。簇数取 `clamp(round(sqrt(n)), 4, 16)`
- 加载或推理失败时**自动回退到前缀分族**，并在日志里说明原因

### 安装注意

`link:` 方式安装的插件**不会**安装它自己的依赖，需要在插件目录里跑一次 `pnpm install`。
`onnxruntime-node` 与 `protobufjs` 有 postinstall 脚本，pnpm 默认拦截；本包已带
`pnpm-workspace.yaml`：

```yaml
allowBuilds:
  onnxruntime-node: true
  protobufjs: true
```
## 调用成本（DeepSeek Flash，实测）

关掉思考模式后，一次完整建池 = 两次调用：

| 调用 | 输入 tokens | 输出 tokens |
|---|---|---|
| 润色（10 条候选） | 2 439 | 493 |
| 判别 | 1 003 | 255 |
| **合计** | **3 442** | **748** |

按 [DeepSeek 定价](https://api-docs.deepseek.com/quick_start/pricing)（每百万 token）：

| | 非高峰 | 高峰 |
|---|---|---|
| 输入（未命中缓存） | $0.15 | $0.30 |
| 输入（命中缓存） | $0.003 | $0.006 |
| 输出 | $0.60 | $1.20 |

一次建池：非高峰约 **$0.00097**（≈ ¥0.007），高峰约 **$0.0019**。每天一次全年
约 **$0.35 / $0.70**。换一换为 0 成本。

**思考模式是主要成本项**：开启时同样提示词的输出是 4 121 + 1 386 token，关闭后降到
493 + 255——输出降 8 倍、总量降约 4 倍。两次调用都是简单变换，不需要推理。

## 池缓存

建好的池按目录签名写到 `$DSH_HOME/cache/skill-suggest/pool-<签名>.json`，重启后直接恢复，
**不再重建**。实测重启后首次请求 **18 ms**，无任何模型调用。

注意：签名里含 `:`，而 `:` 在 Windows 文件名中是备用数据流语法（会把 JSON 写进隐藏流、
主文件 0 字节），所以写文件名前必须把 `:` 换成 `_`。

## 能力匹配（judge 的第四个维度）

judge 现在能看到候选对应 skill 的描述，并多打一维 `k`：**这个 skill 真能完成这个任务吗**。
`k < 45` 直接淘汰，权重为 `0.30e + 0.20v + 0.25f + 0.25k`。

原因：之前的 judge 只判断「这条任务像不像正经事」，会放过「用转换工具整理排查清单」
这类只是沾了同一个词的任务。
## 三种分族方式

| 方式 | 实现 | 簇数 | 最大簇 | 平均前缀纯度 | 耗时 | 依赖 |
|---|---|---|---|---|---|---|
| `prefix` | 名字第一个连字符之前 | 25 | **147** | 100% | 0 ms | 无 |
| `lexical` | 描述的词 + 字符 n-gram 做 TF-IDF，再 k-means | 14 | **23** | 77% | **41 ms** | 无 |
| `embed` | e5-small 句向量 + k-means | 14 | 31 | 81% | 5 265 ms | 118 MB 模型 |

（202 个 skill 实测）

**前缀的致命问题是 147/202 落在同一个桶里**：每族最多取 4 条，等于从 147 个 matlab
skill 里随机挑 4 个，而其它族各占 4 个名额——抽样既没代表性也不可控。

`lexical` 和 `embed` 的簇规模都在 15–31 之间，菜单能真正覆盖到各个能力域。两者质量接近，
但成本差 128 倍、体积差 118 MB，所以默认用 `lexical`，需要更好的同义理解时再切 `embed`。

`lexical` 的已知短板：**看不见同义改写**（`article` 与「长文」不会靠到一起）。
对「短技术描述」这种词汇区分度极高的语料影响小，对散文化文本会明显退化。

## 池缓存键包含后端选择

缓存键是 `目录签名 | cluster | embedModel | polish | judge`。少了这些，改了配置仍会命中
用旧策略构建的池——看起来"配置不生效"。