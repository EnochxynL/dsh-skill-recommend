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
import { candidateFromSkill, createProviders } from './providers.js'
import { scoreCandidates, selectRows } from './scoring.js'
import { applySignal, decayProfile, emptyProfile, profileAdjustment, profileSummary } from './profile.js'
import { answerProbe, chooseProbe, emptyProbes, probeAllowed } from './probe.js'
import { emptyLibrary, removeFromLibrary, saveToLibrary } from './library.js'
import { applyTemporalGate } from './temporal.js'
import { choiceQuestion } from './decision.js'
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
const FEEDBACK_ROUTE = '/skill-recommend/feedback'
const PROBE_ROUTE = '/skill-recommend/probe'
const LIBRARY_ROUTE = '/skill-recommend/library'

/** How long a built pool is reused before the daily automatic refresh. */
const POOL_TTL_MS = 24 * 60 * 60 * 1000

/** How long a failed pool build is remembered, so polling cannot retry-storm. */
const FAILURE_TTL_MS = 60 * 1000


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


/** How many recent rounds count as "already shown". */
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

/** Candidate ids shown in recent rounds. */
const recentRounds = []

/**
 * Permanent ledger of everything ever shown, id → first-shown timestamp.
 *
 * Deliberately a ledger rather than a scan of recent events: a time window
 * forgets what a user saw three weeks ago, and then recommends it again.
 */
let seenItems = {}

/** Small user profile: what this user picks up and pushes away. */
let profile = emptyProfile()

/** Probe questions already asked, and their cooldowns. */
let probes = emptyProbes()

/** Saved suggestions. */
let library = emptyLibrary()

/** Upper bound on the ledger; the oldest half is dropped when it overflows. */
const SEEN_LIMIT = 5000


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
  void rememberCwd(cwd)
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

/** Remember a round so the next selection prefers something new. */
function recordRound(rows) {
  recentRounds.push(new Set(rows.map((row) => row.id)))
  while (recentRounds.length > RECENT_ROUNDS) recentRounds.shift()
  const now = Date.now()
  for (const row of rows) {
    seenItems[row.id] = now
  }
  void persistSeen()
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
/**
 * Topics whose evidence is thin enough to be worth asking about.
 *
 * @param profile - user profile.
 * @param probes - probe store.
 * @param now - current time.
 * @returns topic ids, most doubtful first.
 */
function ambiguousTopics(profile, probes, now) {
  const topics = []
  for (const [topic, entry] of Object.entries(profile.dislikes || {})) {
    if (entry.weight >= 3 || entry.count > 1) continue
    if (!probeAllowed(probes, topic, now)) continue
    topics.push(topic)
  }
  return topics.sort((a, b) => (profile.dislikes[b].weight ?? 0) - (profile.dislikes[a].weight ?? 0))
}

/**
 * Build the pool: candidates from every available provider, scored.
 *
 * Providers own their data access and any model calls they need; the core only
 * scores and selects. A provider that fails contributes nothing and does not
 * fail the build, so one broken source cannot empty the card.
 *
 * @param ctx - plugin context.
 * @param options - resolved backend choices.
 * @returns the pool.
 */
async function buildPool(ctx, options) {
  let meta = { backend: { polish: options.polish, judge: options.judge }, model: null }
  const providers = createProviders({
    getCatalogue: () => catalogue,
    getOptions: () => options,
    getProfileSummary: () => profileSummary(profile),
    complete,
    resolveModel,
    reportMeta: (next) => { meta = { ...meta, ...next } },
  })

  const results = await Promise.allSettled(providers.map((provider) => provider.fetch(ctx)))
  const candidates = []
  const used = []
  for (let i = 0; i < results.length; i += 1) {
    const result = results[i]
    const provider = providers[i]
    if (result.status === 'fulfilled') {
      if (result.value.length > 0) {
        candidates.push(...result.value)
        used.push(provider.id)
      }
    } else {
      console.log('[skill-recommend] provider failed:', provider.id, String(result.reason && result.reason.message ? result.reason.message : result.reason))
    }
  }

  // Exploration quota: mark a tenth of the never-shown candidates as explore.
  //
  // Without this the serendipity dimension is dead weight — every candidate is
  // "normal", the 0.20 weight never fires, and the card only ever gets better
  // at repeating what it already knows. OpenBiliClaw grants the bonus only to
  // an explore lane and caps the lane by quota, which is what keeps the bonus
  // from swallowing the ranking.
  // Temporal gate: a source that dates its candidates can have them age out.
  // Applied before scoring so an expired row never enters the pool.
  if (options.temporal === 'on') {
    const now = Date.now()
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const gate = applyTemporalGate(candidates[i], now)
      if (gate.drop) {
        candidates.splice(i, 1)
        continue
      }
      if (gate.relevance !== candidates[i].relevance) candidates[i].relevance = gate.relevance
    }
  }

  // Profile adjustment: what this user picks up and pushes away shades relevance.
  for (const candidate of candidates) {
    const adjustment = profileAdjustment(profile, [candidate.cluster, ...(candidate.tags || [])])
    if (adjustment !== 1) {
      candidate.relevance = Math.min(1, Math.max(0, (candidate.relevance ?? 0.5) * adjustment))
    }
  }

  const unseen = candidates
    .filter((candidate) => seenItems[candidate.id] === undefined)
    .sort((a, b) => (b.relevance ?? 0) - (a.relevance ?? 0))
  const exploreQuota = Math.max(1, Math.ceil(candidates.length * 0.1))
  for (const candidate of unseen.slice(0, exploreQuota)) candidate.lane = 'explore'

  const scored = scoreCandidates(candidates, {
    now: Date.now(),
    recentRounds: recentRounds.map((round) => [...round]),
    seenIds: new Set(Object.keys(seenItems)),
  })

  // Probe topic by typed choice, when enabled.
  //
  // The deterministic rule picks the heaviest ambiguous topic, which is fine
  // but blind to phrasing. With 'model' the candidates are enumerated and the
  // model may only answer with one of those ids — an answer outside the set is
  // rejected, so a creative reply cannot invent a topic.
  let probeTopic = null
  if (options.probe === 'model') {
    const ambiguous = ambiguousTopics(profile, probes, Date.now())
    if (ambiguous.length >= 2) {
      try {
        const question = choiceQuestion(
          'Which of these topics is most worth asking the user to settle right now?',
          ambiguous.slice(0, 8).map((topic) => ({ id: topic, label: topic })),
        )
        const raw = await complete(ctx, selection, {
          system: 'You choose one topic to clarify with the user.',
          user: question.prompt(),
          temperature: 0.3,
        })
        const parsed = question.parse(raw)
        if (parsed.ok) probeTopic = parsed.id
      } catch (error) {
        console.log('[skill-recommend] probe choice failed:', String(error && error.message ? error.message : error))
      }
    }
  }

  return {
    at: Date.now(),
    signature: poolKey(options),
    probeTopic,
    backend: meta.backend,
    model: meta.model,
    providers: used,
    catalogued: catalogue === undefined ? 0 : catalogue.visible,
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
    // Bumping this invalidates pools built by an older candidate shape.
    'v2',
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

/** Path of the remembered workspace directory. */
function cwdFile() {
  return join(poolCacheDir(), 'cwd.txt')
}

/**
 * Remember which directory the catalogue was read from.
 *
 * Saving a config restarts this plugin, and the restarted instance has no
 * agent to read the agent-scoped catalogue from — without this it falls back to
 * the global layer and the card reports "catalogue not ready" until a new
 * session is created.
 *
 * @param cwd - workspace directory.
 */
async function rememberCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return
  try {
    await mkdir(poolCacheDir(), { recursive: true })
    await writeFile(cwdFile(), cwd, 'utf8')
  } catch {
    // Remembering is best effort.
  }
}

/**
 * Read the remembered workspace directory.
 * @returns the path, or undefined.
 */
async function recallCwd() {
  try {
    const value = (await readFile(cwdFile(), 'utf8')).trim()
    return value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

/** Path of the seen ledger. */
function seenFile() {
  return join(poolCacheDir(), 'seen.json')
}

/** Path of the profile file. */
function profileFile() {
  return join(poolCacheDir(), 'profile.json')
}

/** Load the profile, if any. */
async function loadProfile() {
  try {
    const raw = await readFile(profileFile(), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') profile = parsed
  } catch {
    // No profile yet.
  }
}

/** Path of the probe store. */
function probeFile() {
  return join(poolCacheDir(), 'probes.json')
}

/** Load the probe store. */
async function loadProbes() {
  try {
    const raw = await readFile(probeFile(), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.topics === 'object' && parsed.topics !== null) probes = parsed
  } catch {
    // No probes yet.
  }
}

/** Path of the library file. */
function libraryFile() {
  return join(poolCacheDir(), 'library.json')
}

/** Load the library. */
async function loadLibrary() {
  try {
    const raw = await readFile(libraryFile(), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && Array.isArray(parsed.items)) library = parsed
  } catch {
    // No library yet.
  }
}

/** Persist the library. */
async function persistLibrary() {
  try {
    await mkdir(poolCacheDir(), { recursive: true })
    await writeFile(libraryFile(), JSON.stringify(library), 'utf8')
  } catch (error) {
    console.log('[skill-recommend] library write failed:', String(error && error.message ? error.message : error))
  }
}

/** Persist the probe store. */
async function persistProbes() {
  try {
    await mkdir(poolCacheDir(), { recursive: true })
    await writeFile(probeFile(), JSON.stringify(probes), 'utf8')
  } catch (error) {
    console.log('[skill-recommend] probe write failed:', String(error && error.message ? error.message : error))
  }
}

/** Persist the profile. */
async function persistProfile() {
  try {
    await mkdir(poolCacheDir(), { recursive: true })
    await writeFile(profileFile(), JSON.stringify(profile), 'utf8')
  } catch (error) {
    console.log('[skill-recommend] profile write failed:', String(error && error.message ? error.message : error))
  }
}

/**
 * Load the seen ledger.
 *
 * Missing or corrupt is not an error: the ledger is an optimisation for
 * freshness, and starting empty only means the first card may repeat something.
 *
 * @returns nothing; sets `seenItems`.
 */
async function loadSeen() {
  try {
    const raw = await readFile(seenFile(), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.items === 'object' && parsed.items !== null) {
      seenItems = parsed.items
      console.log('[skill-recommend] seen ledger loaded:', Object.keys(seenItems).length, 'entries')
    }
  } catch {
    // No ledger yet.
  }
}

/** Persist the seen ledger, trimming the oldest half when it overflows. */
async function persistSeen() {
  try {
    const ids = Object.keys(seenItems)
    if (ids.length > SEEN_LIMIT) {
      ids.sort((a, b) => (seenItems[a] ?? 0) - (seenItems[b] ?? 0))
      const drop = Math.floor(ids.length / 2)
      const kept = {}
      for (let i = drop; i < ids.length; i += 1) kept[ids[i]] = seenItems[ids[i]]
      seenItems = kept
    }
    await mkdir(poolCacheDir(), { recursive: true })
    await writeFile(seenFile(), JSON.stringify({ items: seenItems }), 'utf8')
  } catch (error) {
    console.log('[skill-recommend] seen ledger write failed:', String(error && error.message ? error.message : error))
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
  // Workspace overlay: cheap, so a workspace switch never rebuilds the pool.
  const pool = built.scored.concat(overlayCandidates().map(candidateFromSkill))

  // Providers already drop tasks their skill cannot carry out; filtering again
  // here would remove whole sources and let one provider fill the card.
  const eligible = pool
  if (eligible.length === 0) return { rows: [], silent: true }

  // Order the whole window once with MMR, then page through it.
  //
  // Rotating the input before selecting does nothing: MMR still picks the
  // global best three, so every cursor returned the same card. Paging an
  // ordered list is what makes "换一换" actually change the rows.
  const ordered = selectRows(eligible.slice(0, POOL_WINDOW), { limit: POOL_WINDOW })
  if (ordered.length === 0) return { rows: [], silent: true }

  const pages = Math.max(1, Math.ceil(ordered.length / FINAL_COUNT))
  // A caller-supplied cursor wins, so a retried request cannot advance twice.
  if (typeof session.cursor === 'number') session.offset = session.cursor
  else if (shuffle) session.offset = (session.offset + 1) % pages
  const page = ((session.offset % pages) + pages) % pages

  const start = page * FINAL_COUNT
  const rows = ordered.slice(start, start + FINAL_COUNT)
  if (rows.length < FINAL_COUNT && ordered.length > rows.length) {
    rows.push(...ordered.slice(0, FINAL_COUNT - rows.length))
  }

  return { rows, silent: rows.length === 0 }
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
    probe: built.probeTopic === null || built.probeTopic === undefined
      ? chooseProbe({ profile, probes, candidates: built.scored, now: Date.now() })
      : { topic: built.probeTopic, question: '「' + built.probeTopic + '」这类，以后还要不要推？' },
    saved: library.items.length,
    offset: session.offset,
    recommendations: outcome.rows.map((row) => ({
      id: row.id,
      title: row.title,
      skill: row.meta?.skill || (row.meta?.skills?.[0] ?? ''),
      skills: row.meta?.skills || [],
      needs: row.meta?.needs || '',
      score: Math.round((row.score ?? 0) * 100),
      reason: row.meta?.reason || '',
      prompt: row.prompt,
      provider: row.provider,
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
  probe: ['auto', 'model'],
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
    mnemonDir: typeof config.mnemonDir === 'string' ? config.mnemonDir : undefined,
    // Temporal eligibility: drop candidates the source dates as stale. On by
    // default; switch off to keep the pre-port behaviour.
    temporal: config.temporal === 'off' ? 'off' : 'on',
    // Probe topic selection: 'auto' (deterministic) or 'model' (typed choice).
    probe: config.probe === 'model' ? 'model' : 'auto',
    embedModel: typeof config.embedModel === 'string' && config.embedModel.length > 0
      ? config.embedModel
      : 'Xenova/multilingual-e5-small',
  }

  await loadSeen()
  await loadProfile()
  await loadProbes()
  await loadLibrary()

  // Recover the agent-scoped catalogue after a restart, so a settings save does
  // not leave the card stuck on the global layer until the next new session.
  // This must come after the boot read: that read publishes the global layer,
  // and running recovery first would be overwritten by it.
  const remembered = await recallCwd()
  if (remembered !== undefined) {
    try {
      await publishFrom(ctx, { cwd: remembered }, 'agent')
    } catch (error) {
      console.log('[skill-recommend] catalogue recovery failed:', String(error && error.message ? error.message : error))
    }
  }
  if (catalogue === undefined) await publishFrom(ctx, { cwd: process.cwd() }, 'global')

  // Right after a restart the skill providers may still be registering, so the
  // recovered read can come back nearly empty. Retry a couple of times; the
  // catalogue only has to be right before the next pool build, not instantly.
  if (remembered !== undefined && catalogue !== undefined && catalogue.visible < 20) {
    for (const delay of [3000, 8000, 20000]) {
      const timer = setTimeout(() => {
        if (catalogue !== undefined && catalogue.visible >= 20) return
        void publishFrom(ctx, { cwd: remembered }, 'agent')
      }, delay)
      ctx.effect(() => () => clearTimeout(timer))
    }
  }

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
    path: FEEDBACK_ROUTE,
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      const body = await readJsonBody(req)
      const id = typeof body.id === 'string' ? body.id : ''
      const action = typeof body.action === 'string' ? body.action : ''
      if (id.length === 0 || !['accept', 'save', 'skip', 'dismiss'].includes(action)) {
        json(res, { ok: false, error: '需要 id 与 accept/save/skip/dismiss' }, 400)
        return
      }
      const candidate = pool === undefined ? undefined : pool.scored.find((row) => row.id === id)
      const topics = candidate === undefined
        ? (Array.isArray(body.topics) ? body.topics.filter((t) => typeof t === 'string') : [])
        : [candidate.cluster, ...(candidate.tags || [])]
      if (topics.length === 0) { json(res, { ok: false, error: '找不到这条候选的主题' }, 404); return }
      const now = Date.now()
      for (const topic of topics) profile = applySignal(profile, action, topic, now)
      await persistProfile()
      json(res, { ok: true, profile: { interests: Object.keys(profile.interests), dislikes: Object.keys(profile.dislikes) } })
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PROBE_ROUTE,
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      const body = await readJsonBody(req)
      const topic = typeof body.topic === 'string' ? body.topic : ''
      const answer = typeof body.answer === 'string' ? body.answer : ''
      if (topic.length === 0 || !['confirm', 'reject', 'defer'].includes(answer)) {
        json(res, { ok: false, error: '需要 topic 与 confirm/reject/defer' }, 400)
        return
      }
      const now = Date.now()
      probes = answerProbe(probes, topic, answer, now)
      if (answer === 'confirm') profile = applySignal(profile, 'accept', topic, now)
      else if (answer === 'reject') profile = applySignal(profile, 'dismiss', topic, now)
      await persistProbes()
      await persistProfile()
      json(res, { ok: true, state: probes.topics[topic] ? probes.topics[topic].state : null })
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: LIBRARY_ROUTE,
    handler: async (req, res) => {
      if (req.method === 'GET') {
        json(res, { items: library.items })
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      const body = await readJsonBody(req)
      if (body.remove === true) {
        library = removeFromLibrary(library, String(body.id || ''))
        await persistLibrary()
        json(res, { ok: true, saved: library.items.length })
        return
      }
      const id = String(body.id || '')
      const candidate = pool === undefined ? undefined : pool.scored.find((row) => row.id === id)
      if (candidate === undefined) { json(res, { ok: false, error: '找不到这条候选' }, 404); return }
      library = saveToLibrary(library, {
        id: candidate.id,
        title: candidate.title,
        provider: candidate.provider,
        prompt: candidate.prompt,
        savedAt: Date.now(),
      })
      profile = applySignal(profile, 'save', candidate.cluster, Date.now())
      await persistLibrary()
      await persistProfile()
      json(res, { ok: true, saved: library.items.length })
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

