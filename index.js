/**
 * Host half of the skill-recommend bundle.
 *
 * Two stages, deliberately separated:
 *
 *   POOL     — build once per catalogue: balanced menu → candidates → intrinsic
 *              scores. This is the expensive stage and the only one that may
 *              call a model.
 *   SELECT   — pick a few rows from the pool. Cheap, repeatable, and the place
 *              where "already shown" and "this cluster just led" belong,
 *              because those depend on the moment rather than the task.
 *
 * That split is what makes "换一换" a reshuffle instead of a regeneration: the
 * user browses the pool, and only the selection cursor moves.
 */

import { buildMenu, createLlm, createRules, familyOf, humanizeTitle } from './semantic.js'
import { embedClusters } from './embedding.js'
import { lexicalClusters } from './lexical.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import z from '@deepseek-ai/schemastery'

/**
 * Editable configuration.
 *
 * Declaring this schema is what makes the row's config validatable and lets the
 * Settings section show the same fields the host reads. Saving goes through the
 * config editor, never by rewriting the profile patch by hand.
 */
export const Config = z.object({
  polish: z.string().default('rules').description(
    '生成候选：rules（不调用模型）或 llm（每次建池调用一次）。',
  ),
  judge: z.string().default('rules').description(
    '独立打分：rules（关键词信号）或 llm（第二次模型调用）。',
  ),
  cluster: z.string().default('lexical').description(
    '分族方式：lexical（TF-IDF，无需下载）或 embed（本地句向量模型）。',
  ),
  embedModel: z.string().default('Xenova/multilingual-e5-small').description(
    'cluster 为 embed 时使用的 Hugging Face 模型。',
  ),
})



/** Global carrying the boot-time catalogue. */
const GLOBAL_KEY = '__SKILL_RECOMMEND_CATALOG__'

/** Live catalogue. */
const SKILLS_ROUTE = '/skill-recommend/skills'

/** Pool-backed recommendations for one Session. */
const RECOMMEND_ROUTE = '/skill-recommend/recommend'

/** Plain-handler dispatch probe. */
const PING_ROUTE = '/skill-recommend/ping'
const CONFIG_ROUTE = '/skill-recommend/config'

/** How long a built pool is reused before the daily automatic refresh. */
const POOL_TTL_MS = 24 * 60 * 60 * 1000

/** How long a failed pool build is remembered, so polling cannot retry-storm. */
const FAILURE_TTL_MS = 60 * 1000

/** Below this judged score nothing is worth showing. */
const SILENCE_FLOOR = 40

/** A task scoring under this on "could the skill do it" is dropped outright. */
const CAPABILITY_FLOOR = 45

/** Rows the card shows. */
const FINAL_COUNT = 3

/** How many top-scoring candidates the shuffle may rotate within. */
const POOL_WINDOW = 12

/** A global-layer catalogue at least this large is usable without an agent read. */
const GLOBAL_FLOOR_FOR_GENERATION = 20

/** Menu shape. */
const MENU_PER_FAMILY = 4
const MENU_MAX_LINES = 60

/** Round cooldown before the same cluster may lead again. */
const CLUSTER_COOLDOWN_MS = 30 * 60 * 1000

/** How many recent rounds count as "already shown". */
const RECENT_ROUNDS = 3

/** Penalties applied at selection time, not baked into the pool. */
const NOVELTY_PENALTY = 25
const CLUSTER_COOLDOWN_PENALTY = 12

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

/** Last successful catalogue. */
let catalogue

/** Built pool: scored candidates plus the backend that produced them. */
let pool

/** Pool build error, remembered briefly. */
let poolFailure

/** Whether a pool build is running. */
let poolBuilding = false

/** Per-Session selection cursor. */
const sessions = new Map()

/** Skill names shown in recent rounds. */
const recentRounds = []

/** Cluster label → timestamp it last led a round. */
const clusterLastUsed = new Map()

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
    console.log('[skill-recommend] read failed from', origin, String(error && error.message ? error.message : error))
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
 * Whether the catalogue is rich enough to build a pool from.
 *
 * The boot-time read sees only the global layer, which in a profile that mounts
 * `skill-filesystem` per agent preset holds as little as one bundled skill.
 *
 * @returns true when a pool may be built.
 */
function catalogueReady() {
  if (catalogue === undefined || !Array.isArray(catalogue.skills)) return false
  if (catalogue.skills.length === 0) return false
  if (catalogue.origin === 'agent') return true
  return catalogue.skills.length >= GLOBAL_FLOOR_FOR_GENERATION
}

/**
 * Identity of the workspace-independent part of the catalogue.
 *
 * The signature must be built from the skill names, not their count: two
 * workspaces that happen to share a count would otherwise share a pool built
 * from entirely different skills. Project-scoped skills are excluded, because
 * they change with the workspace and would force a rebuild on every switch —
 * they are merged at selection time instead.
 *
 * @returns a stable signature for the baseline skill set.
 */
function baselineSkills() {
  if (catalogue === undefined) return []
  return catalogue.skills.filter((skill) => !String(skill.source || '').startsWith('project'))
}

/** Project-scoped skills of the current catalogue. */
function overlaySkills() {
  if (catalogue === undefined) return []
  return catalogue.skills.filter((skill) => String(skill.source || '').startsWith('project'))
}

/**
 * Signature of the baseline set.
 * @param baseline - baseline skills.
 * @returns a stable string, order-independent.
 */
function signatureOf(baseline) {
  const names = baseline.map((skill) => skill.name).sort()
  let hash = 2166136261
  for (const name of names) {
    for (let i = 0; i < name.length; i += 1) {
      hash ^= name.charCodeAt(i)
      hash = Math.imul(hash, 16777619)
    }
    hash ^= 44
    hash = Math.imul(hash, 16777619)
  }
  return String(names.length) + ':' + (hash >>> 0).toString(36)
}

/** Pick the provider/model for auxiliary calls. */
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

/**
 * Stream one completion and collect its text.
 * An `error` finish carries no text, so it is raised rather than returned empty.
 */
async function complete(ctx, selection, request) {
  let text = ''
  let failure = null
  const stream = ctx.llm.stream({
    provider: selection.provider,
    model: selection.model,
    system: request.system,
    messages: [{ role: 'user', content: [{ type: 'text', text: request.user }] }],
    temperature: request.temperature,
    // Reasoning is the bulk of the output bill: measured on these prompts the
    // polish call produced 4121 output tokens for ten short titles. Both
    // auxiliary calls are simple transformations, so reasoning is turned off.
    reasoningEffort: 'off',
  })
  for await (const chunk of stream) {
    if (chunk === undefined || chunk === null) continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    if (chunk.type === 'usage') console.log('[usage]', JSON.stringify(chunk.usage))
    if (chunk.type === 'finish') {
      const reason = chunk.reason
      if (reason && reason.kind === 'error') {
        const info = reason.failure || {}
        failure = (info.message || 'model call failed') + (info.code ? ' [' + info.code + ']' : '')
      }
    }
  }
  if (failure !== null) throw new Error(failure)
  return text
}

/** Skill names shown recently, across Sessions. */
function recentlyShown() {
  const set = new Set()
  for (const round of recentRounds) for (const name of round) set.add(name)
  return set
}

/** Remember a round so the next selection prefers something new. */
function recordRound(rows) {
  recentRounds.push(new Set(rows.flatMap((row) => row.skills)))
  while (recentRounds.length > RECENT_ROUNDS) recentRounds.shift()
  const now = Date.now()
  for (const row of rows) clusterLastUsed.set(row.cluster, now)
}

/**
 * Build the pool: candidates plus intrinsic scores.
 *
 * Nothing moment-dependent is computed here — the same pool serves every
 * Session and every shuffle until the catalogue changes or the TTL expires.
 *
 * @param ctx - plugin context.
 * @param options - backend choice.
 * @returns the pool.
 */
async function buildPool(ctx, options) {
  const rules = createRules()
  const llm = createLlm({ complete })
  const polisher = options.polish === 'llm' ? llm : rules
  const judge = options.judge === 'llm' ? llm : rules
  const needsModel = options.polish === 'llm' || options.judge === 'llm'
  const selection = needsModel ? await resolveModel(ctx) : { provider: '', model: '' }

  const baseline = baselineSkills()

  // Families are lexical by default and embedding-backed on request.
  // Only an embedding-model failure reaches the lexical fallback; nothing
  // needs to be installed for it.
  let clusters
  if (options.cluster === 'embed') {
    clusters = await embedClusters(baseline, { model: options.embedModel })
  } else if (options.cluster === 'lexical') {
    clusters = lexicalClusters(baseline)
  }
  if (clusters === undefined) clusters = lexicalClusters(baseline)
  const menu = buildMenu(baseline, clusters, MENU_PER_FAMILY, MENU_MAX_LINES)
  const candidates = await polisher.polish(ctx, selection, menu)

  // The judge must see what each skill actually does; without it, it can only
  // judge whether a task sounds plausible, not whether the skill can do it.
  const hints = new Map()
  for (const skill of baseline) {
    const raw = (skill.whenToUse || skill.description || '').replace(/\s+/g, ' ').trim()
    hints.set(skill.name, raw.length > 160 ? raw.slice(0, 159) + '…' : raw)
  }
  for (const candidate of candidates) {
    const own = {}
    for (const name of candidate.skills) {
      const hint = hints.get(name)
      if (hint !== undefined) own[name] = hint
    }
    candidate.hints = own
  }

  const judgments = await judge.judge(ctx, selection, candidates)

  const byIndex = new Map()
  for (const judgment of judgments) byIndex.set(Number(judgment.index), judgment)

  const scored = []
  for (let i = 0; i < candidates.length; i += 1) {
    const judgment = byIndex.get(i + 1)
    if (judgment === undefined) continue
    const candidate = candidates[i]
    const executable = Number(judgment.executable) || 0
    const value = Number(judgment.value) || 0
    const fit = Number(judgment.fit) || 0
    const capability = Number(judgment.capability ?? judgment.k) || 0
    // A task the named skill cannot carry out is worth nothing however
    // attractive it reads, so capability gates the row outright.
    const usable = judgment.verdict !== 'reject' && capability >= CAPABILITY_FLOOR
    scored.push({
      title: String(candidate.title || ''),
      skills: Array.isArray(candidate.skills) ? candidate.skills : [],
      needs: String(candidate.needs || ''),
      cluster: String(candidate.cluster || familyOf(candidate.skills[0] || 'misc')),
      type: candidate.type === 'maintenance' ? 'maintenance' : 'opportunity',
      capability,
      score: Math.round(executable * 0.3 + value * 0.2 + fit * 0.25 + capability * 0.25),
      verdict: usable ? String(judgment.verdict || 'maybe') : 'reject',
      reason: String(judgment.reason || ''),
    })
  }

  return {
    at: Date.now(),
    signature: poolKey(options),
    backend: { polish: polisher.name, judge: judge.name },
    model: needsModel ? selection.provider + '/' + selection.model : null,
    catalogued: catalogue.visible,
    scored,
  }
}

/**
 * Identity of a pool: which skills, and which backends produced them.
 *
 * Including the backend choices matters — a pool built with `embed` clustering
 * and a model judge is not interchangeable with one built from prefixes, so a
 * config change must invalidate it rather than silently reuse it.
 *
 * @param options - resolved backend choice.
 * @returns a stable cache key.
 */
function poolKey(options) {
  return [
    signatureOf(baselineSkills()),
    options.cluster,
    options.embedModel,
    options.polish,
    options.judge,
  ].join('|')
}
/** Directory holding the on-disk pool cache. */
function poolCacheDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'cache', 'skill-recommend')
}

/** One cache file per catalogue signature. */
function poolCacheFile(signature) {
  // ':' is not a legal character in a Windows file name: it opens an alternate
  // data stream, which writes JSON into a hidden stream of a zero-byte file.
  return join(poolCacheDir(), 'pool-' + signature.replace(/[^a-zA-Z0-9._-]/g, '_') + '.json')
}

/**
 * Restore a pool built by an earlier process.
 *
 * Without this every DSH restart costs a full build — two model calls plus the
 * embedding pass — at exactly the moment the user opens a blank chat.
 *
 * @returns nothing; sets `pool` when a valid cache exists.
 */
async function hydratePool(options) {
  if (pool !== undefined) return
  if (!catalogueReady()) return
  const signature = poolKey(options)
  try {
    const raw = await readFile(poolCacheFile(signature), 'utf8')
    const saved = JSON.parse(raw)
    if (!saved || saved.signature !== signature) return
    if (!(Date.now() - Number(saved.at) < POOL_TTL_MS)) return
    if (!Array.isArray(saved.scored) || saved.scored.length === 0) return
    pool = saved
    console.log('[skill-recommend] pool restored from cache:', String(saved.scored.length), 'candidates')
  } catch {
    // No usable cache: the build path handles it.
  }
}

/** Write the pool so the next process can restore it. */
async function persistPool(built) {
  try {
    await mkdir(poolCacheDir(), { recursive: true })
    await writeFile(poolCacheFile(built.signature), JSON.stringify(built), 'utf8')
  } catch (error) {
    console.log('[skill-recommend] pool cache write failed:', String(error && error.message ? error.message : error))
  }
}

/** Start a pool build unless one is already running. */
function kickPool(ctx, options) {
  if (!catalogueReady()) return
  if (poolBuilding) return
  const signature = poolKey(options)
  if (pool !== undefined && pool.signature === signature && Date.now() - pool.at < POOL_TTL_MS) return
  if (poolFailure !== undefined && Date.now() - poolFailure.at < FAILURE_TTL_MS) return

  poolBuilding = true
  void buildPool(ctx, options)
    .then((built) => { pool = built; poolFailure = undefined; return persistPool(built) })
    .catch((error) => {
      const message = String(error && error.message ? error.message : error)
      console.log('[skill-recommend] pool build failed:', message)
      poolFailure = { at: Date.now(), message }
    })
    .finally(() => { poolBuilding = false })
}

/**
 * Pick rows from the pool.
 *
 * Novelty and cluster cooldown are applied here, so moving the cursor to a
 * different slice of the pool is all a shuffle costs.
 *
 * @param built - the pool.
 * @param session - per-Session state carrying the rotation offset.
 * @param shuffle - whether the caller asked for a different slice.
 * @returns chosen rows, or a silent result.
 */
/**
 * Candidate rows for the project-scoped skills of the current workspace.
 *
 * These are deliberately built with the rule backend even when the global pool
 * uses a model: the overlay changes on every workspace switch, and paying a
 * model call per switch would make the pool split pointless. The overlay is
 * usually one or two skills.
 *
 * @returns overlay candidate rows with intrinsic scores.
 */
function overlayCandidates() {
  const skills = overlaySkills()
  if (skills.length === 0) return []
  const clusters = lexicalClusters(skills)
  const menu = buildMenu(skills, clusters, MENU_PER_FAMILY, MENU_MAX_LINES)
  const rows = []
  for (const skill of menu) {
    const text = skill.whenToUse || skill.description || ''
    rows.push({
      title: humanizeTitle(text, 44) || skill.name,
      skills: [skill.name],
      needs: '',
      cluster: familyOf(skill.name),
      type: 'opportunity',
      score: 58,
      verdict: 'maybe',
      reason: '工作区专属，规则评分',
    })
  }
  return rows
}

/**
 * Pick rows from the pool.
 *
 * Eligibility uses the intrinsic score only. Novelty and cluster cooldown
 * reorder the survivors but never remove them: folding "already shown" into
 * survival made the pool shrink on every shuffle, because each round recorded
 * what it had just shown and pushed those rows under the floor — a few shuffles
 * later nothing was eligible and the card vanished. Browsing a pool must not
 * consume it.
 *
 * @param built - the pool.
 * @param session - per-Session state carrying the rotation cursor.
 * @param shuffle - whether the caller asked for a different slice.
 * @returns chosen rows, or a silent result when nothing passes on merit.
 */
export function selectFromPool(built, session, shuffle) {
  const now = Date.now()
  const shown = recentlyShown()

  // Workspace overlay: cheap, so a workspace switch never rebuilds the pool.
  const pool = built.scored.concat(overlayCandidates())

  const eligible = pool
    .filter((candidate) => candidate.verdict !== 'reject'
      && candidate.score >= SILENCE_FLOOR
      && (candidate.capability ?? 100) >= CAPABILITY_FLOOR)
    .map((candidate) => {
      let effective = candidate.score
      if (candidate.skills.some((name) => shown.has(name))) effective -= NOVELTY_PENALTY
      const last = clusterLastUsed.get(candidate.cluster)
      if (last !== undefined && now - last < CLUSTER_COOLDOWN_MS) effective -= CLUSTER_COOLDOWN_PENALTY
      return { ...candidate, effective }
    })
    .sort((a, b) => b.effective - a.effective || a.title.localeCompare(b.title))

  if (eligible.length === 0) return { rows: [], silent: true }

  const window = eligible.slice(0, POOL_WINDOW)
  const size = window.length
  // A caller-supplied cursor wins, so a retried request cannot advance twice.
  if (typeof session.cursor === 'number') session.offset = session.cursor
  else if (shuffle) session.offset = (session.offset + 1) % size
  const offset = session.offset % size
  const rotated = window.slice(offset).concat(window.slice(0, offset))

  // One row per cluster, plus a maintenance seat when the pool offers one.
  const chosen = []
  const clusters = new Set()
  // One row per skill as well: the model can propose two different tasks from
  // the same skill, and showing both wastes a third of the card.
  const usedSkills = new Set()
  const maintenance = rotated.find((candidate) => candidate.type === 'maintenance')
  if (maintenance !== undefined) {
    chosen.push(maintenance)
    clusters.add(maintenance.cluster)
    for (const name of maintenance.skills || []) usedSkills.add(name)
  }
  for (const candidate of rotated) {
    if (chosen.length >= FINAL_COUNT) break
    if (chosen.includes(candidate)) continue
    if (clusters.has(candidate.cluster)) continue
    if ((candidate.skills || []).some((name) => usedSkills.has(name))) continue
    chosen.push(candidate)
    clusters.add(candidate.cluster)
    for (const name of candidate.skills || []) usedSkills.add(name)
  }

  return { rows: chosen.slice(0, FINAL_COUNT), silent: false }
}

/** Shape one response from a selection. */
function toPayload(built, session, shuffle) {
  if (poolFailure !== undefined && Date.now() - poolFailure.at < FAILURE_TTL_MS) {
    return { ready: false, terminal: true, error: poolFailure.message }
  }
  const outcome = selectFromPool(built, session, shuffle)
  if (!outcome.silent) recordRound(outcome.rows)
  return {
    ready: true,
    backend: built.backend,
    model: built.model,
    catalogued: built.catalogued,
    pooled: built.scored.length,
    considered: built.scored.length,
    silent: outcome.silent,
    offset: session.offset,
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
}

/** Per-Session state. */
function sessionState(key) {
  let state = sessions.get(key)
  if (state === undefined) {
    state = { offset: 0, cursor: undefined }
    sessions.set(key, state)
    // Session ids are unbounded and never reused; keep the cursor table small.
    if (sessions.size > 500) {
      const oldest = sessions.keys().next()
      if (!oldest.done) sessions.delete(oldest.value)
    }
  }
  return state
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

/**
 * Read a small JSON request body.
 * @param req - the HTTP request.
 * @returns the parsed object, or an empty object when unreadable.
 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 16384) return {}
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

/** Values the Settings section may write. */
const CONFIG_CHOICES = {
  polish: ['rules', 'llm'],
  judge: ['rules', 'llm'],
  cluster: ['lexical', 'embed'],
}

/**
 * Validate one requested config change.
 * @param body - `{ field, value }` from the client.
 * @returns `{ value }` to merge, or `{ error }`.
 */
function sanitizeConfigChange(body) {
  const field = typeof body.field === 'string' ? body.field : ''
  const raw = typeof body.value === 'string' ? body.value.trim() : ''
  if (field === 'embedModel') {
    if (raw.length === 0 || raw.length > 200) return { error: '模型 ID 不能为空，且不超过 200 字符' }
    return { value: { embedModel: raw } }
  }
  const allowed = CONFIG_CHOICES[field]
  if (allowed === undefined) return { error: '未知配置项：' + field }
  if (!allowed.includes(raw)) return { error: field + ' 只能是 ' + allowed.join(' / ') }
  return { value: { [field]: raw } }
}

/**
 * @param ctx - plugin context.
 * @param config - `polish` and `judge` choose a semantic backend each; both
 *   default to `rules`, which needs no model.
 */
export async function apply(ctx, config = {}) {
  const options = {
    polish: config.polish === 'llm' ? 'llm' : 'rules',
    judge: config.judge === 'llm' ? 'llm' : 'rules',
    cluster: config.cluster === 'embed' ? 'embed' : 'lexical',
    embedModel: typeof config.embedModel === 'string' && config.embedModel.length > 0
      ? config.embedModel
      : 'Xenova/multilingual-e5-small',
  }

  await publishFrom(ctx, { cwd: process.cwd() }, 'global')

  ctx.on('agent/created', (payload) => {
    const agent = payload && payload.agent
    if (agent === undefined) return
    const read = () => {
      void readAgentView(ctx, agent, payload.signal)
        .then(async () => {
          // A pool built by an earlier process costs nothing to reuse; only an
          // empty or stale cache falls through to a build.
          await hydratePool(options)
          // Warm the pool while the user is still on the blank page.
          kickPool(ctx, options)
        })
        .catch((error) => {
          console.log('[skill-recommend] agent read failed:', String(error && error.message ? error.message : error))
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
    path: CONFIG_ROUTE,
    handler: async (req, res) => {
      if (req.method === 'GET') {
        json(res, {
          config: options,
          writable: ctx.get('configEditor') !== undefined && ctx.fiber.entry !== undefined,
        })
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }

      const change = sanitizeConfigChange(await readJsonBody(req))
      if (change.error !== undefined) { json(res, { ok: false, error: change.error }, 400); return }

      const editor = ctx.get('configEditor')
      const entry = ctx.fiber.entry
      if (editor === undefined || entry === undefined) {
        json(res, { ok: false, error: '当前 profile 不支持保存配置' }, 501)
        return
      }

      // Answer before writing: the editor restarts this plugin so `apply` can
      // rebuild its state, and that restart would cut an in-flight response.
      json(res, { ok: true, saved: change.value })
      setImmediate(() => {
        void editor.edit(entry, (current) => ({ ...current, ...change.value }))
          .catch((error) => {
            console.log('[skill-recommend] config save failed:', String(error && error.message ? error.message : error))
          })
      })
    },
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
      const shuffle = url.searchParams.get('shuffle') === '1'
      // "Think again": drop the pool and rebuild. This is the only path that may
      // spend a model call, so it is explicit rather than implicit.
      const rebuild = url.searchParams.get('rebuild') === '1'
      const cursorParam = url.searchParams.get('cursor')

      await hydratePool(options)
      const state = sessionState(sessionKey)
      state.cursor = cursorParam !== null && cursorParam !== '' && !Number.isNaN(Number(cursorParam))
        ? Math.max(0, Math.trunc(Number(cursorParam)))
        : undefined

      if (rebuild) {
        pool = undefined
        poolFailure = undefined
      } else if (poolFailure !== undefined && Date.now() - poolFailure.at < FAILURE_TTL_MS) {
        json(res, { ready: false, terminal: true, error: poolFailure.message })
        return
      }

      const fresh = !rebuild
        && pool !== undefined
        && pool.signature === poolKey(options)
        && Date.now() - pool.at < POOL_TTL_MS

      if (!fresh) {
        // A shuffle must not trigger a rebuild: there is nothing to reshuffle yet.
        const ready = catalogueReady()
        kickPool(ctx, options)
        json(res, { ready: false, pending: true, reason: ready ? 'pool building' : 'catalogue not ready' }, 202)
        return
      }

      json(res, toPayload(pool, state, shuffle))
    },
  }))
}

