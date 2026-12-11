/**
 * Unit tests for the temporal gate.
 * Run: node _test-temporal.mjs
 */

import { temporalState, applyTemporalGate, REVIEW_AFTER_DAYS, EXPIRE_AFTER_DAYS, REVIEW_PENALTY } from './temporal.js'

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) { failures += 1; console.log('FAIL', name, '| expected', expected, '| actual', actual) }
  else console.log('ok  ', name, '=', JSON.stringify(actual))
}

const DAY = 86400000
const now = Date.UTC(2026, 11, 12)

// --- no date is evergreen, never expired
check('no date', temporalState({}, now).state, 'evergreen')
check('null date', temporalState({ publishedAt: null }, now).state, 'evergreen')
check('zero date', temporalState({ publishedAt: 0 }, now).state, 'evergreen')

// --- fresh
check('today', temporalState({ publishedAt: now }, now).state, 'fresh')
check('30 days', temporalState({ publishedAt: now - 30 * DAY }, now).state, 'fresh')

// --- review
check('90 days is review', temporalState({ publishedAt: now - REVIEW_AFTER_DAYS * DAY }, now).state, 'review')
check('200 days is review', temporalState({ publishedAt: now - 200 * DAY }, now).state, 'review')

// --- expired
check('365 days is expired', temporalState({ publishedAt: now - EXPIRE_AFTER_DAYS * DAY }, now).state, 'expired')
check('future date is fresh', temporalState({ publishedAt: now + 5 * DAY }, now).state, 'fresh')

// --- gate behaviour
const fresh = applyTemporalGate({ publishedAt: now, relevance: 0.8 }, now)
check('fresh kept', fresh.drop, false)
check('fresh relevance untouched', fresh.relevance, 0.8)

const review = applyTemporalGate({ publishedAt: now - 120 * DAY, relevance: 0.8 }, now)
check('review kept', review.drop, false)
check('review penalised', Number(review.relevance.toFixed(3)), Number((0.8 * REVIEW_PENALTY).toFixed(3)))

const expired = applyTemporalGate({ publishedAt: now - 400 * DAY, relevance: 0.9 }, now)
check('expired dropped', expired.drop, true)

const evergreen = applyTemporalGate({ relevance: 0.7 }, now)
check('evergreen untouched', evergreen.relevance, 0.7)
check('evergreen kept', evergreen.drop, false)

// --- a strong but stale candidate is still dropped
check('stale beats relevance', applyTemporalGate({ publishedAt: now - 500 * DAY, relevance: 1 }, now).drop, true)

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
