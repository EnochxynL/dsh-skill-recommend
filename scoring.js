/**
 * Scoring and selection for the recommendation pool.
 *
 * The shape follows OpenBiliClaw's recommendation module: five weighted
 * dimensions, a steep double-axis fatigue curve, and MMR for diversity. Two of
 * its decisions are worth stating because they are easy to get wrong:
 *
 *   - relevance stays time-neutral. Freshness is a separate dimension, so an
 *     old but perfect match is not buried by a recent mediocre one.
 *   - fatigue lowers a score but never removes a candidate. Removal is the
 *     selector's job, and the selector relaxes its constraints in a fixed
 *     order rather than returning fewer rows.
 *
 * Everything here is a pure function over plain data so it can be tested
 * without a Harness, a model, or a network.
 */

/** Dimension weights; they sum to 1. */
export const WEIGHTS = {
  relevance: 0.3,
  freshness: 0.1,
  topicFatigue: 0.25,
  sourceMonotony: 0.15,
  serendipity: 0.2,
}

/** MMR trade-off: relevance versus similarity to what was already chosen. */
export const MMR_ALPHA = 0.7
export const MMR_BETA = 0.3

/** How many recent rounds the fatigue and monotony counters look at. */
export const FATIGUE_WINDOW = 3

/**
 * Scale that turns the curve below into useful values for a three-row card.
 *
 * OpenBiliClaw divides by the number of items in its much larger window; a
 * three-row card needs a different constant for the same shape: one repeat is a
 * light penalty, two repeats are heavy, three saturate.
 */
const FATIGUE_SCALE = 2.25

/**
 * Steep fatigue curve, ported from OpenBiliClaw: `count^1.5 / shown * scale`.
 *
 * The exponent above 1 is the point — a second appearance is punished much
 * harder than the first, which is what stops one skill leading three cards in a
 * row.
 *
 * @param count - how many times the key appeared recently.
 * @param shown - total rows shown in the window (defaults to three rounds).
 * @returns a 0..1 suppression value.
 */
export function fatigueScore(count, shown = FATIGUE_WINDOW * 3) {
  if (!(count > 0)) return 0
  const size = Math.max(1, shown)
  return Math.min(1, (Math.pow(count, 1.5) / size) * FATIGUE_SCALE)
}

/**
 * Exponential freshness decay by publication age.
 *
 * A candidate with no publication time is neutral (0.5): it is neither fresh
 * nor stale, and inventing an age would silently penalise sources that do not
 * publish dates.
 *
 * @param publishedAt - publication time in ms, or undefined.
 * @param now - current time in ms.
 * @param halfLifeDays - age at which the score halves.
 * @returns a 0..1 freshness value.
 */
export function freshnessScore(publishedAt, now, halfLifeDays = 14) {
  if (typeof publishedAt !== 'number' || !Number.isFinite(publishedAt)) return 0.5
  const ageDays = Math.max(0, (now - publishedAt) / 86400000)
  if (ageDays === 0) return 1
  return Math.min(1, Math.pow(0.5, ageDays / Math.max(0.5, halfLifeDays)))
}

/**
 * Weighted total.
 * @param parts - the five dimension values, each 0..1.
 * @returns a 0..1 score.
 */
export function combineScores(parts) {
  const clamp = (v) => Math.min(1, Math.max(0, Number(v) || 0))
  return clamp(
    WEIGHTS.relevance * clamp(parts.relevance)
    + WEIGHTS.freshness * clamp(parts.freshness)
    - WEIGHTS.topicFatigue * clamp(parts.topicFatigue)
    - WEIGHTS.sourceMonotony * clamp(parts.sourceMonotony)
    + WEIGHTS.serendipity * clamp(parts.serendipity),
  )
}

/**
 * Count how often each cluster and source appeared in recent rounds.
 * @param rounds - recent rounds, each an array of candidate ids.
 * @param lookup - resolves an id to `{cluster, sourceKey, tags}`.
 * @returns `{clusters, sources, tags}` count maps.
 */
export function recentCounts(rounds, lookup) {
  const clusters = new Map()
  const sources = new Map()
  const tags = new Map()
  const bump = (map, key) => {
    if (key === undefined || key === null || key === '') return
    map.set(key, (map.get(key) ?? 0) + 1)
  }
  for (const round of rounds) {
    for (const id of round) {
      const entry = lookup(id)
      if (entry === undefined) continue
      bump(clusters, entry.cluster)
      bump(sources, entry.sourceKey)
      for (const tag of entry.tags || []) bump(tags, tag)
    }
  }
  return { clusters, sources, tags }
}

/**
 * Cheap lexical similarity, used by MMR.
 *
 * Token Jaccard rather than embeddings: the pool is a few hundred short
 * descriptions, the words are jargon-heavy, and this keeps the plugin free of
 * a model download. It cannot see synonymy, which is the known trade-off.
 *
 * @param a - first token set.
 * @param b - second token set.
 * @returns 0..1 similarity.
 */
export function similarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  for (const token of small) if (large.has(token)) shared += 1
  return shared / (a.size + b.size - shared)
}

/**
 * Tokenise a candidate for similarity: latin words plus CJK bigrams.
 * @param text - title and body.
 * @returns a token set.
 */
export function tokensOf(text) {
  const lower = String(text || '').toLowerCase()
  const tokens = new Set()
  for (const match of lower.matchAll(/[a-z][a-z0-9_]{1,}/g)) tokens.add(match[0])
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let i = 0; i < run.length; i += 1) {
      tokens.add(run[i])
      if (i + 1 < run.length) tokens.add(run.slice(i, i + 2))
    }
  }
  return tokens
}

/**
 * Score every candidate.
 *
 * @param candidates - pool entries.
 * @param context - `{now, recentRounds, seenIds}`.
 * @returns candidates with `score` and its parts, sorted by score.
 */
export function scoreCandidates(candidates, context) {
  const now = context.now ?? Date.now()
  const rounds = context.recentRounds ?? []
  const seen = context.seenIds ?? new Set()
  const lookup = (id) => candidates.find((c) => c.id === id)
  const counts = recentCounts(rounds, lookup)

  const scored = candidates.map((candidate) => {
    // Relevance is time-neutral; seen items only shade it, never gate them.
    const base = typeof candidate.relevance === 'number' ? candidate.relevance : 0.5
    const relevance = seen.has(candidate.id) ? Math.max(0, base - 0.2) : base
    const freshness = freshnessScore(candidate.publishedAt, now)
    const clusterFatigue = fatigueScore(counts.clusters.get(candidate.cluster) ?? 0)
    const tagFatigue = fatigueScore(
      Math.max(0, ...(candidate.tags || []).map((tag) => counts.tags.get(tag) ?? 0)),
    )
    const topicFatigue = Math.max(clusterFatigue, tagFatigue)
    const sourceMonotony = fatigueScore(counts.sources.get(candidate.sourceKey) ?? 0)
    const serendipity = candidate.lane === 'explore' ? 1 : 0
    const score = combineScores({ relevance, freshness, topicFatigue, sourceMonotony, serendipity })
    return { ...candidate, score, parts: { relevance, freshness, topicFatigue, sourceMonotony, serendipity } }
  })

  scored.sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)))
  return scored
}

/**
 * Choose rows with MMR and staged constraint relaxation.
 *
 * Constraints are applied in a fixed order — one per cluster, then one per
 * source, then one per skill — and relaxed in reverse only when the strict pass
 * cannot fill `limit`. The result always keeps the requested count when enough
 * candidates exist; it never silently returns fewer rows because the diversity
 * rules were too strict.
 *
 * @param scored - output of `scoreCandidates`.
 * @param options - `{limit, alpha, beta}`.
 * @returns the chosen rows.
 */
export function selectRows(scored, options = {}) {
  const limit = Math.max(1, options.limit ?? 3)
  const alpha = options.alpha ?? MMR_ALPHA
  const beta = options.beta ?? MMR_BETA

  const tokenCache = new Map()
  const tokens = (candidate) => {
    if (!tokenCache.has(candidate.id)) {
      tokenCache.set(candidate.id, tokensOf((candidate.title || '') + ' ' + (candidate.body || '')))
    }
    return tokenCache.get(candidate.id)
  }

  const passes = [
    { clusters: true, sources: true, skills: true },
    { clusters: true, sources: true, skills: false },
    { clusters: true, sources: false, skills: false },
    { clusters: false, sources: false, skills: false },
  ]

  // Relax one constraint level at a time, but keep what the stricter levels
  // already chose. Restarting the selection at each level threw away the
  // diverse picks and rebuilt the list from the highest scores, which is why a
  // three-row card could come back as three rows from one source.
  const chosen = []
  const usedClusters = new Set()
  const usedSources = new Set()
  const usedSkills = new Set()
  let level = 0

  while (chosen.length < limit) {
    const pass = passes[level]
    let best = null
    let bestValue = -Infinity
    for (const candidate of scored) {
      if (chosen.some((row) => row.id === candidate.id)) continue
      if (pass.clusters && usedClusters.has(candidate.cluster)) continue
      if (pass.sources && usedSources.has(candidate.sourceKey)) continue
      if (pass.skills && (candidate.skills || []).some((name) => usedSkills.has(name))) continue

      let overlap = 0
      for (const row of chosen) overlap = Math.max(overlap, similarity(tokens(candidate), tokens(row)))
      const value = alpha * candidate.score - beta * overlap
      if (value > bestValue) { bestValue = value; best = candidate }
    }

    if (best === null) {
      if (level < passes.length - 1) { level += 1; continue }
      break
    }

    chosen.push(best)
    usedClusters.add(best.cluster)
    usedSources.add(best.sourceKey)
    for (const name of best.skills || []) usedSkills.add(name)
  }

  return chosen
}
