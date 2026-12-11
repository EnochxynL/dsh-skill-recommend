/**
 * Temporal eligibility: is this candidate still worth showing?
 *
 * Ported from OpenBiliClaw, where content ages out and a stale recommendation
 * is worse than no recommendation. The lesson worth keeping is the split of
 * responsibility: a model may say what a thing *is* (a dated release, an
 * evergreen reference, a thing with a deadline), but the clock and the verdict
 * are code. A model that can call something expired can also silently empty the
 * card, and that failure is invisible.
 *
 * Skills have no publication date, so they are evergreen by construction. The
 * gate only bites on sources that do carry time — memory documents today, a
 * search source later.
 *
 * Three states, not two:
 *
 *   fresh    — show normally.
 *   review   — show, but demoted: it is old enough to be doubtful, not old
 *              enough to be wrong. Forcing it out would delete usable work.
 *   expired  — do not show. Only reached when the source states an age that is
 *              clearly past its useful life.
 */

/** Age at which a dated candidate starts to be doubted. */
export const REVIEW_AFTER_DAYS = 90

/** Age at which a dated candidate is considered stale. */
export const EXPIRE_AFTER_DAYS = 365

/** Multiplier applied to a candidate in review. */
export const REVIEW_PENALTY = 0.85

const DAY = 86400000

/**
 * Classify one candidate.
 *
 * A candidate with no date is `evergreen`: nothing about it can be wrong by
 * being old, and inventing an age would silently penalise every source that
 * does not publish dates.
 *
 * @param candidate - `{publishedAt}`.
 * @param now - current time (ms).
 * @returns `{state, ageDays}` where state is fresh | review | expired | evergreen.
 */
export function temporalState(candidate, now) {
  const published = candidate === null || candidate === undefined ? undefined : candidate.publishedAt
  if (typeof published !== 'number' || !Number.isFinite(published) || published <= 0) {
    return { state: 'evergreen', ageDays: null }
  }
  const ageDays = Math.max(0, (now - published) / DAY)
  if (ageDays >= EXPIRE_AFTER_DAYS) return { state: 'expired', ageDays }
  if (ageDays >= REVIEW_AFTER_DAYS) return { state: 'review', ageDays }
  return { state: 'fresh', ageDays }
}

/**
 * Apply the temporal gate to a candidate's relevance.
 *
 * Expired candidates are dropped by the caller; this only adjusts the ones that
 * survive. Review candidates keep their place but lose a little weight, which is
 * enough to prefer fresher work without hiding older material.
 *
 * @param candidate - candidate with `publishedAt`.
 * @param now - current time (ms).
 * @returns `{drop, relevance}` — drop true when the candidate must be removed.
 */
export function applyTemporalGate(candidate, now) {
  const verdict = temporalState(candidate, now)
  if (verdict.state === 'expired') return { drop: true, relevance: 0, verdict }
  const relevance = verdict.state === 'review'
    ? Math.min(1, Math.max(0, (candidate.relevance ?? 0.5) * REVIEW_PENALTY))
    : candidate.relevance
  return { drop: false, relevance, verdict }
}
