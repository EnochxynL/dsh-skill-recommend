/**
 * Host half of the skill-suggest bundle.
 *
 * Reads the Harness skill registry instead of scanning the filesystem, so DSH
 * keeps ownership of discovery, ranking, de-duplication and the invocation
 * policy. Skills whose `disable-model-invocation` is set are dropped: such a
 * skill is invisible to the model, so a recommender that proposed it would be
 * inventing work the user never asked to be offered. The registry keeps all
 * four invocation combinations, so filtering is the consumer's job — this is
 * the same rule `dsh-tool-skill` applies to the model catalogue.
 *
 * Reading scope matters. `skill-filesystem` is mounted per agent preset (the
 * top-level row is disabled), so a plugin reading the global layer alone sees
 * only whatever the preset exposes globally. The authoritative view is the
 * one an agent's own context returns, so the catalogue is refreshed from
 * `agent/created` and cached for the page.
 *
 * Delivery: the catalogue reaches the page through the documented
 * `webserver/index-inject` table as one `global` row. A custom HTTP route was
 * tried first and answered 400 before the handler ran, so the boot-payload
 * path is used instead — no route table, no trust fence.
 */

/** Global the injected catalogue is published under. */
const GLOBAL_KEY = '__SKILL_SUGGEST_CATALOG__'

/** Services this plugin needs before it can activate. */
export const inject = ['skills', 'webServer']

/**
 * Whether a skill summary may be surfaced to the model and therefore to us.
 * Mirrors `isModelInvocable` from `@deepseek-ai/dsh-skill`; inlined so the
 * bundle needs no dependency on a package it does not own.
 */
function isModelInvocable(skill) {
  return Boolean(skill && skill.invocation && skill.invocation.modelInvocable)
}

/** Reduce a registry summary to the fields the recommender uses. */
function toRow(skill) {
  return {
    name: skill.name,
    description: skill.description,
    whenToUse: skill.whenToUse ?? null,
    source: skill.source,
    provider: skill.provider,
  }
}

/** Last successfully read catalogue, or undefined before the first read. */
let catalogue

/**
 * Read every skill visible through one registry and publish it as the
 * catalogue the page receives.
 * @param registry - a `ctx.skills` (or `agent.ctx.skills`) instance.
 * @param options - snapshot options; `cwd` selects project roots.
 * @param origin - diagnostic label for where this read came from.
 */
async function publishFrom(registry, options, origin) {
  try {
    const snapshot = await registry.snapshot(options)
    const visible = snapshot.skills.filter(isModelInvocable)
    catalogue = {
      complete: snapshot.complete,
      origin,
      cwd: options.cwd ?? null,
      total: snapshot.skills.length,
      visible: visible.length,
      skills: visible.map(toRow),
    }
  } catch (error) {
    console.log('[skill-suggest] read failed from', origin, String(error))
    if (catalogue !== undefined) return
    catalogue = {
      complete: false,
      origin,
      cwd: options.cwd ?? null,
      total: 0,
      visible: 0,
      skills: [],
      error: String(error && error.message ? error.message : error),
    }
  }
}

export function apply(ctx) {
  const cwd = process.cwd()

  // Global layer: a useful floor, but only the preset layers carry the real set.
  void publishFrom(ctx.skills, { cwd }, 'global')

  // Per-agent read: this is the view the model itself gets. `agent/created`
  // delivers a payload object, not the agent.
  ctx.on('agent/created', (payload) => {
    const agent = payload && payload.agent
    const agentCtx = agent && agent.ctx
    if (!agentCtx || !agentCtx.skills) return
    const readAgent = () => void publishFrom(agentCtx.skills, {}, 'agent')
    readAgent()
    // Keep the cached page payload fresh across catalogue changes.
    ctx.effect(() => agentCtx.on('skills/change', readAgent))
  })

  ctx.on('webserver/index-inject', (table) => {
    if (catalogue === undefined) return
    table.push({ kind: 'global', name: GLOBAL_KEY, value: catalogue })
  })
}
