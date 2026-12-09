/**
 * Local sentence-embedding clustering.
 *
 * The prefix heuristic (`name.slice(0, indexOf('-'))`) splits one toolchain
 * across many "families" — `building-simulink-models` and
 * `authoring-simulink-inputs` land in different groups although both belong to
 * Simulink work — which weakens exactly the diversity the menu is built for.
 * Sentence embeddings group by meaning instead.
 *
 * Everything here is optional: the model is loaded lazily, on the first pool
 * build that asks for it, and every failure falls back to the prefix grouping so
 * a missing dependency or an offline machine degrades instead of breaking.
 *
 * Inference is CPU-only and synchronous inside the host process. A few hundred
 * short texts cost roughly 1-2 s, which is acceptable for a once-a-day pool
 * build; it is not acceptable per keystroke, and nothing calls it that often.
 */

import { join } from 'node:path'
import { homedir } from 'node:os'

/** Cached pipeline promise, so the model loads at most once per process. */
let pipelinePromise

/** Whether the last load attempt failed, with the reason. */
let loadFailure

/**
 * Directory holding downloaded models.
 * @returns an absolute path under the DSH home.
 */
function modelCacheDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'cache', 'skill-recommend-models')
}

/**
 * Load the feature-extraction pipeline, once.
 * @param model - Hugging Face model id.
 * @returns the pipeline, or throws with the loader's message.
 */
async function getPipeline(model) {
  if (pipelinePromise !== undefined) return pipelinePromise
  if (loadFailure !== undefined) throw new Error(loadFailure)

  pipelinePromise = (async () => {
    const mod = await import('@huggingface/transformers')
    const { pipeline, env } = mod
    env.cacheDir = modelCacheDir()
    try {
      return await pipeline('feature-extraction', model, { dtype: 'q8' })
    } catch (firstError) {
      // A blocked huggingface.co is common on this network; retry through the
      // mirror before giving up on the model entirely.
      env.remoteHost = 'https://hf-mirror.com'
      return await pipeline('feature-extraction', model, { dtype: 'q8' })
    }
  })()

  try {
    return await pipelinePromise
  } catch (error) {
    loadFailure = String(error && error.message ? error.message : error)
    pipelinePromise = undefined
    throw new Error(loadFailure)
  }
}

/** Cosine similarity of two equal-length vectors. */
function cosine(a, b) {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/**
 * Group skills by embedding similarity.
 *
 * Greedy single-pass clustering: each text joins the most similar existing
 * centroid above `threshold`, otherwise it starts a new group. That is enough
 * for a few hundred items and avoids pulling in a clustering library.
 *
 * @param skills - catalogue rows.
 * @param options.model - embedding model id.
 * @param options.threshold - cosine threshold for joining an existing group.
 * @returns `Map<skillName, clusterLabel>`, or undefined when the model is unusable.
 */
export async function embedClusters(skills, options) {
  if (skills.length === 0) return undefined

  const texts = skills.map((skill) => {
    const raw = (skill.whenToUse || skill.description || skill.name).replace(/\s+/g, ' ').trim()
    // e5 models are trained with a task prefix; clustering is symmetric, so the
    // passage form is used for every text.
    return 'passage: ' + (raw.length > 320 ? raw.slice(0, 320) : raw)
  })

  let extract
  try {
    extract = await getPipeline(options.model)
  } catch (error) {
    console.log('[skill-recommend] embedding model unavailable, using prefixes:', String(error && error.message ? error.message : error))
    return undefined
  }

  let output
  try {
    output = await extract(texts, { pooling: 'mean', normalize: true, batch_size: 8 })
  } catch (error) {
    console.log('[skill-recommend] embedding failed, using prefixes:', String(error && error.message ? error.message : error))
    return undefined
  }

  const dims = output.dims[1]
  const flat = output.data
  const vectors = []
  for (let i = 0; i < skills.length; i += 1) {
    vectors.push(Array.from(flat.slice(i * dims, (i + 1) * dims)))
  }

  // k-means rather than a cosine threshold. Measured on this catalogue, e5
  // gives unrelated short texts around 0.79 and related ones around 0.92, so a
  // single absolute cut-off either merges everything or splits noise. A fixed
  // number of groups is predictable and needs no tuning.
  const k = Math.max(4, Math.min(16, Math.round(Math.sqrt(skills.length))))

  // Deterministic seeding: evenly spaced picks. Random seeds would make the
  // same catalogue produce different families on every build.
  const centroids = []
  for (let c = 0; c < k; c += 1) {
    centroids.push(vectors[Math.floor(((c + 0.5) / k) * vectors.length)].slice())
  }

  const assignment = new Array(vectors.length).fill(-1)
  for (let iteration = 0; iteration < 12; iteration += 1) {
    let moved = false
    for (let i = 0; i < vectors.length; i += 1) {
      let best = 0
      let bestScore = -Infinity
      for (let c = 0; c < centroids.length; c += 1) {
        const score = cosine(vectors[i], centroids[c])
        if (score > bestScore) { bestScore = score; best = c }
      }
      if (assignment[i] !== best) { assignment[i] = best; moved = true }
    }
    const sums = centroids.map(() => new Array(dims).fill(0))
    const counts = centroids.map(() => 0)
    for (let i = 0; i < vectors.length; i += 1) {
      const c = assignment[i]
      counts[c] += 1
      const sum = sums[c]
      for (let d = 0; d < dims; d += 1) sum[d] += vectors[i][d]
    }
    for (let c = 0; c < centroids.length; c += 1) {
      if (counts[c] === 0) continue
      for (let d = 0; d < dims; d += 1) centroids[c][d] = sums[c][d] / counts[c]
    }
    if (!moved) break
  }

  // Group member indices for labelling.
  const members = centroids.map(() => [])
  for (let i = 0; i < assignment.length; i += 1) {
    const c = assignment[i] < 0 ? 0 : assignment[i]
    members[c].push(i)
  }

  // Label each cluster with its most common name prefix, so a group called
  // "simulink" reads better than "cluster 7".
  const labels = members.map((indices) => {
    const counts = new Map()
    for (const index of indices) {
      const name = skills[index].name
      const dash = name.indexOf('-')
      const prefix = dash > 0 ? name.slice(0, dash) : name
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1)
    }
    let best = 'misc'
    let bestCount = 0
    for (const [prefix, count] of counts) {
      if (count > bestCount) { bestCount = count; best = prefix }
    }
    return best
  })

  // Disambiguate duplicate labels.
  const seen = new Map()
  const unique = labels.map((label) => {
    const n = (seen.get(label) ?? 0) + 1
    seen.set(label, n)
    return n === 1 ? label : label + '#' + String(n)
  })

  const map = new Map()
  for (let i = 0; i < skills.length; i += 1) {
    map.set(skills[i].name, unique[assignment[i]])
  }
  return map
}
