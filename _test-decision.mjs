/**
 * Unit tests for the decision contracts.
 * Run: node _test-decision.mjs
 */

import { choiceQuestion, scoreQuestion, noulQuestion, MAX_CHOICE_OPTIONS } from './decision.js'

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) { failures += 1; console.log('FAIL', name, '| expected', expected, '| actual', actual) }
  else console.log('ok  ', name, '=', JSON.stringify(actual))
}
const throws = (name, fn) => {
  try { fn(); failures += 1; console.log('FAIL', name, '| expected throw') }
  catch { console.log('ok  ', name, '= throws') }
}

// --- choice
const c = choiceQuestion('哪个主题值得澄清？', [
  { id: 'memory', label: '记忆里的待办' },
  { id: 'docx', label: '文档类' },
])
check('choice prompt lists ids', c.prompt().includes('memory') && c.prompt().includes('docx'), true)
check('choice accepts offered id', c.parse('{"id":"memory"}').ok, true)
check('choice rejects outside id', c.parse('{"id":"video"}').ok, false)
check('choice rejects fenced ok', c.parse('```json\n{"id":"docx"}\n```').ok, true)
check('choice rejects garbage', c.parse('I think memory').ok, false)
throws('choice needs options', () => choiceQuestion('q', []))
throws('choice rejects duplicates', () => choiceQuestion('q', [{ id: 'a', label: 'x' }, { id: 'a', label: 'y' }]))
throws('choice rejects too many', () => choiceQuestion('q', Array.from({ length: MAX_CHOICE_OPTIONS + 1 }, (_, i) => ({ id: 'i' + i, label: 'l' }))))

// --- score
const s = scoreQuestion('这条建议有多值得现在做？', [
  { score: 2, label: '不值得' },
  { score: 5, label: '一般' },
  { score: 8, label: '值得' },
])
check('score accepts rubric value', s.parse('{"score":5}').ok, true)
check('score rejects off-rubric', s.parse('{"score":6}').ok, false)
check('score rejects float', s.parse('{"score":5.5}').ok, false)
check('score rejects 0..100 style', s.parse('{"score":73}').ok, false)
throws('score rubric range enforced', () => scoreQuestion('q', [{ score: 1, label: 'x' }]))

// --- noul
const n = noulQuestion('这条记忆还值得推进吗？')
check('noul yes', n.parse('{"answer":true}'), { ok: true, answer: true })
check('noul no', n.parse('{"answer":false}'), { ok: true, answer: false })
check('noul null is not a no', n.parse('{"answer":null}').ok, false)
check('noul rejects prose', n.parse('probably yes').ok, false)

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
