/**
 * Probe questions: ask the user to settle one uncertain topic.
 *
 * OpenBiliClaw's probe system exists because a single dismissal is weak
 * evidence: it may mean "not this one" or "never this again", and the profile
 * cannot tell them apart. So the card occasionally asks, with three answers
 * instead of two — confirm, reject, or defer — and a deferral climbs a ladder
 * rather than silently becoming a rejection.
 *
 * The design points worth keeping:
 *
 *   - A probe is only asked when the evidence is genuinely ambiguous. Asking
 *     about something the profile already knows is noise.
 *   - "Not now" is a first-class answer. It costs nothing and comes back later,
 *     which is what stops the third option from being "ignore the card".
 *   - A rejected probe goes quiet for a long time rather than forever.
 *
 * Pure data and pure functions; the caller owns storage.
 */

/** Defer ladder in days: the third deferral ends the asking. */
export const DEFER_LADDER_DAYS = [7, 14]

/** After the ladder runs out, the topic stays quiet this long. */
export const REJECTED_COOLDOWN_DAYS = 30

/** How long before the same topic may be asked again after an answer. */
export const CONFIRMED_COOLDOWN_DAYS = 60

const DAY = 86400000

/**
 * An empty probe store.
 * @returns `{topics: {}}`.
 */
export function emptyProbes() {
  return { topics: {} }
}

/**
 * Record one probe answer.
 *
 * @param probes - probe store; not mutated.
 * @param topic - the topic asked about.
 * @param answer - `confirm` | `reject` | `defer`.
 * @param now - current time (ms).
 * @returns a new probe store.
 */
export function answerProbe(probes, topic, answer, now) {
  const next = { topics: { ...probes.topics } }
  const entry = next.topics[topic] || { asks: 0, defers: 0 }
  entry.asks += 1
  entry.lastAskedAt = now

  if (answer === 'confirm') {
    entry.state = 'confirmed'
    entry.until = now + CONFIRMED_COOLDOWN_DAYS * DAY
  } else if (answer === 'reject') {
    entry.state = 'rejected'
    entry.until = now + REJECTED_COOLDOWN_DAYS * DAY
  } else {
    entry.defers += 1
    const index = Math.min(entry.defers - 1, DEFER_LADDER_DAYS.length - 1)
    if (entry.defers > DEFER_LADDER_DAYS.length) {
      // Out of ladder rungs: treat it as a soft rejection with a cooldown, not
      // as a permanent blacklist — the user may simply have been busy.
      entry.state = 'rejected'
      entry.until = now + REJECTED_COOLDOWN_DAYS * DAY
    } else {
      entry.state = 'deferred'
      entry.until = now + DEFER_LADDER_DAYS[index] * DAY
    }
  }

  next.topics[topic] = entry
  return next
}

/**
 * Whether a topic may be asked about now.
 *
 * @param probes - probe store.
 * @param topic - topic to check.
 * @param now - current time (ms).
 * @returns true when the topic is not cooling down.
 */
export function probeAllowed(probes, topic, now) {
  const entry = probes.topics[topic]
  if (entry === undefined) return true
  if (typeof entry.until !== 'number') return true
  return now >= entry.until
}

/**
 * Choose one topic worth asking about.
 *
 * Preference order, most informative first:
 *   1. a topic dismissed only once — the profile cannot tell whether that was
 *      "not this one" or "never again";
 *   2. a topic from the current pool that has never been accepted;
 *   3. nothing.
 *
 * @param input - `{profile, probes, candidates, now}`.
 * @returns a probe `{topic, question}` or null.
 */
export function chooseProbe(input) {
  const now = input.now ?? Date.now()
  const probes = input.probes ?? emptyProbes()
  const profile = input.profile ?? { interests: {}, dislikes: {} }

  const uncertain = Object.entries(profile.dislikes || {})
    .filter(([, entry]) => entry.weight < 3 && entry.count <= 1)
    .filter(([topic]) => probeAllowed(probes, topic, now))
    .sort((a, b) => b[1].weight - a[1].weight)
  if (uncertain.length > 0) {
    const topic = uncertain[0][0]
    return { topic, question: '「' + topic + '」这类，以后还要不要推？' }
  }

  const known = new Set(Object.keys(profile.interests || {}))
  const fresh = new Map()
  for (const candidate of input.candidates || []) {
    const topic = candidate.cluster
    if (typeof topic !== 'string' || topic.length === 0) continue
    if (known.has(topic)) continue
    if (!probeAllowed(probes, topic, now)) continue
    fresh.set(topic, (fresh.get(topic) ?? 0) + 1)
  }
  if (fresh.size > 0) {
    const topic = [...fresh.entries()].sort((a, b) => b[1] - a[1])[0][0]
    return { topic, question: '要不要多推一些「' + topic + '」这类的事？' }
  }

  return null
}
