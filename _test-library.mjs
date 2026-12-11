/**
 * Unit tests for the library module.
 * Run: node _test-library.mjs
 */

import { emptyLibrary, saveToLibrary, removeFromLibrary, isSaved, LIBRARY_CAP } from './library.js'

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) { failures += 1; console.log('FAIL', name, '| expected', expected, '| actual', actual) }
  else console.log('ok  ', name, '=', JSON.stringify(actual))
}

const entry = { id: 'skills:docx', title: '写周报', provider: 'skills', prompt: '用 docx 做周报', savedAt: 1000 }

let lib = saveToLibrary(emptyLibrary(), entry)
check('saved count', lib.items.length, 1)
check('saved title', lib.items[0].title, '写周报')
check('isSaved', isSaved(lib, 'skills:docx'), true)
check('not saved', isSaved(lib, 'skills:other'), false)

// --- re-saving refreshes instead of duplicating
lib = saveToLibrary(lib, { ...entry, title: '写周报（改）', savedAt: 2000 })
check('no duplicate', lib.items.length, 1)
check('snapshot refreshed', lib.items[0].title, '写周报（改）')

// --- newest first
lib = saveToLibrary(lib, { id: 'mnemon:1', title: '收尾 P2', provider: 'mnemon', prompt: 'x', savedAt: 3000 })
check('newest first', lib.items[0].id, 'mnemon:1')

// --- removal
lib = removeFromLibrary(lib, 'mnemon:1')
check('removed', lib.items.length, 1)
check('removed id gone', isSaved(lib, 'mnemon:1'), false)

// --- invalid entries are ignored
lib = saveToLibrary(lib, { id: '', title: 'x' })
lib = saveToLibrary(lib, { id: 'a', title: '' })
check('invalid ignored', lib.items.length, 1)

// --- cap
let big = emptyLibrary()
for (let i = 0; i < LIBRARY_CAP + 10; i += 1) {
  big = saveToLibrary(big, { id: 'id' + i, title: 't' + i, provider: 'skills', prompt: '', savedAt: i })
}
check('capped', big.items.length, LIBRARY_CAP)
check('kept newest', big.items[0].id, 'id' + (LIBRARY_CAP + 9))

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
