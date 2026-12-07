/**
 * Host half of the skill-suggest bundle.
 *
 * Pipeline for one blank Session:
 *   1. read the agent-scoped skill catalogue (DSH owns discovery and policy),
 *   2. drop skills the model cannot invoke,
 *   3. build a family-balanced menu,
 *   4. let a semantic backend turn the menu into candidate tasks,
 *   5. let a semantic backend score them,
 *   6. pick the final rows with deterministic rules (cluster cap, one
 *      maintenance seat, task-level de-duplication, and permission to return
 *      nothing).
 *
 * Steps 4–5 are swappable per phase: `rules` needs no model at all, `llm` is a
 * constrained auxiliary call. See `docs/DESIGN-semantic-layer.md`.
 */

import { buildMenu, createLlm, createRules, familyOf } from './semantic.js'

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

/** How long a failed generation is remembered, so polling cannot retry-storm. */
const FAILURE_TTL_MS = 60 * 1000

/** Below this judged score nothing is worth showing. */
const SILENCE_FLOOR = 40

/** Maximum rows the card shows. */
const FINAL_COUNT = 3

/** A global-layer catalogue at least this large is usable without an agent read. */
const GLOBAL_FLOOR_FOR_GENERATION = 20

/** Menu shape: at most this many rows per family, and this many rows overall. */
const MENU_PER_FAMILY = 6
const MENU_MAX_LINES = 90

/** Round cooldown before the same cluster may lead again. */
const CLUSTER_COOLDOWN_MS = 30 * 60 * 1000

/** How many recent rounds count as "already shown" for novelty scoring. */
const RECENT_ROUNDS = 3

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

/** Skill names shown in recent rounds, for novelty scoring. */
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
 * Whether the catalogue is rich enough to generate from.
 *
 * The boot-time read sees only the global layer, which in a profile that mounts
 * `skill-filesystem` per agent preset holds as little as one bundled skill. A
 * generation started from that produces tasks for a catalogue the user does not
 * actually have, so it waits for the agent-scoped read instead — unless the
 * global layer is already substantial.
 *
 * @returns true when generation may run.
 */
function catalogueReady() {
  if (catalogue === undefined || !Array.isArray(catalogue.skills)) return false
  if (catalogue.skills.length === 0) return false
  if (catalogue.origin === 'agent') return true
  return catalogue.skills.length >= GLOBAL_FLOOR_FOR_GENERATION
}

/**
 * Pick the provider/model for auxiliary calls: the deployment default when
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

/**
 * Stream one completion and collect its text.
 * An `error` finish carries no text, so it is raised rather than silently
 * returned as an empty answer.
 *
 * @param ctx - plugin context owning `llm`.
 * @param selection - provider/model pair.
 * @param request - system, user, temperature.
 * @returns the assembled text.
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
  if (failure !== null) throw new Error(failure)
  return text
}

/** Remember what was shown, so the next round can prefer something new. */
function recordRound(rows) {
  recentRounds.push(new Set(rows.flatMap((row) => row.skills)))
  while (recentRounds.length > RECENT_ROUNDS) recentRounds.shift()
  const now = Date.now()
  for (const row of rows) clusterLastUsed.set(row.cluster, now)
}

/** Skill names shown recently. */
function recentlyShown() {
  const set = new Set()
  for (const round of recentRounds) for (const name of round) set.add(name)
  return set
}

/**
 * Deterministic selection: de-duplicate, cap clusters, keep one maintenance seat.
 * @param candidates - proposed tasks.
 * @param judgments - scores keyed by 1-based candidate index.
 * @returns chosen rows plus diagnostics.
 */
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
    scored.push({
      title: String(candidate.title || ''),
      skills: Array.isArray(candidate.skills) ? candidate.skills : [],
      needs: String(candidate.needs || ''),
      cluster: String(candidate.cluster || familyOf(candidate.skills[0] || 'misc')),
      type: candidate.type === 'maintenance' ? 'maintenance' : 'opportunity',
      score: Math.round(executable * 0.4 + value * 0.3 + fit * 0.3),
      verdict: String(judgment.verdict || 'maybe'),
      reason: String(judgment.reason || ''),
    })
  }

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

/** Run the whole pipeline for one Session, caching the outcome. */
async function generate(ctx, options, sessionKey) {
  const cached = results.get(sessionKey)
  if (cached !== undefined) {
    const ttl = cached.payload.error ? FAILURE_TTL_MS : RESULT_TTL_MS
    if (Date.now() - cached.at < ttl) return cached.payload
  }

  if (!catalogueReady()) {
    return { ready: false, reason: 'catalogue not ready', pending: true }
  }

  try {
    const rules = createRules()
    const llm = createLlm({ complete })
    const polisher = options.polish === 'llm' ? llm : rules
    const judge = options.judge === 'llm' ? llm : rules
    const needsModel = options.polish === 'llm' || options.judge === 'llm'
    const selection = needsModel ? await resolveModel(ctx) : { provider: '', model: '' }

    const clusters = polisher.cluster(catalogue.skills)
    const menu = buildMenu(catalogue.skills, clusters, MENU_PER_FAMILY, MENU_MAX_LINES)

    const candidates = await polisher.polish(ctx, selection, menu)
    if (candidates.length === 0) {
      const payload = { ready: false, terminal: true, error: '没有产生候选任务' }
      results.set(sessionKey, { at: Date.now(), payload })
      return payload
    }

    const judgments = await judge.judge(ctx, selection, candidates, {
      recentSkills: recentlyShown(),
      clusterLastUsed,
      clusterCooldownMs: CLUSTER_COOLDOWN_MS,
      now: Date.now(),
    })

    const outcome = selectRows(candidates, judgments)
    if (!outcome.silent) recordRound(outcome.rows)

    const payload = {
      ready: true,
      backend: { polish: polisher.name, judge: judge.name },
      model: needsModel ? selection.provider + '/' + selection.model : null,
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

/**
 * Start generation for a Session unless it is already cached or running.
 * @param ctx - plugin context.
 * @param options - resolved backend choice.
 * @param sessionKey - Session identity.
 */
function kick(ctx, options, sessionKey) {
  if (!catalogueReady()) return
  const cached = results.get(sessionKey)
  if (cached !== undefined) {
    const ttl = cached.payload.error ? FAILURE_TTL_MS : RESULT_TTL_MS
    if (Date.now() - cached.at < ttl) return
  }
  if (inFlight.has(sessionKey)) return
  inFlight.add(sessionKey)
  void generate(ctx, options, sessionKey)
    .catch((error) => {
      console.log('[skill-suggest] generation failed:', String(error && error.message ? error.message : error))
    })
    .finally(() => { inFlight.delete(sessionKey) })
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
 * @param ctx - plugin context.
 * @param config - `polish` and `judge` choose a semantic backend each; both
 *   default to `rules`, which needs no model.
 */
export async function apply(ctx, config = {}) {
  const options = {
    polish: config.polish === 'llm' ? 'llm' : 'rules',
    judge: config.judge === 'llm' ? 'llm' : 'rules',
  }

  await publishFrom(ctx, { cwd: process.cwd() }, 'global')

  ctx.on('agent/created', (payload) => {
    const agent = payload && payload.agent
    if (agent === undefined) return
    const read = () => {
      void readAgentView(ctx, agent, payload.signal)
        .then(() => {
          // Warm the recommendations while the user is still on the blank page.
          if (agent.id) kick(ctx, options, agent.id)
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
        json(res, { ready: false, pending: true, reason: 'catalogue not ready' }, 202)
        return
      }
      // Never block the page on model calls: start the work and let the caller poll.
      kick(ctx, options, sessionKey)
      json(res, { ready: false, pending: true }, 202)
    },
  }))
}
