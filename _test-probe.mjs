/**
 * Unit tests for the probe module.
 * Run: node _test-probe.mjs
 */

import {
  emptyProbes, answerProbe, probeAllowed, chooseProbe,
  DEFER_LADDER_DAYS, REJECTED_COOLDOWN_DAYS, CONFIRMED_COOLDOWN_DAYS,
} from './probe.js'

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) { failures += 1; console.log('FAIL', name, '| expected', expected, '| actual', actual) }
  else console.log('ok  ', name, '=', JSON.stringify(actual))
}

const DAY = 86400000
const now = Date.UTC(2026, 11, 12)

// --- confirm
let p = answerProbe(emptyProbes(), 'matlab', 'confirm', now)
check('confirm state', p.topics.matlab.state, 'confirmed')
check('confirm cooldown', p.topics.matlab.until, now + CONFIRMED_COOLDOWN_DAYS * DAY)
check('confirm blocks now', probeAllowed(p, 'matlab', now), false)
check('confirm allows later', probeAllowed(p, 'matlab', now + CONFIRMED_COOLDOWN_DAYS * DAY + 1), true)

// --- reject
p = answerProbe(emptyProbes(), 'video', 'reject', now)
check('reject state', p.topics.video.state, 'rejected')
check('reject cooldown', p.topics.video.until, now + REJECTED_COOLDOWN_DAYS * DAY)

// --- defer ladder climbs
p = answerProbe(emptyProbes(), 'docx', 'defer', now)
check('first defer', p.topics.docx.until, now + DEFER_LADDER_DAYS[0] * DAY)
p = answerProbe(p, 'docx', 'defer', now + 1)
check('second defer', p.topics.docx.until, now + 1 + DEFER_LADDER_DAYS[1] * DAY)
p = answerProbe(p, 'docx', 'defer', now + 2)
check('third defer becomes rejected', p.topics.docx.state, 'rejected')
check('third defer cooldown', p.topics.docx.until, now + 2 + REJECTED_COOLDOWN_DAYS * DAY)

// --- chooseProbe prefers an uncertain dismissal
const profile = {
  interests: { matlab: { weight: 5, count: 2 } },
  dislikes: { docx: { weight: 1, count: 1 }, video: { weight: 6, count: 3 } },
}
const picked = chooseProbe({ profile, probes: emptyProbes(), candidates: [], now })
check('probe targets uncertain dislike', picked.topic, 'docx')
check('probe question mentions topic', picked.question.includes('docx'), true)

// --- a settled dislike is not asked about
const settled = { interests: {}, dislikes: { video: { weight: 6, count: 3 } } }
const none = chooseProbe({ profile: settled, probes: emptyProbes(), candidates: [], now })
check('settled dislike yields nothing', none, null)

// --- falls back to an unknown cluster in the pool
const pool = [
  { cluster: 'matlab' },
  { cluster: 'memory' },
  { cluster: 'memory' },
]
const noDislikes = { interests: { matlab: { weight: 5, count: 2 } }, dislikes: {} }
const fromPool = chooseProbe({ profile: noDislikes, probes: emptyProbes(), candidates: pool, now })
check('probe falls back to pool cluster', fromPool.topic, 'memory')

// --- cooling-down topics are skipped
const cooling = answerProbe(emptyProbes(), 'memory', 'reject', now)
const skipped = chooseProbe({
  profile: { interests: {}, dislikes: {} },
  probes: cooling,
  candidates: [{ cluster: 'memory' }],
  now,
})
check('cooling topic skipped', skipped, null)

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
