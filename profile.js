/**
 * A small user profile, ported from OpenBiliClaw's Soul layer.
 *
 * The point is not to model a person. It is to remember, across cards, which
 * kinds of work this user actually picks up and which they push away — so that
 * "what should I do today" stops being a fresh guess every time.
 *
 * Three decisions come straight from OpenBiliClaw and are worth stating:
 *
 *   - Signals differ in strength. Accepting a suggestion is stronger evidence
 *     than ignoring one, and dismissing is stronger still in the negative
 *     direction. Collapsing them to ±1 loses that.
 *   - Weight decays by elapsed time, not by number of writes. A profile that
 *     only decays when something happens is a profile that never forgets.
 *   - Decay is computed from a stored timestamp, so applying the same batch
 *     twice cannot double-charge it.
 *
 * Everything here is pure data plus pure functions; persistence lives with the
 * caller.
 */

/** Signal strengths, ported from OpenBiliClaw's behaviour ladder. */
export const SIGNAL_WEIGHT = {
  accept: 3,
  save: 2.5,
  skip: 1,
  dismiss: -3,
}

/** Weight halves every this many weeks. */
export const DECAY_HALF_LIFE_WEEKS = 6

/** Below this a topic is forgotten rather than kept at noise level. */
export const FORGET_FLOOR = 0.05

/** How many topics each side keeps. */
export const TOPIC_CAP = 64

/**
 * An empty profile.
 * @returns a profile object.
 */
export function emptyProfile() {
  return { interests: {}, dislikes: {}, updatedAt: 0 }
}

/**
 * Decay one weight to `now`, idempotently.
 *
 * @param weight - current weight.
 * @param lastDecayedAt - when it was last decayed (ms).
 * @param now - current time (ms).
 * @returns the decayed weight.
 */
export function decayWeight(weight, lastDecayedAt, now) {
  if (!(weight > 0)) return 0
  const weeks = Math.max(0, (now - (lastDecayedAt || now)) / (7 * 86400000))
  if (weeks <= 0) return weight
  return weight * Math.pow(0.5, weeks / DECAY_HALF_LIFE_WEEKS)
}

/**
 * Apply decay to every entry, then drop the ones that fell below the floor.
 *
 * @param profile - profile object; not mutated.
 * @param now - current time (ms).
 * @returns a new profile.
 */
export function decayProfile(profile, now) {
  const next = { interests: {}, dislikes: {}, updatedAt: now }
  for (const side of ['interests', 'dislikes']) {
    for (const [topic, entry] of Object.entries(profile[side] || {})) {
      const weight = decayWeight(entry.weight, entry.lastDecayedAt, now)
      if (weight < FORGET_FLOOR) continue
      next[side][topic] = { ...entry, weight, lastDecayedAt: now }
    }
  }
  return next
}

/**
 * Record one signal against a topic.
 *
 * The topic is the cluster or tag the candidate carried, so a rejection of one
 * task shades the whole family without erasing it — the same reason
 * OpenBiliClaw adjusts a topic rather than blacklisting an item.
 *
 * @param profile - profile object; not mutated.
 * @param signal - `accept` | `save` | `skip` | `dismiss`.
 * @param topic - the topic to adjust.
 * @param now - current time (ms).
 * @returns a new profile.
 */
export function applySignal(profile, signal, topic, now) {
  const delta = SIGNAL_WEIGHT[signal]
  if (delta === undefined || typeof topic !== 'string' || topic.length === 0) return profile

  const next = decayProfile(profile, now)
  const positive = delta > 0
  const side = positive ? 'interests' : 'dislikes'
  const other = positive ? 'dislikes' : 'interests'

  const entry = next[side][topic] || { weight: 0, firstSeen: now, lastDecayedAt: now, count: 0 }
  next[side][topic] = {
    ...entry,
    weight: Math.min(10, entry.weight + Math.abs(delta)),
    count: (entry.count || 0) + 1,
    lastSeen: now,
    lastDecayedAt: now,
  }

  // A topic on both sides is contradictory: the more recent signal wins and the
  // other side loses ground rather than being deleted outright.
  if (next[other][topic] !== undefined) {
    const rival = next[other][topic]
    const remaining = rival.weight - Math.abs(delta) / 2
    if (remaining < FORGET_FLOOR) delete next[other][topic]
    else next[other][topic] = { ...rival, weight: remaining }
  }

  for (const bucket of ['interests', 'dislikes']) {
    const entries = Object.entries(next[bucket])
    if (entries.length <= TOPIC_CAP) continue
    entries.sort((a, b) => b[1].weight - a[1].weight)
    next[bucket] = Object.fromEntries(entries.slice(0, TOPIC_CAP))
  }

  next.updatedAt = now
  return next
}

/**
 * A one-line summary for the generation prompt.
 *
 * Deliberately short: the profile should steer phrasing, not consume the
 * prompt. Empty when there is nothing to say, so the prompt stays unchanged
 * for a new user.
 *
 * @param profile - profile object.
 * @param limit - how many topics per side.
 * @returns a sentence, or an empty string.
 */
export function profileSummary(profile, limit = 6) {
  const top = (bucket) => Object.entries(profile[bucket] || {})
    .sort((a, b) => b[1].weight - a[1].weight)
    .slice(0, limit)
    .map(([topic]) => topic)
  const liked = top('interests')
  const disliked = top('dislikes')
  if (liked.length === 0 && disliked.length === 0) return ''
  const parts = []
  if (liked.length > 0) parts.push('最近常接的类别：' + liked.join('、'))
  if (disliked.length > 0) parts.push('最近推掉过的类别：' + disliked.join('、'))
  return parts.join('；')
}

/**
 * Adjust a candidate's relevance from the profile.
 *
 * Bounded on purpose: a strong dislike lowers a candidate but never removes it,
 * because removal belongs to the selector and a single dismissal should not
 * permanently bury a whole family.
 *
 * @param profile - profile object.
 * @param topics - topics carried by the candidate.
 * @returns a multiplier in 0.4..1.2.
 */
export function profileAdjustment(profile, topics) {
  let adjustment = 1
  for (const topic of topics) {
    const liked = profile.interests?.[topic]
    const disliked = profile.dislikes?.[topic]
    if (liked !== undefined) adjustment += Math.min(0.1, liked.weight / 30)
    if (disliked !== undefined) adjustment -= Math.min(0.3, disliked.weight / 20)
  }
  return Math.min(1.2, Math.max(0.4, adjustment))
}
