/**
 * Typed decision contracts.
 *
 * Ported from OpenBiliClaw's decision module. Its point is narrow and useful:
 * when a model is asked to judge, it should answer inside a shape the caller
 * defined, not in prose the caller then has to parse. Three shapes cover
 * everything a recommender needs —
 *
 *   choice — pick one option from a closed set (≤255),
 *   score  — rate on a small integer rubric (2..10), not a free 0..100 float,
 *   noul   — a yes/no verdict with no confidence field to fabricate.
 *
 * Two rules come with it, and both matter more than the shapes:
 *
 *   - the caller owns the options. A model may not widen the set, so an answer
 *     outside it is invalid rather than creative.
 *   - a failed call is not a "no". Missing evidence and negative evidence are
 *     different, and collapsing them teaches the system to reject things it
 *     never actually judged.
 *
 * Pure functions: prompt building and answer validation, no model calls.
 */

/** Closed-option questions cannot exceed this. */
export const MAX_CHOICE_OPTIONS = 255

/**
 * Build a closed-option question.
 *
 * @param question - what to ask.
 * @param options - `[{id, label}]`, 1..255 entries with unique ids.
 * @returns a contract object with `prompt()` and `parse()`.
 */
export function choiceQuestion(question, options) {
  const list = Array.isArray(options) ? options : []
  if (list.length === 0 || list.length > MAX_CHOICE_OPTIONS) {
    throw new Error('choiceQuestion needs 1..' + MAX_CHOICE_OPTIONS + ' options')
  }
  const ids = new Set(list.map((option) => String(option.id)))
  if (ids.size !== list.length) throw new Error('choiceQuestion option ids must be unique')

  return {
    kind: 'choice',
    question,
    options: list,
    prompt() {
      return [
        question,
        '',
        'Answer with exactly one id from this list, and nothing else:',
        ...list.map((option) => '- ' + option.id + ': ' + option.label),
        '',
        'Reply with compact JSON only: {"id":"<one of the ids above>"}',
      ].join('\n')
    },
    parse(text) {
      const parsed = parseObject(text)
      const id = parsed && typeof parsed.id === 'string' ? parsed.id : ''
      // An id outside the offered set is invalid, not a near miss: the caller
      // owns the options.
      if (!ids.has(id)) return { ok: false, reason: 'id 不在候选集合内' }
      return { ok: true, id }
    },
  }
}

/**
 * Build a small-rubric scoring question.
 *
 * @param question - what to rate.
 * @param rubric - `[{score, label}]` with scores 2..10.
 * @returns a contract object with `prompt()` and `parse()`.
 */
export function scoreQuestion(question, rubric) {
  const list = Array.isArray(rubric) ? rubric : []
  if (list.length === 0) throw new Error('scoreQuestion needs a rubric')
  const allowed = new Set(list.map((entry) => Number(entry.score)))
  for (const score of allowed) {
    if (!Number.isInteger(score) || score < 2 || score > 10) {
      throw new Error('scoreQuestion scores must be integers in 2..10')
    }
  }

  return {
    kind: 'score',
    question,
    rubric: list,
    prompt() {
      return [
        question,
        '',
        'Rate on this rubric; use only these integers:',
        ...list.map((entry) => '- ' + entry.score + ': ' + entry.label),
        '',
        'Reply with compact JSON only: {"score":<integer>}',
      ].join('\n')
    },
    parse(text) {
      const parsed = parseObject(text)
      const score = parsed ? Number(parsed.score) : NaN
      if (!allowed.has(score)) return { ok: false, reason: 'score 不在 rubric 内' }
      return { ok: true, score }
    },
  }
}

/**
 * Build a yes/no question with no confidence field.
 *
 * @param question - what to decide.
 * @returns a contract object with `prompt()` and `parse()`.
 */
export function noulQuestion(question) {
  return {
    kind: 'noul',
    question,
    prompt() {
      return [
        question,
        '',
        'Answer yes or no. If the evidence is not enough to decide, answer null —',
        'do not guess, and do not report confidence.',
        '',
        'Reply with compact JSON only: {"answer":true|false|null}',
      ].join('\n')
    },
    parse(text) {
      const parsed = parseObject(text)
      if (parsed === undefined) return { ok: false, reason: '无法解析' }
      const answer = parsed.answer
      if (answer === null) return { ok: false, reason: '证据不足（null 不等于 no）' }
      if (typeof answer !== 'boolean') return { ok: false, reason: 'answer 必须是 true/false/null' }
      return { ok: true, answer }
    },
  }
}

/**
 * Parse a JSON object out of a model reply, tolerating a fenced block.
 * @param text - raw reply.
 * @returns the object, or undefined.
 */
export function parseObject(text) {
  const source = String(text || '')
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(source)
  const body = fenced === null ? source : fenced[1]
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const value = JSON.parse(body.slice(start, end + 1))
    return value !== null && typeof value === 'object' ? value : undefined
  } catch {
    return undefined
  }
}
