/**
 * Host half of the skill-suggest bundle.
 *
 * Pipeline for one blank Session:
 *   1. read the agent-scoped skill catalogue (DSH owns discovery and policy),
 *   2. drop skills the model cannot invoke,
 *   3. ask the model for candidate tasks over that catalogue,
 *   4. score the candidates with a second, independent call,
 *   5. pick the final rows with deterministic rules (cluster cap, one
 *      maintenance seat, task-level de-duplication, and permission to return
 *      nothing).
 *
 * Steps 3–5 exist because "what could I do today" is not answered well by
 * listing skills: the list is a capability menu, not a task. The judge is a
 * separate call on purpose — a generator is a poor judge of its own output.
 */

/** Global carrying the boot-time catalogue. */
const GLOBAL_KEY = '__SKILL_SUGGEST_CATALOG__'

/** Live catalogue. */
const SKILLS_ROUTE = '/skill-suggest/skills'

/** Generated recommendations for one Session. */
const RECOMMEND_ROUTE = '/skill-suggest/recommend'

/** Plain-handler dispatch probe. */
const PING_ROUTE = '/skill-suggest/ping'

/** How long a generated result is reused for the same Session. */
const RESULT_TTL_MS = 10 * 60 * 1000

/** Below this judged score nothing is worth showing. */
const SILENCE_FLOOR = 40

/** A global-layer catalogue at least this large is usable without an agent read. */
const GLOBAL_FLOOR_FOR_GENERATION = 20

/** How long a failed generation is remembered, so polling cannot retry-storm. */
const FAILURE_TTL_MS = 60 * 1000

/** Maximum rows the card shows. */
const FINAL_COUNT = 3

/** Services this plugin needs before it can activate. */
export const inject = ['skills', 'webServer', 'workingDirectory', 'llm']

/** Whether a skill summary may be surfaced to the model and therefore to us. */
function isModelInvocable(skill) {
  return Boolean(skill && skill.invocation && skill.invocation.modelInvocable)
}

/** Reduce a registry summary to the fields the recommender uses. */
function toRow(skill) {
  return {
    name: skill.name,
    description: skill.description,
    whenToUse: skill.whenToUse ?? null,
    source: skill.source,
    provider: skill.provider,
  }
}

/** Last successful catalogue, or undefined before the first read. */
let catalogue

/** Per-Session recommendation cache. */
const results = new Map()

/** Sessions whose generation is currently in flight. */
const inFlight = new Set()

/**
 * Start generation for a Session unless it is already cached or running.
 * @param ctx - plugin context.
 * @param sessionKey - Session identity.
 */
function kick(ctx, sessionKey) {
  if (!catalogueReady()) return
  const cached = results.get(sessionKey)
  if (cached !== undefined) {
    const ttl = cached.payload.error ? FAILURE_TTL_MS : RESULT_TTL_MS
    if (Date.now() - cached.at < ttl) return
  }
  if (inFlight.has(sessionKey)) return
  inFlight.add(sessionKey)
  void generate(ctx, sessionKey)
    .catch((error) => {
      console.log('[skill-suggest] generation failed:', String(error && error.message ? error.message : error))
    })
    .finally(() => { inFlight.delete(sessionKey) })
}

/**
 * Read one view of the registry and adopt it as the catalogue.
 * @param ctx - plugin context owning the `skills` service.
 * @param options - snapshot options (`cwd` and `scope`).
 * @param origin - diagnostic label for where this read came from.
 */
async function publishFrom(ctx, options, origin) {
  try {
    const snapshot = await ctx.skills.snapshot(options)
    const visible = snapshot.skills.filter(isModelInvocable)
    catalogue = {
      complete: snapshot.complete,
      origin,
      cwd: options.cwd ?? null,
      total: snapshot.skills.length,
      visible: visible.length,
      skills: visible.map(toRow),
    }
  } catch (error) {
    console.log('[skill-suggest] read failed from', origin, String(error && error.message ? error.message : error))
    if (catalogue !== undefined) return
    catalogue = {
      complete: false,
      origin,
      cwd: options.cwd ?? null,
      total: 0,
      visible: 0,
      skills: [],
      error: String(error && error.message ? error.message : error),
    }
  }
}

/** Read the view an agent's own catalogue comes from. */
async function readAgentView(ctx, agent, signal) {
  const cwd = await ctx.workingDirectory.ensure(agent, signal)
  await publishFrom(ctx, { cwd, scope: agent, signal }, 'agent')
}

/**
 * Pick the provider/model for the auxiliary calls: the deployment default when
 * available, otherwise the first registered provider and its first model.
 */
async function resolveModel(ctx) {
  try {
    if (ctx.agentDefaultModel && typeof ctx.agentDefaultModel.currentSelection === 'function') {
      const selection = ctx.agentDefaultModel.currentSelection()
      if (selection && selection.provider && selection.model) return selection
    }
  } catch {
    // Not every profile mounts the default-model plugin; fall through.
  }
  const providers = ctx.llm.listProviders()
  if (providers.length === 0) throw new Error('no LLM provider is registered')
  const provider = providers[0].id
  const models = await ctx.llm.listModels(provider)
  if (models.length === 0) throw new Error('provider ' + provider + ' advertises no models')
  return { provider, model: models[0].id }
}

/** Collect one streamed completion into text. */
async function complete(ctx, selection, request, signal) {
  let text = ''
  let failure = null
  const stream = ctx.llm.stream({
    provider: selection.provider,
    model: selection.model,
    system: request.system,
    messages: [{ role: 'user', content: [{ type: 'text', text: request.user }] }],
    temperature: request.temperature,
    signal,
  })
  for await (const chunk of stream) {
    if (chunk === undefined || chunk === null) continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    if (chunk.type === 'finish') {
      const reason = chunk.reason
      if (reason && reason.kind === 'error') {
        const info = reason.failure || {}
        failure = (info.message || 'model call failed') + (info.code ? ' [' + info.code + ']' : '')
      }
    }
  }
  // A stream that ends in an error finish yields no text; without this the
  // failure looks like an empty answer and gets retried forever.
  if (failure !== null) throw new Error(failure)
  return text
}

/** Extract the first JSON object or array from a model reply. */
function parseJson(text, open, close) {
  if (typeof text !== 'string') return null
  const start = text.indexOf(open)
  const end = text.lastIndexOf(close)
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
}

/** One compact menu line per skill: the routing signal, shortened. */
function menuLine(skill) {
  const text = (skill.whenToUse || skill.description || '').replace(/\s+/g, ' ').trim()
  const cut = text.length > 140 ? text.slice(0, 139) + '…' : text
  return '- ' + skill.name + ': ' + cut
}

/** Skill family: the first dash-separated token of the name. */
function familyOf(name) {
  const dash = name.indexOf('-')
  return dash > 0 ? name.slice(0, dash) : name
}

/**
 * Build a family-balanced menu.
 *
 * A catalogue can be wildly lopsided — a MATLAB-heavy install is ~95% one
 * family — and a menu that mirrors that ratio makes the model and the judge
 * propose almost nothing else. Sampling round-robin across families keeps every
 * capability visible without listing two hundred near-identical entries.
 *
 * @param skills - catalogue rows.
 * @param perFamily - upper bound taken from any one family.
 * @param maxLines - upper bound for the whole menu.
 * @returns balanced menu rows, in family round-robin order.
 */
function buildMenu(skills, perFamily, maxLines) {
  const families = new Map()
  for (const skill of skills) {
    const family = familyOf(skill.name)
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


const GENERATE_SYSTEM = [
  'You propose concrete tasks a user could start today using only the skills listed.',
  'Return JSON only, no prose and no code fences.',
].join(' ')

const JUDGE_SYSTEM = [
  'You rank proposed tasks for a user who just opened a blank chat.',
  'You did not write them and you have no stake in them.',
  'Return JSON only, no prose and no code fences.',
].join(' ')

/** Ask for candidate tasks over the catalogue. */
function buildGeneratePrompt(skills) {
  return [
    'The user has these skills available:',
    '',
    skills.map(menuLine).join('\n'),
    '',
    'Propose 14 to 18 candidate tasks. Each must be something this user could actually start right now',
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
    return [String(i + 1) + '. ' + c.title, '   skills: ' + (c.skills || []).join(', '), '   needs: ' + c.needs].join('\n')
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
    'Score every task from 0 to 100 on:',
    '- executable: could the user start this today without hunting for prerequisites?',
    '- value: is there a real payoff, or is it busywork?',
    '- fit: would a real person plausibly want this as their first action today?',
    'Set verdict to "recommend" for a task worth showing, "maybe" for a reasonable one, and',
    '"reject" only when it is vague, redundant, or needs something the user almost certainly',
    'does not have. Interesting ideas the user might not have thought of are worth showing;',
    'a useful idea does not have to be a certain win.',
    '',
    'Reply with JSON exactly in this shape:',
    '{"judgments":[{"index":1,"executable":0,"value":0,"fit":0,"verdict":"maybe","reason":"short reason in Chinese"}]}',
  ].join('\n')
}

/** Deterministic selection: de-duplicate, cap clusters, keep one maintenance seat. */
function selectRows(candidates, judgments) {
  const byIndex = new Map()
  for (const judgment of judgments) byIndex.set(Number(judgment.index), judgment)

  const scored = []
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]
    const judgment = byIndex.get(i + 1)
    if (judgment === undefined) continue
    const executable = Number(judgment.executable) || 0
    const value = Number(judgment.value) || 0
    const fit = Number(judgment.fit) || 0
    const score = Math.round(executable * 0.4 + value * 0.3 + fit * 0.3)
    scored.push({
      title: String(candidate.title || ''),
      skills: Array.isArray(candidate.skills) ? candidate.skills.filter((s) => typeof s === 'string') : [],
      needs: String(candidate.needs || ''),
      cluster: String(candidate.cluster || 'misc'),
      type: candidate.type === 'maintenance' ? 'maintenance' : 'opportunity',
      score,
      verdict: String(judgment.verdict || 'maybe'),
      reason: String(judgment.reason || ''),
    })
  }

  // Reject explicitly, and anything under the floor.
  const survivors = scored.filter((c) => c.verdict !== 'reject' && c.score >= SILENCE_FLOOR)
  const diagnostics = scored
    .slice()
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((c) => ({ title: c.title, score: c.score, verdict: c.verdict }))
  if (survivors.length === 0) return { rows: [], silent: true, considered: scored.length, diagnostics }

  // Task-level de-duplication: within one cluster, a skill set contained in
  // another is the same task worded differently.
  const deduped = []
  for (const candidate of survivors.sort((a, b) => b.score - a.score)) {
    let conflict = false
    for (const kept of deduped) {
      if (kept.cluster !== candidate.cluster) continue
      if (candidate.skills.length === 0 || kept.skills.length === 0) continue
      const subset = candidate.skills.every((s) => kept.skills.includes(s))
      const superset = kept.skills.every((s) => candidate.skills.includes(s))
      if ((subset || superset) && candidate.skills.length !== kept.skills.length) { conflict = true; break }
    }
    if (!conflict) deduped.push(candidate)
  }

  // One row per cluster, plus a maintenance seat, so the card never shows three
  // near-identical tasks.
  const chosen = []
  const clusters = new Set()
  const maintenance = deduped.find((c) => c.type === 'maintenance')
  if (maintenance !== undefined) {
    chosen.push(maintenance)
    clusters.add(maintenance.cluster)
  }
  for (const candidate of deduped) {
    if (chosen.length >= FINAL_COUNT) break
    if (chosen.includes(candidate)) continue
    if (clusters.has(candidate.cluster)) continue
    chosen.push(candidate)
    clusters.add(candidate.cluster)
  }

  return { rows: chosen.slice(0, FINAL_COUNT), silent: false, considered: scored.length, diagnostics }
}

/**
 * Whether the catalogue is rich enough to generate from.
 *
 * The boot-time read sees only the global layer, which in a profile that mounts
 * `skill-filesystem` per agent preset holds as little as one bundled skill. A
 * generation started from that produces tasks for a catalogue the user does not
 * actually have, so it waits for the agent-scoped read instead — unless the
 * global layer is already substantial, which happens in profiles whose user
 * roots carry the real set.
 *
 * @returns true when generation may run.
 */
function catalogueReady() {
  if (catalogue === undefined || !Array.isArray(catalogue.skills)) return false
  if (catalogue.skills.length === 0) return false
  if (catalogue.origin === 'agent') return true
  return catalogue.skills.length >= GLOBAL_FLOOR_FOR_GENERATION
}

/** Run the whole pipeline for one Session, caching the outcome. */
async function generate(ctx, sessionKey) {
  const cached = results.get(sessionKey)
  if (cached !== undefined) {
    // Failures are cached too, briefly: an un-cached failure makes every poll
    // start another pair of model calls.
    const ttl = cached.payload.error ? FAILURE_TTL_MS : RESULT_TTL_MS
    if (Date.now() - cached.at < ttl) return cached.payload
  }

  if (!catalogueReady()) {
    return { ready: false, reason: 'catalogue not ready', pending: true }
  }

  try {
    const selection = await resolveModel(ctx)
    const skills = buildMenu(catalogue.skills, 6, 90)

    const generated = await complete(ctx, selection, {
      system: GENERATE_SYSTEM,
      user: buildGeneratePrompt(skills),
      temperature: 0.7,
    }, undefined)
    const parsed = parseJson(generated, '{', '}')
    const candidates = parsed && Array.isArray(parsed.candidates) ? parsed.candidates.slice(0, 40) : []
    if (candidates.length === 0) {
      const payload = { ready: false, terminal: true, error: '模型没有返回可解析的候选任务' }
      results.set(sessionKey, { at: Date.now(), payload })
      return payload
    }

    const judged = await complete(ctx, selection, {
      system: JUDGE_SYSTEM,
      user: buildJudgePrompt(candidates),
      temperature: 0.2,
    }, undefined)
    const judgmentDoc = parseJson(judged, '{', '}')
    const judgments = judgmentDoc && Array.isArray(judgmentDoc.judgments) ? judgmentDoc.judgments : []

    const outcome = selectRows(candidates, judgments)
    const payload = {
      ready: true,
      model: selection.provider + '/' + selection.model,
      catalogued: catalogue.visible,
      considered: outcome.considered,
      silent: outcome.silent,
      diagnostics: outcome.diagnostics,
      recommendations: outcome.rows.map((row) => ({
        title: row.title,
        skill: row.skills[0] || '',
        skills: row.skills,
        needs: row.needs,
        score: row.score,
        reason: row.reason,
        prompt: '用 ' + (row.skills[0] || '这个 skill') + ' 帮我做一件事：' + row.title,
      })),
    }
    results.set(sessionKey, { at: Date.now(), payload })
    return payload
  } catch (error) {
    const message = String(error && error.message ? error.message : error)
    console.log('[skill-suggest] generation failed:', message)
    const payload = { ready: false, terminal: true, error: message }
    results.set(sessionKey, { at: Date.now(), payload })
    return payload
  }
}

/** JSON response helper. */
function json(res, body, status = 200) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

export async function apply(ctx) {
  await publishFrom(ctx, { cwd: process.cwd() }, 'global')

  ctx.on('agent/created', (payload) => {
    const agent = payload && payload.agent
    if (agent === undefined) return
    const read = () => {
      void readAgentView(ctx, agent, payload.signal)
        .then(() => {
          // Warm the recommendations while the user is still reading the blank
          // page: two model calls take far longer than one page load.
          if (agent.id) kick(ctx, agent.id)
        })
        .catch((error) => {
          console.log('[skill-suggest] agent read failed:', String(error && error.message ? error.message : error))
        })
    }
    read()
    ctx.effect(() => ctx.on('skills/change', read))
  })

  ctx.on('webserver/index-inject', (table) => {
    if (catalogue === undefined) return
    table.push({ kind: 'global', name: GLOBAL_KEY, value: catalogue })
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PING_ROUTE,
    handler: (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('pong') },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SKILLS_ROUTE,
    handler: (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (catalogue === undefined) { json(res, { pending: true }, 503); return }
      json(res, catalogue)
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: RECOMMEND_ROUTE,
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      const url = new URL(req.url ?? '/', 'http://x')
      const sessionKey = url.searchParams.get('session') || 'default'
      const cached = results.get(sessionKey)
      if (cached !== undefined) {
        const ttl = cached.payload.error ? FAILURE_TTL_MS : RESULT_TTL_MS
        if (Date.now() - cached.at < ttl) {
          json(res, cached.payload)
          return
        }
      }
      if (!catalogueReady()) {
        // Not an error: the agent-scoped read has not landed yet. The client
        // keeps polling and generation starts on a later request.
        json(res, { ready: false, pending: true, reason: 'catalogue not ready' }, 202)
        return
      }
      // Never block the page on two model calls: start the work and let the
      // caller poll, which is what the warm-up path does too.
      kick(ctx, sessionKey)
      json(res, { ready: false, pending: true }, 202)
    },
  }))
}
