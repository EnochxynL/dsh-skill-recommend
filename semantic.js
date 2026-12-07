/**
 * Semantic backends.
 *
 * The plugin needs three language tasks — cluster, polish, judge — and each can
 * be served by a different kind of machinery. This module keeps them behind one
 * shape so the cost/quality trade-off is a configuration choice instead of an
 * architectural rewrite:
 *
 *   rules  — prefix families, description-as-task, keyword heuristics. No model,
 *            no network, milliseconds. The floor that always works.
 *   llm    — constrained auxiliary calls through `ctx.llm`, the same pattern
 *            DSH uses for session titles (small input, small output, timeout,
 *            failure keeps the previous value).
 *
 * A CPU semantic model or a local OpenAI-compatible endpoint can be added later
 * as further backends without touching the pipeline.
 */

/** Skill family: the first dash-separated token of the name. */
export function familyOf(name) {
  const dash = name.indexOf('-')
  return dash > 0 ? name.slice(0, dash) : name
}

/** First sentence of a description, trimmed to a task-length line. */
export function firstSentence(text, limit) {
  if (typeof text !== 'string' || text.length === 0) return ''
  const cut = (text.split(/[。.!?！？\n]/)[0] || text).trim()
  return cut.length > limit ? cut.slice(0, limit - 1) + '…' : cut
}

/**
 * Turn a description into something that reads like a task.
 *
 * Descriptions are written for a model choosing a skill, not for a person
 * choosing a task: many open with "Use when…" or "用于", and cutting them at a
 * character count lands mid-word. This strips the routing boilerplate and
 * breaks the line at a word or clause boundary when it must shorten.
 *
 * @param text - description or whenToUse.
 * @param limit - target character count.
 * @returns a task-length phrase.
 */
export function humanizeTitle(text, limit) {
  let s = (text || '').replace(/\s+/g, ' ').trim()
  s = s.replace(/^(当|用于|适用于|用来)\s*/, '')
  s = s.replace(/[\s.,;:，。；：]+$/, '')
  if (s.length === 0) return ''
  if (s.length <= limit) return s

  const cut = s.slice(0, limit)
  const space = cut.lastIndexOf(' ')
  const clause = Math.max(cut.lastIndexOf('，'), cut.lastIndexOf('、'), cut.lastIndexOf(' '))
  const at = Math.max(space, clause)
  return (at > limit * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,，、]+$/, '') + '…'
}

/**
 * Build a family-balanced menu.
 *
 * A catalogue can be wildly lopsided — a MATLAB-heavy install is ~95% one
 * family — and a menu that mirrors that ratio makes every downstream stage
 * propose almost nothing else. Round-robin across families keeps capabilities
 * visible without listing two hundred near-identical entries.
 *
 * @param skills - catalogue rows.
 * @param clusters - family label per skill name.
 * @param perFamily - upper bound taken from any one family.
 * @param maxLines - upper bound for the whole menu.
 * @returns balanced menu rows in round-robin order.
 */
export function buildMenu(skills, clusters, perFamily, maxLines) {
  const families = new Map()
  for (const skill of skills) {
    const family = clusters.get(skill.name) ?? familyOf(skill.name)
    if (!families.has(family)) families.set(family, [])
    families.get(family).push(skill)
  }
  const queues = [...families.values()]
  const taken = new Map()
  const menu = []
  let progress = true
  while (menu.length < maxLines && progress) {
    progress = false
    for (let i = 0; i < queues.length && menu.length < maxLines; i += 1) {
      const queue = queues[i]
      const used = taken.get(i) ?? 0
      if (used >= perFamily || queue.length === 0) continue
      menu.push(queue.shift())
      taken.set(i, used + 1)
      progress = true
    }
  }
  return menu
}

// ---------------------------------------------------------------------------
// rules backend
// ---------------------------------------------------------------------------

/** Signals a description gives about being startable without hunting for input. */
const EASY_SIGNALS = /任意|一句话|主题|内容|素材|文本|只需|给定|\bany\b|\bjust\b|\bgiven\b|\bsimple\b/i
const HARD_SIGNALS = /需要|必须先|前提|依赖|安装|配置|账号|\brequires?\b|\bprerequisites?\b|\binstall\b|\bconfigure\b|\bAPI key\b/i
const PRODUCES_SIGNALS = /导出|生成|产出|交付|输出|转换成|渲染|\bgenerate\b|\bexport\b|\bproduce\b|\bcreate\b|\bbuild\b|\brender\b|\breport\b/i
const BUSYWORK_SIGNALS = /检查|清理|整理|维护|梳理|\bcheck\b|\baudit\b|\breview\b|\bclean\b|\bmaintain\b/i

/** Create the rule-based backend. Pure functions over the catalogue. */
export function createRules() {
  return {
    name: 'rules',

    cluster(skills) {
      const map = new Map()
      for (const skill of skills) map.set(skill.name, familyOf(skill.name))
      return map
    },

    /**
     * Turn menu rows into candidate tasks using their own descriptions.
     * A description is already a capability statement, usually imperative, so
     * it reads as a task without a model rewriting it.
     */
    async polish(_ctx, _selection, menu) {
      return menu.map((skill) => {
        const text = skill.whenToUse || skill.description || ''
        return {
          title: humanizeTitle(text, 44) || skill.name,
          skills: [skill.name],
          needs: '',
          cluster: familyOf(skill.name),
          type: BUSYWORK_SIGNALS.test(text) ? 'maintenance' : 'opportunity',
          source: 'rules',
        }
      })
    },

    /**
     * Score intrinsic quality only.
     *
     * Novelty and cluster cooldown deliberately live in selection, not here:
     * a judgement is a property of the task, while "we showed this an hour ago"
     * is a property of the moment. Folding the moment into the score would
     * freeze a pooled result and make shuffle impossible.
     *
     * @param _ctx - unused.
     * @param _selection - unused.
     * @param candidates - proposed tasks.
     * @returns one judgement per candidate.
     */
    async judge(_ctx, _selection, candidates) {
      return candidates.map((candidate, index) => {
        const text = candidate.title || ''
        let executable = 55
        if (EASY_SIGNALS.test(text)) executable += 12
        if (HARD_SIGNALS.test(text)) executable -= 18

        let value = 60
        if (PRODUCES_SIGNALS.test(text)) value += 8
        if (BUSYWORK_SIGNALS.test(text)) value -= 6

        const fit = 58

        executable = Math.max(0, Math.min(100, executable))
        value = Math.max(0, Math.min(100, value))
        const score = Math.round(executable * 0.4 + value * 0.3 + fit * 0.3)
        const verdict = score >= 55 ? 'recommend' : score >= 40 ? 'maybe' : 'reject'
        // Rules cannot verify that a skill can do a task; a neutral value keeps the
        // weighted score comparable without inventing confidence.
        return { index: index + 1, executable, value, fit, capability: 60, verdict, reason: '规则评分' }
      })
    },
  }
}

export const GENERATE_SYSTEM = [
  'You propose concrete tasks a user could start today using only the skills listed.',
  'Return JSON only, no prose and no code fences.',
].join(' ')

export const JUDGE_SYSTEM = [
  'You rank proposed tasks for a user who just opened a blank chat.',
  'You did not write them and you have no stake in them.',
  'Return JSON only, no prose and no code fences.',
].join(' ')

/** One menu line per skill: the routing signal, shortened. */
function menuLine(skill) {
  const text = (skill.whenToUse || skill.description || '').replace(/\s+/g, ' ').trim()
  const cut = text.length > 140 ? text.slice(0, 139) + '…' : text
  return '- ' + skill.name + ': ' + cut
}

/** Ask for candidate tasks over the catalogue. */
function buildGeneratePrompt(menu) {
  return [
    'The user has these skills available:',
    '',
    menu.map(menuLine).join('\n'),
    '',
    'Propose 10 candidate tasks. Each must be something this user could actually start right now',
    'with what they plausibly already have. Rules:',
    '- Prefer tasks whose prerequisites are a sentence, not a file the user may not own.',
    '- Spread candidates across different skill families. Do not return more than three tasks from any',
    '  one family; a list dominated by one toolchain is not useful to the user.',
    '- 2 to 4 of them may be maintenance work (cleanup, configuration, consolidating overlapping skills).',
    '- Do not invent tasks that need skills absent from the list.',
    '- Do not repeat the same task with a different wording.',
    '',
    'Reply with JSON exactly in this shape:',
    '{"candidates":[{"title":"short imperative task in Chinese","skills":["skill-name"],"needs":"what the user must have on hand, in Chinese","cluster":"short grouping label","type":"opportunity|maintenance"}]}',
  ].join('\n')
}

/** Ask the judge to score the candidates. */
function buildJudgePrompt(candidates) {
  const lines = candidates.map((c, i) => {
    const detail = (c.skills || []).map((name) => {
      const hint = c.hints && c.hints[name] ? c.hints[name] : ''
      return name + (hint ? ' — ' + hint : '')
    }).join('; ')
    return [String(i + 1) + '. ' + c.title, '   skill: ' + detail, '   needs: ' + c.needs].join('\n')
  })
  return [
    'A recommender proposed these tasks for a user. You do not know:',
    '- what files, documents or data the user has on hand,',
    '- how much time or energy they have today,',
    '- what they are currently working on.',
    '',
    'Tasks:',
    '',
    lines.join('\n'),
    '',
    'Score each task 0-100 on:',
    'e — could the user start today without hunting for prerequisites,',
    'v — real payoff versus busywork,',
    'f — would someone want this as their first action today,',
    'k — could the named skill actually carry out this task at all. A task that merely',
    '    echoes a word from the skill description scores low on k.',
    'd is "r" (show), "m" (maybe) or "x" (reject). Reject when k is low: a plausible task',
    'that the skill cannot perform is worse than no suggestion.',
    '',
    'Reply with compact JSON only:',
    '{"j":[{"i":1,"e":0,"v":0,"f":0,"k":0,"d":"m"}]}',
  ].join('\n')
}

/** Extract the first JSON object from a model reply. */
function parseObject(text) {
  if (typeof text !== 'string') return null
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
}

/**
 * Create the LLM-backed backend.
 * @param deps.complete - streams one completion and returns its text, throwing
 *   on an error finish.
 */
export function createLlm(deps) {
  return {
    name: 'llm',

    cluster(skills) {
      // The constrained call is spent on proposing tasks, not on labelling them;
      // prefix families stay good enough and cost nothing.
      const map = new Map()
      for (const skill of skills) map.set(skill.name, familyOf(skill.name))
      return map
    },

    async polish(ctx, selection, menu) {
      const text = await deps.complete(ctx, selection, {
        system: GENERATE_SYSTEM,
        user: buildGeneratePrompt(menu),
        temperature: 0.7,
      })
      const parsed = parseObject(text)
      const list = parsed && Array.isArray(parsed.candidates) ? parsed.candidates.slice(0, 40) : []
      return list.map((c) => ({
        title: String(c.title || ''),
        skills: Array.isArray(c.skills) ? c.skills.filter((s) => typeof s === 'string') : [],
        needs: String(c.needs || ''),
        cluster: String(c.cluster || 'misc'),
        type: c.type === 'maintenance' ? 'maintenance' : 'opportunity',
        source: 'llm',
      }))
    },

    async judge(ctx, selection, candidates) {
      if (candidates.length === 0) return []
      const text = await deps.complete(ctx, selection, {
        system: JUDGE_SYSTEM,
        user: buildJudgePrompt(candidates),
        temperature: 0.2,
      })
      const doc = parseObject(text)
      const list = doc && Array.isArray(doc.j) ? doc.j : (doc && Array.isArray(doc.judgments) ? doc.judgments : [])
      const VERDICT = { r: 'recommend', m: 'maybe', x: 'reject' }
      return list.map((row) => ({
        index: Number(row.i ?? row.index),
        executable: Number(row.e ?? row.executable) || 0,
        value: Number(row.v ?? row.value) || 0,
        fit: Number(row.f ?? row.fit) || 0,
        capability: Number(row.k ?? row.capability) || 0,
        verdict: VERDICT[row.d] || String(row.verdict || 'maybe'),
        reason: String(row.reason || ''),
      })).filter((row) => Number.isFinite(row.index))
    },
  }
}
