# 决策：为什么是「Provider 层 + 移植算法」而不是「整体移植 OpenBiliClaw」

日期：2026-12-12。记录阶段一调研结论与阶段二路线选择的依据。

## 阶段一：有没有现成的推荐插件？

调研范围：DSH 插件市场全量目录（15,381 条）、npm、GitHub、已安装包源码，以及本机随 DSH 打包的实验性插件。

**结论：没有可以直接替换的方案。**

| 候选 | 它推荐什么 | 为什么不算 |
|---|---|---|
| `@deepseek-ai/dsh-personalized-recommendations`（官方，随 0.2.2 打包，默认关闭） | 官方可选插件 | 只推官方插件；明写「不会主动寻找推荐机会」；无打分 |
| `dsh-market-recommender` | 插件 | 形态最像（今日 3 条、按日期稳定、跳过已装），但数据源是插件目录 |
| `@xdeemoh/dsh-pulse` | 当前会话相关 skill | 内容是输入框与最近消息，**空会话时信号为零** |
| `@vfvrpq/dsh-baton` | 回复后的下一步动作 | 触发点是「助手刚回复完」，与空白会话互补而非重叠 |
| `dsh-plugin-skill-autoroute` | 每条指令该用哪个 skill | 路由，不是选题 |
| `dsh-plugin-feed` / `dsh-hot-digest` / `@hyzyn/dsh-rss` | 订阅内容 | 有抓取与排序，但没有「今天做什么」的选题层，也不看本地 skill |

生态共性缺口：**所有实现都是内容驱动的**，空白会话没有信号；而且没人占「空白对话」这个位置。

因此进入阶段二。

## 阶段二：两条路线

| | 路线一：移植 OpenBiliClaw | 路线二：在 dsh-skill-recommend 上扩展 |
|---|---|---|
| 参考物 | Python 代码 3903 commits、14 个平台 adapter、浏览器扩展、cookie/登录态管理、SQLite 存储 | 已跑通的空白会话卡片、候选池、模型调用、换一换、配置面板 |
| 工作量 | 相当于把一整套采集 + 画像 + 推荐 + 扩展重写一遍 | 把已验证的部分包一层抽象，再替换打分 |
| 风险 | 每个平台都要重新解决登录与反爬；任何一个平台失效都拖住整体 | 无新增外部依赖 |
| 产物 | 一个「内容推荐 agent」 | 一个「选题层」，可接任意来源 |

**选路线二。** 但路线二不是「不移植」——OpenBiliClaw 的**推荐内核**被逐条搬了过来：

| 移植的机制 | 落在哪 |
|---|---|
| 五维加权（relevance / freshness / topicFatigue / sourceMonotony / serendipity） | `scoring.js` |
| 双轴疲劳 + 陡曲线 `count^1.5` | `scoring.js` |
| MMR 多样性 | `scoring.js` |
| 分层硬约束 + 固定顺序放宽 | `scoring.js` |
| 相关性时间中性、新鲜度单列 | `scoring.js` |
| 失败中性（来源挂了不产生负分） | `providers.js` |
| 永久已读台账（不是时间窗） | `index.js` |
| 候选对象与来源 Provider 接口 | `providers.js` |

**没有搬**：14 个平台的采集、浏览器扩展、cookie 管理、SQLite、Python 生态件，
以及一整套为短视频场景标定的阈值（3/5/8 信号、1/14/60 天半衰期等）——照抄阈值会错配。

## 后续接入位

`providers.js` 里 `mnemon` 与 `search` 已声明但 `available()` 返回 `false`，
并说明缺什么。接一个新来源 = 实现 `fetch()` + 让 `available()` 返回 true，核心层不改。

真正的门槛不在代码，而在服务：当前 web profile 没有记忆服务，也没有可注入的搜索服务。
