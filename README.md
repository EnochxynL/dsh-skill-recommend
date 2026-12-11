# dsh-skill-recommend

**打开一个空白对话时，先告诉你「今天可以做些什么」。**

它读当前 DSH 里已经装好的 skill，用一次受限的模型调用生成一批候选任务，再用第二次独立调用打分，
在输入框上方显示三条建议。点一条就填进输入框；对话一旦开始，卡片就消失。

它只解决一个问题：**你有 200 个 skill，但每次开对话都不知道该用哪个。**

---

## 效果

![截图](docs/screenshot.png)

- **换一换** — 在同一批候选里换一组（毫秒级，不花模型调用）
- **想一想** — 丢掉候选池重新生成（会花一次模型调用）

对话开始后卡片自动卸载，不占任何位置。

---

## 它怎么工作

两个阶段，故意分开：

| 阶段 | 做什么 | 成本 |
|---|---|---|
| **建池** | 分族 → 选菜单 → 生成候选 → 独立打分 | 可能调用模型，一天一次 |
| **选取** | 从池里挑三条 | 毫秒级，纯本地 |

分开的原因是：「换一换」应该是**浏览**，不是**重新生成**。池子建好之后，换一换只是移动一个游标。

几个关键设计：

- **新鲜度只影响排序，不影响生死。** 否则浏览会把池子吃空。
- **能力匹配是硬门槛。** judge 会判断「这个 skill 真能完成这个任务吗」，低分直接淘汰——
  否则模型会顺着一个词编出 skill 根本干不了的任务。
- **允许沉默。** 没有候选过线就不显示，不硬凑三条。
- **`disable-model-invocation` 的 skill 不可见。** 这类 skill 的描述不进模型上下文，
  推它就是替用户发明需求。

---

## 安装

需要 DSH（在 `0.2.2-rc.5` 上验证）。

```bash
# 克隆到任意位置
git clone https://github.com/EnochxynL/dsh-skill-recommend.git
cd dsh-skill-recommend

# 安装依赖（必须：本地 link 安装不会装依赖）
pnpm install

# 装进你的 profile
dsh plugin add .
```

然后**重启 DSH**。宿主代码在进程启动时加载。

> `pnpm install` 是必需的：配置 schema 依赖 `@deepseek-ai/schemastery`，缺了插件无法加载。
> `@huggingface/transformers`（118 MB）是可选依赖，只有 `cluster: embed` 才用得到。

---

## 配置

设置 → **技能推荐**：

![设置](docs/settings.png)

四个开关即时生效，保存后插件会重启并按新配置重建候选池：

| 字段 | 取值 | 说明 |
|---|---|---|
| 生成候选 | `rules` / `llm` | rules 不调用模型；llm 每次建池调用一次 |
| 独立打分 | `rules` / `llm` | 与生成分开的第二次调用 |
| 分族方式 | `lexical` / `embed` | lexical 零依赖；embed 需下载模型 |
| 嵌入模型 | 模型 ID | 仅 `embed` 时使用 |

写入走 DSH 的 `configEditor`，落在 profile 的 `cordis.patch.yml` 里，不会动插件包本身。
也可以直接改配置文件的 `config` 段，效果相同。

### 分族方式

| 方式 | 实现 | 簇数 | 最大簇 | 耗时 | 依赖 |
|---|---|---|---|---|---|
| `lexical`（默认） | 描述的词 + 字符 n-gram 做 TF-IDF，再 k-means | 14 | 23 | 41 ms | 无 |
| `embed` | `multilingual-e5-small` 句向量 + k-means | 14 | 31 | 5.3 s | 118 MB 模型 |

（202 个 skill 实测）

`lexical` 对中英混排用字符 n-gram，不需要分词器；`embed` 能理解同义改写，但要下载模型。
两者都会在失败时自动降级，不会阻断建池。

---

## 实测数据

| 指标 | 值 |
|---|---|
| 建池（llm + lexical，202 skill） | 约 20 s |
| 换一换 | 13 ms |
| 重启后恢复（池持久化） | 18 ms |
| 一次建池的 token | 输入 3 442 / 输出 748 |
| 一次建池的费用 | 约 $0.001（DeepSeek Flash，非高峰） |

池按目录签名持久化到 `$DSH_HOME/cache/skill-recommend/`，重启不再重建。
签名包含后端选择，改配置会自动失效而不是命中旧池。

---

## 已知限制

- **没有记忆。** 它不知道你手上有什么文件、正在做什么项目，所以建议普遍停留在
  「需要你有某个模型文件」这种程度。接素材源是下一步。
- **同义改写靠 `embed`。** `lexical` 看不见「文章」和 `article` 是同一件事。
- **模型调用的质量决定上限。** `rules` 后端不花钱，但标题就是 description 的截断。
- 卡片位置固定在输入框上方。DSH 目前没有「标题与工作区之间」的插槽。

---

## 开发

```
index.js      宿主：建池、选取、路由、缓存
semantic.js   三档后端：rules / llm（生成 + 判别）
lexical.js    TF-IDF + k-means 分族
embedding.js  本地句向量分族（可选）
client.js     UI：卡片、换一换、想一想
docs/         设计、路线图、语义层设计
```

调试时可以起一个独立实例，不碰你自己的会话：

```bash
dsh --profile web --no-open --port 8901
```

---

## 许可

MIT
