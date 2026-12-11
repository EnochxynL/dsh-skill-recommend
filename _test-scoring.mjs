/**
 * Unit tests for the scoring module.
 *
 * Run with: node _test-scoring.mjs
 * No Harness, model or network needed.
 */

import {
  fatigueScore, freshnessScore, combineScores, scoreCandidates, selectRows, tokensOf, similarity,
} from './scoring.js'

let failures = 0
const check = (name, actual, expected, tolerance = 0) => {
  const ok = tolerance > 0
    ? Math.abs(actual - expected) <= tolerance
    : JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) {
    failures += 1
    console.log('FAIL', name, '| expected', expected, '| actual', actual)
  } else {
    console.log('ok  ', name, '=', typeof actual === 'number' ? Number(actual.toFixed(3)) : JSON.stringify(actual))
  }
}

// --- fatigue: one repeat light, two heavy, three saturated
check('fatigue(0)', fatigueScore(0), 0)
check('fatigue(1) ~0.25', fatigueScore(1), 0.25, 0.02)
check('fatigue(2) ~0.71', fatigueScore(2), 0.71, 0.02)
check('fatigue(3) saturates', fatigueScore(3), 1)
check('fatigue monotonic', fatigueScore(2) > fatigueScore(1), true)

// --- freshness: no date is neutral, today is 1, one half-life is 0.5
const now = Date.UTC(2026, 11, 12)
check('freshness(undefined) neutral', freshnessScore(undefined, now), 0.5)
check('freshness(today)', freshnessScore(now, now), 1)
check('freshness(14d)', freshnessScore(now - 14 * 86400000, now), 0.5, 0.01)
check('freshness(old) low', freshnessScore(now - 365 * 86400000, now) < 0.05, true)

// --- weighted total
const allZero = combineScores({ relevance: 0, freshness: 0, topicFatigue: 0, sourceMonotony: 0, serendipity: 0 })
check('combine(all zero)', allZero, 0)
const perfect = combineScores({ relevance: 1, freshness: 1, topicFatigue: 0, sourceMonotony: 0, serendipity: 1 })
check('combine(perfect)', Number(perfect.toFixed(2)), 0.6)
// 0.30 + 0.10 - 0.25 - 0.15 = 0 exactly, and the clamp keeps it from drifting.
const balanced = combineScores({ relevance: 1, freshness: 1, topicFatigue: 1, sourceMonotony: 1, serendipity: 0 })
check('combine(balanced) is zero', balanced < 1e-9, true)
const negative = combineScores({ relevance: 0, freshness: 0, topicFatigue: 1, sourceMonotony: 1, serendipity: 0 })
check('combine clamps negative to 0', negative, 0)

// --- relevance is time-neutral: an old perfect match can still win
const oldGood = { id: 'a', cluster: 'c1', sourceKey: 's1', tags: ['t1'], relevance: 1, publishedAt: now - 400 * 86400000, title: 'alpha', body: '' }
const newWeak = { id: 'b', cluster: 'c2', sourceKey: 's2', tags: ['t2'], relevance: 0.3, publishedAt: now, title: 'beta', body: '' }
const scored = scoreCandidates([oldGood, newWeak], { now })
check('old perfect beats new weak', scored[0].id, 'a')

// --- fatigue lowers but never removes
const repeated = scoreCandidates([{ ...oldGood }], {
  now,
  recentRounds: [['a'], ['a']],
})
check('fatigue lowers score', repeated[0].score < scoreCandidates([oldGood], { now })[0].score, true)
check('fatigue keeps candidate', repeated.length, 1)

// --- selection: one per cluster, then relax
const pool = [
  { id: '1', cluster: 'c1', sourceKey: 's1', tags: [], score: 0.9, title: 'one', body: 'x' },
  { id: '2', cluster: 'c1', sourceKey: 's1', tags: [], score: 0.85, title: 'two', body: 'y' },
  { id: '3', cluster: 'c1', sourceKey: 's1', tags: [], score: 0.8, title: 'three', body: 'z' },
]
const strict = selectRows(pool, { limit: 2 })
check('relaxes to fill limit', strict.length, 2)
check('relaxed picks highest first', strict[0].id, '1')

const diverse = [
  { id: 'a', cluster: 'c1', sourceKey: 's1', tags: [], score: 0.9, title: 'matlab filter', body: '' },
  { id: 'b', cluster: 'c2', sourceKey: 's2', tags: [], score: 0.8, title: 'write article', body: '' },
  { id: 'c', cluster: 'c3', sourceKey: 's3', tags: [], score: 0.7, title: 'render video', body: '' },
]
const three = selectRows(diverse, { limit: 3 })
check('distinct clusters fill', three.map((r) => r.id), ['a', 'b', 'c'])

// --- similarity: identical is 1, disjoint is 0
check('similarity identical', similarity(tokensOf('matlab filter'), tokensOf('matlab filter')), 1)
check('similarity disjoint', similarity(tokensOf('matlab'), tokensOf('video')), 0)
check('tokens cjk bigrams', tokensOf('信号分析').size > 2, true)

// --- MMR: a near-duplicate loses to a distinct candidate of similar score
const mmrPool = [
  { id: 'x1', cluster: 'c1', sourceKey: 's1', tags: [], score: 0.9, title: 'matlab signal filter design', body: '' },
  { id: 'x2', cluster: 'c2', sourceKey: 's2', tags: [], score: 0.88, title: 'matlab signal filter design tool', body: '' },
  { id: 'y', cluster: 'c3', sourceKey: 's3', tags: [], score: 0.8, title: 'write a web article', body: '' },
]
const picked = selectRows(mmrPool, { limit: 2 })
check('mmr avoids near duplicate', picked.map((r) => r.id), ['x1', 'y'])

// --- two sources must interleave, not run one after the other
const twoSources = []
for (let i = 0; i < 6; i += 1) twoSources.push({ id: 's' + i, cluster: 'c' + i, sourceKey: 'skills', tags: [], score: 0.9 - i * 0.01, title: 'skill ' + i, body: '' })
for (let i = 0; i < 3; i += 1) twoSources.push({ id: 'm' + i, cluster: 'm' + i, sourceKey: 'mnemon', tags: [], score: 0.8 - i * 0.01, title: 'memory ' + i, body: '' })
const mixed = selectRows(twoSources, { limit: 3 })
check('mixed sources in first page', mixed.map((r) => r.sourceKey).sort().join(','), 'mnemon,skills,skills')

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
