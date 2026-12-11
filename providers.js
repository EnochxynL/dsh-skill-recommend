/**
 * Candidate providers.
 *
 * A provider turns one kind of source into `Candidate` rows. The core layer
 * scores and selects them without knowing where they came from, so adding a
 * source means implementing this interface rather than editing the pipeline.
 *
 * A provider owns its own data access and, where the source needs it, its own
 * model calls: the skills provider has to ask a model to phrase a task, while a
 * future search provider would just map results. The core only sees candidates.
 *
 * Failures are neutral. A provider that cannot reach its source returns an
 * empty list and says why; it must not throw, because one broken source must
 * never empty the card.
 */

import { buildMenu, createLlm, createRules, familyOf } from './semantic.js'
import { embedClusters } from './embedding.js'
import { lexicalClusters } from './lexical.js'
import { createMnemonProvider } from './providers-mnemon.js'

/** How many skills per family enter the menu. */
export const MENU_PER_FAMILY = 4
/** Upper bound on menu lines handed to the model. */
export const MENU_MAX_LINES = 60
/** A task scoring under this on "could the skill do it" is dropped outright. */
export const CAPABILITY_FLOOR = 45

/**
 * @typedef {object} Candidate
 * @property {string} id - canonical identity, `<provider>:<localId>`.
 * @property {string} provider - provider id.
 * @property {string} title - one line shown to the user.
 * @property {string} body - text used for similarity and diagnostics.
 * @property {string[]} tags - topic tags for fatigue statistics.
 * @property {string} cluster - topic bucket; one per cluster in a card.
 * @property {string} sourceKey - source family, for monotony statistics.
 * @property {string} prompt - text put in the composer when picked.
 * @property {number} relevance - 0..1, time-neutral.
 * @property {number} [publishedAt] - publication time, when the source has one.
 * @property {'normal'|'explore'} [lane] - exploration lane.
 * @property {object} [meta] - provider-private fields.
 */

/**
 * Turn one scored skill row into a candidate.
 *
 * @param row - the skills pipeline's scored row.
 * @returns a candidate.
 */
export function candidateFromSkill(row) {
  const skill = row.skills[0] || 'misc'
  return {
    id: 'skills:' + skill,
    provider: 'skills',
    title: row.title,
    body: (row.reason || '') + ' ' + (row.needs || '') + ' ' + skill,
    tags: [familyOf(skill)],
    cluster: row.cluster,
    sourceKey: 'skills',
    prompt: '用 ' + skill + ' 帮我做一件事：' + row.title,
    relevance: Math.min(1, Math.max(0, (Number(row.score) || 0) / 100)),
    lane: 'normal',
    meta: {
      skill,
      skills: row.skills,
      needs: row.needs,
      capability: row.capability,
      verdict: row.verdict,
      reason: row.reason,
    },
  }
}

/**
 * Build the skills provider.
 *
 * @param deps - `{getCatalogue, getOptions, complete, resolveModel}`.
 * @returns a provider.
 */
export function createSkillsProvider(deps) {
  return {
    id: 'skills',
    title: '已安装的 skill',

    async available() {
      const catalogue = deps.getCatalogue()
      if (catalogue === undefined) return { ok: false, reason: '目录尚未就绪' }
      if (catalogue.skills.length === 0) return { ok: false, reason: '没有可用的 skill' }
      return { ok: true }
    },

    async fetch(ctx) {
      const catalogue = deps.getCatalogue()
      const options = deps.getOptions()
      if (catalogue === undefined) return []

      const rules = createRules()
      const llm = createLlm({ complete: deps.complete })
      const polisher = options.polish === 'llm' ? llm : rules
      const judge = options.judge === 'llm' ? llm : rules
      const needsModel = options.polish === 'llm' || options.judge === 'llm'
      const selection = needsModel ? await deps.resolveModel(ctx) : { provider: '', model: '' }

      const baseline = catalogue.skills.filter((skill) => !String(skill.source || '').startsWith('project'))

      let clusters
      if (options.cluster === 'embed') {
        clusters = await embedClusters(baseline, { model: options.embedModel })
      } else {
        clusters = lexicalClusters(baseline)
      }
      if (clusters === undefined) clusters = lexicalClusters(baseline)

      const menu = buildMenu(baseline, clusters, MENU_PER_FAMILY, MENU_MAX_LINES)
      const profileLine = typeof deps.getProfileSummary === 'function' ? deps.getProfileSummary() : ''
      const proposals = await polisher.polish(ctx, selection, menu, profileLine)

      const hints = new Map()
      for (const skill of baseline) {
        const raw = (skill.whenToUse || skill.description || '').replace(/\s+/g, ' ').trim()
        hints.set(skill.name, raw.length > 160 ? raw.slice(0, 159) + '…' : raw)
      }
      for (const proposal of proposals) {
        const own = {}
        for (const name of proposal.skills || []) {
          const hint = hints.get(name)
          if (hint !== undefined) own[name] = hint
        }
        proposal.hints = own
      }

      const judgments = await judge.judge(ctx, selection, proposals)
      const byIndex = new Map()
      for (const judgment of judgments) byIndex.set(Number(judgment.index), judgment)

      if (typeof deps.reportMeta === 'function') {
        deps.reportMeta({
          backend: { polish: polisher.name, judge: judge.name },
          model: needsModel ? selection.provider + '/' + selection.model : null,
        })
      }

      const rows = []
      for (let i = 0; i < proposals.length; i += 1) {
        const judgment = byIndex.get(i + 1)
        if (judgment === undefined) continue
        const proposal = proposals[i]
        const executable = Number(judgment.executable) || 0
        const value = Number(judgment.value) || 0
        const fit = Number(judgment.fit) || 0
        const capability = Number(judgment.capability ?? judgment.k) || 0
        const usable = judgment.verdict !== 'reject' && capability >= CAPABILITY_FLOOR
        rows.push({
          title: String(proposal.title || ''),
          skills: Array.isArray(proposal.skills) ? proposal.skills : [],
          needs: String(proposal.needs || ''),
          cluster: String(proposal.cluster || familyOf(proposal.skills?.[0] || 'misc')),
          capability,
          score: Math.round(executable * 0.3 + value * 0.2 + fit * 0.25 + capability * 0.25),
          verdict: usable ? String(judgment.verdict || 'maybe') : 'reject',
          reason: String(judgment.reason || ''),
        })
      }

      return rows
        .filter((row) => row.verdict !== 'reject')
        .map(candidateFromSkill)
    },
  }
}

/**
 * A provider that is declared but not implemented yet.
 *
 * It exists so the registry — and anything that lists sources — already has a
 * slot for it, and so `available()` can explain the missing piece instead of
 * the feature silently not existing.
 *
 * @param id - provider id.
 * @param title - display name.
 * @param reason - what it would need to work.
 * @returns a provider that never yields candidates.
 */
export function createPlannedProvider(id, title, reason) {
  return {
    id,
    title,
    async available() { return { ok: false, reason } },
    async fetch() { return [] },
  }
}

/**
 * All known providers.
 *
 * `mnemon` and `search` are declared, not implemented: they need a memory
 * service and a search service respectively, and neither exists in this plugin
 * yet. Wiring them means implementing `fetch` and flipping `available`.
 *
 * @param deps - skills provider dependencies.
 * @returns the provider list, enabled first.
 */
export function createProviders(deps) {
  return [
    createSkillsProvider(deps),
    createMnemonProvider(deps),
    createPlannedProvider('search', '值得读的内容', '尚未接入 Free Search：需要搜索服务与配额'),
  ]
}
