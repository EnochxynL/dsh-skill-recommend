/**
 * Backfill early-session memories into the Mnemon store.
 *
 * Mnemon was installed partway through this work, so sessions before
 * 2026-12-08 have no memories. This writes the four threads those sessions
 * covered as documents, so recommendations can build on them.
 *
 * Run: node _backfill-mnemon.mjs
 */

import { createHash, randomUUID } from 'node:crypto'
import { writeFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const DIR = 'D:/MY_DATA/.mnemon/documents/active'
const NOW = '2026-12-12T02:40:00.000Z'
const SESSION_DIR = 'D:/MY_DATA/.dsh/sessions/--D-MY_DATA-Documents-deepseek-harness-default-workspace-DSH_LIFE--'

const docs = [
  {
    title: 'DeepSeek 网页版对话整理：标记系统与挑选 UI（2026-12-05 早期工作）',
    description: '用户要整理网页版对话记录：一部分导入 DSH、一部分删除，但不许直接删。做法是先用登录态浏览器抓取对话元信息（轮次数、主题分组），做一个网页 UI 供用户挑选值得保留的对话，再由用户决定去留。判定分批进行，每批产出 JSON 并校验 id 与 digest 一一对应。',
    body: [
      '# 对话整理：抓取 → 分类 → 人工挑选',
      '',
      '用户的原话是「你别直接动手删除，只是给我做一个标记系统，做一个网页UI供我挑选值得保留的对话」。',
      '',
      '## 关键约束',
      '',
      '- 抓取可用于分类的元信息：轮次数（短对话通常没价值）、主题分组、时间。',
      '- 判定分批进行，每批产出 JSON 并校验（合法 JSON、无 BOM、UTF-8、id 与 digest 一一对应、无重复遗漏）。',
      '- 删除始终由用户决定，工具只做标记。',
      '',
      '## 后续可继续',
      '',
      '挑选 UI 只完成了判定与导出部分；「按标记批量导入 dsh-chat-import」与「按标记清理」两步还没有闭环。',
    ].join('\n'),
  },
  {
    title: 'dsh-skill-recommend 的起点：装了一堆 skill 却记不清能做什么（2026-12-07）',
    description: '本插件的动机与最初决策。用户装了上百个 skill（尤其 D:/MY_TOOL/Skills_Free 里手动放的精品），但记不清各自能做什么，想要 ChatGPT Web 开屏那样的「为你推荐」。调研了 ChatGPT Personalized Suggestions，确定做成 DSH 插件、显示在输入框上方、对话开始即消失。',
    body: [
      '# 动机',
      '',
      '「我装了很多 skill 但自己也记不清这些 skill 究竟能做什么」，想要开对话时像 ChatGPT Web 开屏一样给出建议。',
      '',
      '## 关键决策（当时定下、后来一直沿用）',
      '',
      '- 形态：插件，不是侧边栏页面。',
      '- 位置：输入框上方；对话一开始就隐藏甚至销毁。',
      '- 参考：ChatGPT 的 Personalized Suggestions，以及豆包的「为你推荐」。',
      '- 分层：记忆（我知道什么）/ 反思（我学到什么）/ 自主（要不要做、做什么）；本插件属于自主层的选题。',
      '',
      '## 后来验证',
      '',
      '该定位成立：卡片只在空白会话出现，对话开始后卸载。',
    ].join('\n'),
  },
  {
    title: '调研 dsh-desktop 首页推荐画面的实现（2026-12-07）',
    description: '调查 dataelement/dsh-desktop 打开新会话时输入框下方的推荐区域：分类标签（All / Business / Promotion / Consulting / Academic / Work / Editorial）、卡片网格、模板缩略图。要回答数据源是静态 JSON 还是远程接口、有没有真正的排序算法（分类权重/使用历史/LLM），以及 UI 用哪个 slot。',
    body: [
      '# 调研目标',
      '',
      '仓库 https://github.com/dataelement/dsh-desktop ，官网 dshdesktop.com。',
      '',
      '## 要回答的问题',
      '',
      '1. 模板卡片从哪来：静态 JSON、资源文件，还是运行时远程拉取。',
      '2. 有没有推荐算法：分类权重、分层、个性化、LLM 参与、使用历史统计，还是仅按 category 分组加固定顺序。',
      '3. UI 结构：容器在哪个位置、属于哪个 slot、与兄弟节点的关系。',
      '',
      '## 结论',
      '',
      '它的「推荐」更像静态模板陈列：按 category 分组、固定顺序，没有个性化打分。这正是后来自己做候选池与打分层的原因。',
    ].join('\n'),
  },
  {
    title: '本地 embedding 选型调研：pnpm 可装、跨平台、多语言（2026-12-07）',
    description: '为分族任务调研本地文本向量化方案：Windows x64 + Node，必须能通过 pnpm 正常安装、不要求用户编译 C++。结论是 @huggingface/transformers 配 Xenova/multilingual-e5-small（q8，118MB，384 维），实测 200 条 1.14 秒；同时发现 e5 的 int8 已是最小量化（q4 反而 398MB），更小的模型都是单语。',
    body: [
      '# 场景',
      '',
      '每天一次把约 200 条中英混杂的短描述向量化，再做贪心聚类，纯 CPU。',
      '',
      '## 结论',
      '',
      '- 包：`@huggingface/transformers`（Apache-2.0），onnxruntime 自带 Windows 预编译，无需编译工具链。',
      '- 模型：`Xenova/multilingual-e5-small` q8，118MB，384 维，MIT。',
      '- 速度：首次加载含下载约 80 秒；缓存后 200 条约 1.1 秒。',
      '- 坑：e5-small 的 q4 反而更大（398MB），int8 才是最小档。',
      '- 更小的模型（bge-small-zh 24MB、MiniLM 23MB）都是单语，中英混排会各废一半。',
      '',
      '## 后续影响',
      '',
      '最终默认走 `lexical`（TF-IDF + k-means，41ms、零下载），embedding 保留为可选。',
    ].join('\n'),
  },
]

mkdirSync(DIR, { recursive: true })
const before = readdirSync(DIR).filter((name) => name.endsWith('.md')).length
let written = 0

for (const doc of docs) {
  const id = randomUUID()
  const hash = createHash('sha256').update(doc.body).digest('hex')
  const front = [
    '---',
    'id: "' + id + '"',
    'title: "' + doc.title + '"',
    'description: "' + doc.description.replace(/"/g, "'") + '"',
    'status: "active"',
    'created_at: "' + NOW + '"',
    'updated_at: "' + NOW + '"',
    'content_hash: "' + hash + '"',
    'source_paths:',
    '  - "' + SESSION_DIR + '"',
    'session_ids:',
    '  []',
    'memory_body_ids:',
    '  []',
    '---',
    '',
  ].join('\n')
  const slug = doc.title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').slice(0, 40).replace(/^-|-$/g, '')
  const file = join(DIR, slug + '-' + id.slice(0, 8) + '.md')
  writeFileSync(file, front + doc.body + '\n', 'utf8')
  written += 1
  console.log('wrote', file.split('/').pop())
}

const after = readdirSync(DIR).filter((name) => name.endsWith('.md')).length
console.log('\ndocuments:', before, '->', after, '(+' + written + ')')
