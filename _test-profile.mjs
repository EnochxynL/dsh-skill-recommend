/**
 * Unit tests for the profile module.
 * Run: node _test-profile.mjs
 */

import {
  emptyProfile, applySignal, decayProfile, decayWeight, profileSummary, profileAdjustment,
  SIGNAL_WEIGHT, FORGET_FLOOR,
} from './profile.js'

let failures = 0
const check = (name, actual, expected, tolerance = 0) => {
  const ok = tolerance > 0
    ? Math.abs(actual - expected) <= tolerance
    : JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) { failures += 1; console.log('FAIL', name, '| expected', expected, '| actual', actual) }
  else console.log('ok  ', name, '=', typeof actual === 'number' ? Number(actual.toFixed(3)) : JSON.stringify(actual))
}

const DAY = 86400000
const now = Date.UTC(2026, 11, 12)

// --- signals have different strengths
check('accept is strongest positive', SIGNAL_WEIGHT.accept > SIGNAL_WEIGHT.save, true)
check('dismiss is strongest negative', SIGNAL_WEIGHT.dismiss < -SIGNAL_WEIGHT.accept / 2, true)

// --- one accept raises an interest
let p = emptyProfile()
p = applySignal(p, 'accept', 'matlab', now)
check('accept creates interest', Object.keys(p.interests), ['matlab'])
check('interest weight', p.interests.matlab.weight, 3)
check('accept does not create dislike', Object.keys(p.dislikes), [])

// --- dismiss creates a dislike, and the two sides are separate
p = applySignal(p, 'dismiss', 'video', now)
check('dismiss creates dislike', Object.keys(p.dislikes), ['video'])
check('interest untouched', p.interests.matlab.weight, 3)

// --- contradiction: same topic on both sides, later signal wins
p = applySignal(p, 'accept', 'video', now)
check('accept after dismiss reduces dislike', p.dislikes.video === undefined || p.dislikes.video.weight < 3, true)

// --- decay is time based
check('decay(no time)', decayWeight(4, now, now), 4)
check('decay(6 weeks) halves', decayWeight(4, now - 42 * DAY, now), 2, 0.02)
check('decay(1 year) nearly gone', decayWeight(4, now - 365 * DAY, now) < FORGET_FLOOR, true)

// --- decay is idempotent when applied twice at the same instant
const once = decayProfile(p, now)
const twice = decayProfile(once, now)
check('decay idempotent', twice.interests.matlab.weight, once.interests.matlab.weight, 1e-9)

// --- stale topics are forgotten
let old = emptyProfile()
old = applySignal(old, 'accept', 'stale', now - 500 * DAY)
const decayed = decayProfile(old, now)
check('stale topic forgotten', decayed.interests.stale, undefined)

// --- summary is short and mentions both sides
p = emptyProfile()
p = applySignal(p, 'accept', 'matlab', now)
p = applySignal(p, 'accept', 'simulink', now)
p = applySignal(p, 'dismiss', 'video', now)
const summary = profileSummary(p)
check('summary mentions liked', summary.includes('matlab'), true)
check('summary mentions disliked', summary.includes('video'), true)
check('empty profile has no summary', profileSummary(emptyProfile()), '')

// --- adjustment is bounded and directional
const neutral = profileAdjustment(emptyProfile(), ['matlab'])
check('neutral adjustment', neutral, 1)
const liked = profileAdjustment(p, ['matlab'])
check('liked boosts', liked > 1, true)
const disliked = profileAdjustment(p, ['video'])
check('disliked lowers', disliked < 1, true)
check('never below floor', profileAdjustment(p, ['video', 'video', 'video']) >= 0.4, true)

// --- caps keep the profile small
let big = emptyProfile()
for (let i = 0; i < 200; i += 1) big = applySignal(big, 'accept', 'topic' + i, now)
check('interests capped', Object.keys(big.interests).length <= 64, true)

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
