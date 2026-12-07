/**
 * Host half of the skill-suggest bundle.
 *
 * The catalogue is read from the Harness skill registry, so DSH keeps
 * ownership of discovery, ranking, de-duplication and invocation policy.
 * Skills whose `disable-model-invocation` is set are dropped: the model cannot
 * see them, so a recommender must not propose them either. The registry keeps
 * all four invocation combinations, so filtering is the consumer's job — this
 * mirrors what `dsh-tool-skill` does for the model catalogue.
 *
 * Two details decide whether a read returns the real set:
 *   - `scope` selects the registry layers; omitting it reads the global layer
 *     alone, which only carries bundled skills. The viewing agent itself is the
 *     scope key.
 *   - `cwd` selects project roots; it comes from `ctx.workingDirectory`.
 *
 * Delivery: the boot payload reaches the page through `webserver/index-inject`
 * as one `global` row.
 */

/** Global the injected catalogue is published under. */
const GLOBAL_KEY = '__SKILL_SUGGEST_CATALOG__'

/** Route answering the live catalogue (the page refreshes without a reload). */
const LIVE_ROUTE = '/skill-suggest/skills'

/** Route used to verify plain-handler dispatch. */
const PING_ROUTE = '/skill-suggest/ping'

/** Services this plugin needs before it can activate. */
export const inject = ['skills', 'webServer', 'workingDirectory']

/** Whether a skill summary may be surfaced to the model and therefore to us. */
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

/** Last successful catalogue, or undefined before the first read. */
let catalogue

/**
 * Read one view of the registry and adopt it as the catalogue.
 * @param ctx - plugin context owning the `skills` service.
 * @param options - snapshot options (`cwd` and `scope`).
 * @param origin - diagnostic label for where this read came from.
 */
async function publishFrom(ctx, options, origin) {
  try {
    const snapshot = await ctx.skills.snapshot(options)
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
    console.log('[skill-suggest] read failed from', origin, String(error && error.message ? error.message : error))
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

/** Read the view an agent's own catalogue comes from. */
async function readAgentView(ctx, agent, signal) {
  const cwd = await ctx.workingDirectory.ensure(agent, signal)
  await publishFrom(ctx, { cwd, scope: agent, signal }, 'agent')
}

/** JSON response helper. */
function json(res, body, status = 200) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

export async function apply(ctx) {
  // Global-layer floor, read before the first page render so the injected row
  // is always present. Awaiting here removes the race that left the panel
  // reporting "cannot read the catalogue" on a cold load.
  await publishFrom(ctx, { cwd: process.cwd() }, 'global')

  // The real set: the view the agent itself gets. `agent/created` hands over a
  // payload object, and the agent is its own registry scope key.
  ctx.on('agent/created', (payload) => {
    const agent = payload && payload.agent
    if (agent === undefined) return
    const read = () => {
      void readAgentView(ctx, agent, payload.signal).catch((error) => {
        console.log('[skill-suggest] agent read failed:', String(error && error.message ? error.message : error))
      })
    }
    read()
    ctx.effect(() => ctx.on('skills/change', read))
  })

  ctx.on('webserver/index-inject', (table) => {
    if (catalogue === undefined) return
    table.push({ kind: 'global', name: GLOBAL_KEY, value: catalogue })
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PING_ROUTE,
    handler: (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('pong') },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: LIVE_ROUTE,
    handler: (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (catalogue === undefined) { json(res, { pending: true }, 503); return }
      json(res, catalogue)
    },
  }))
}
