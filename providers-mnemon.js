/**
 * Mnemon provider: turn the user's own project documents into candidates.
 *
 * This is the difference between "here are skills you could use" and "here is
 * the thing you were in the middle of". Mnemon keeps a document per piece of
 * work the user has done or is doing, with a title, a description and the paths
 * it touched; that is exactly the raw material for "what should I do today".
 *
 * Read-only on purpose. The store belongs to the memory plugin, and a
 * recommender has no business writing to it — seeding or editing memories is
 * the user's action, not a side effect of showing a card.
 *
 * The documents are notes, not tasks, so one constrained model call turns them
 * into task sentences. That call only happens when documents exist, and its
 * output is validated before use: anything unparseable yields no candidates
 * rather than invented ones.
 */

import { readFile, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'

/** How many documents to consider, newest first. */
const DOC_LIMIT = 10
/** How many tasks the model may propose. */
const TASK_LIMIT = 4
/** A task the model rates below this is dropped. */
const RELEVANCE_FLOOR = 0.45

const TASK_SYSTEM = [
  'You are looking at notes about work this user has already done or is in the middle of.',
  'Propose what they could pick up TODAY, building on that work.',
  '',
  'Rules:',
  '- Ground every task in a note. Name the actual thing: the module, the bug, the document.',
  '- Prefer work the notes show as unfinished, blocked, or explicitly deferred.',
  '- A task must be startable today without waiting on someone else.',
  '- Do not repeat the note title verbatim; say what to do next with it.',
  '- Chinese output, one short sentence per task, no trailing punctuation.',
  '',
  'Reply with compact JSON only:',
  '{"t":[{"title":"...","from":"<document id or title fragment>","u":0}]}',
  'u is usefulness 0-100 for this user today.',
].join('\n')

/**
 * Directory holding the memory store.
 *
 * Mnemon defaults to `.mnemon` next to the Harness home, which is what this
 * resolves for a standard install. `mnemonDir` in the plugin config overrides
 * it when the user keeps memory somewhere else.
 *
 * @param configured - explicit directory from config.
 * @returns an absolute path.
 */
export function mnemonDir(configured) {
  if (typeof configured === 'string' && configured.length > 0) return configured
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home.length > 0) return join(dirname(home), '.mnemon')
  return join(homedir(), '.mnemon')
}

/**
 * Read the YAML frontmatter of a Mnemon document.
 *
 * Only the few scalar fields the provider needs; the body is skipped. A full
 * YAML parser would be a dependency for four keys.
 *
 * @param text - document text.
 * @returns `{id, title, description, status, updatedAt}`.
 */
export function parseFrontmatter(text) {
  const result = { id: '', title: '', description: '', status: '', updatedAt: 0 }
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (match === null) return result
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([a-z_]+):\s*(.*)$/.exec(line)
    if (field === null) continue
    const key = field[1]
    const value = field[2].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')
    if (key === 'id') result.id = value
    else if (key === 'title') result.title = value
    else if (key === 'description') result.description = value
    else if (key === 'status') result.status = value
    else if (key === 'updated_at') result.updatedAt = Date.parse(value) || 0
  }
  return result
}

/**
 * Load the newest active documents.
 *
 * @param dir - memory store directory.
 * @param limit - how many to read.
 * @returns parsed documents, newest first.
 */
export async function loadDocuments(dir, limit = DOC_LIMIT) {
  const active = join(dir, 'documents', 'active')
  let names
  try {
    names = await readdir(active)
  } catch {
    return []
  }
  const docs = []
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    try {
      const text = await readFile(join(active, name), 'utf8')
      const meta = parseFrontmatter(text)
      if (meta.title.length === 0) continue
      docs.push(meta)
    } catch {
      // A single unreadable document must not hide the rest.
    }
  }
  docs.sort((a, b) => b.updatedAt - a.updatedAt)
  return docs.slice(0, limit)
}

/**
 * Pick documents for the prompt: mostly recent, with a spread from the rest.
 *
 * Taking only the newest N means early work — including memories backfilled
 * from sessions that predate the memory plugin — never gets a chance to be
 * proposed. Recent work is still favoured, but a few older documents are
 * sampled evenly so long-running threads stay visible.
 *
 * @param dir - memory store directory.
 * @param newest - how many of the most recent documents to include.
 * @param spread - how many older documents to sample.
 * @returns documents for the prompt.
 */
export async function selectDocuments(dir, newest = 7, spread = 3) {
  const all = await loadDocuments(dir, 10000)
  if (all.length <= newest) return all
  const head = all.slice(0, newest)
  const rest = all.slice(newest)
  if (rest.length === 0) return head
  const picked = []
  const step = Math.max(1, Math.floor(rest.length / spread))
  for (let i = 0; i < rest.length && picked.length < spread; i += step) picked.push(rest[i])
  return head.concat(picked)
}

/**
 * Build the mnemon provider.
 *
 * @param deps - `{getOptions, complete}`.
 * @returns a provider.
 */
export function createMnemonProvider(deps) {
  return {
    id: 'mnemon',
    title: '记忆里的未完事项',

    async available() {
      const options = deps.getOptions()
      const docs = await loadDocuments(mnemonDir(options.mnemonDir), 1)
      if (docs.length === 0) return { ok: false, reason: '记忆库里还没有文档' }
      return { ok: true }
    },

    async fetch(ctx) {
      const options = deps.getOptions()
      const docs = await selectDocuments(mnemonDir(options.mnemonDir), 7, 3)
      if (docs.length === 0) return []

      const needsModel = options.polish === 'llm'
      if (!needsModel) {
        // Without a model the notes cannot be turned into task sentences, and
        // showing raw note titles as "things to do" would be dishonest.
        return []
      }

      const selection = await deps.resolveModel(ctx)
      const menu = docs.map((doc, i) => {
        const head = String(i + 1) + '. ' + doc.title
        const body = doc.description.replace(/\s+/g, ' ').trim()
        return body.length === 0 ? head : head + '\n   ' + (body.length > 220 ? body.slice(0, 219) + '…' : body)
      }).join('\n')

      let tasks = []
      try {
        const raw = await deps.complete(ctx, selection, {
          system: TASK_SYSTEM,
          user: menu,
          temperature: 0.6,
        })
        const parsed = parseTasks(raw)
        tasks = parsed.slice(0, TASK_LIMIT)
      } catch (error) {
        console.log('[skill-recommend] mnemon proposal failed:', String(error && error.message ? error.message : error))
        return []
      }

      const byTitle = new Map(docs.map((doc) => [doc.title, doc]))
      const candidates = []
      for (const task of tasks) {
        const title = String(task.title || '').trim()
        if (title.length === 0) continue
        const usefulness = Number(task.usefulness ?? task.u)
        const relevance = Number.isFinite(usefulness) ? Math.min(1, Math.max(0, usefulness / 100)) : 0.5
        if (relevance < RELEVANCE_FLOOR) continue
        const source = byTitle.get(String(task.from || '').trim())
          || docs.find((doc) => String(task.from || '').includes(doc.title.slice(0, 12)))
        candidates.push({
          id: 'mnemon:' + (source ? source.id || source.title : title),
          provider: 'mnemon',
          title,
          body: source ? source.description : '',
          tags: ['memory'],
          cluster: 'memory',
          sourceKey: 'mnemon',
          prompt: '接着做：' + title,
          relevance,
          publishedAt: source ? source.updatedAt : undefined,
          lane: 'normal',
          meta: { skill: 'mnemon', skills: [], needs: '', reason: source ? source.title : '', capability: 60, verdict: 'recommend' },
        })
      }
      return candidates
    },
  }
}

/**
 * Parse the model's task list, tolerating a fenced code block.
 *
 * Unparseable output yields no tasks rather than a guess: an invented task is
 * worse than a missing one.
 *
 * @param text - raw model reply.
 * @returns an array of `{title, from, usefulness}`.
 */
export function parseTasks(text) {
  const source = String(text || '')
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(source)
  const body = fenced === null ? source : fenced[1]
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return []
  try {
    const parsed = JSON.parse(body.slice(start, end + 1))
    const list = Array.isArray(parsed.t) ? parsed.t : (Array.isArray(parsed.tasks) ? parsed.tasks : [])
    return list.filter((item) => item !== null && typeof item === 'object' && typeof item.title === 'string')
  } catch {
    return []
  }
}
