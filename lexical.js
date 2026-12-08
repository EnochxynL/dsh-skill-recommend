/**
 * Lexical clustering: TF-IDF over word and character n-grams, then k-means.
 *
 * A third family backend, between the prefix heuristic and sentence embeddings.
 * It reads the description rather than only the name, handles Chinese and
 * English together without a segmenter, needs no download and finishes in
 * milliseconds — so it works as a fallback when the embedding model is absent
 * and as a way to compare against embeddings on the same catalogue.
 *
 * What it cannot do is see synonymy: `article` and `长文` stay apart unless they
 * share surface tokens. For a catalogue of short, jargon-heavy capability
 * descriptions that limitation matters much less than it would on prose.
 */

/** Words that carry no grouping signal in capability descriptions. */
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'use', 'when', 'this', 'that', 'are', 'you', 'can', 'your',
  'from', 'into', 'using', 'used', 'will', 'not', 'but', 'all', 'any', 'has', 'have', 'its',
  'skill', 'skills', 'task', 'tasks', 'user', 'users', 'based', 'via', 'such', 'than',
])

/**
 * Split text into grouping tokens.
 *
 * Latin runs become lowercased words; CJK runs become unigrams and bigrams,
 * which is enough to group Chinese descriptions without a segmenter.
 *
 * @param text - description or name.
 * @returns tokens, repeats preserved.
 */
export function tokenize(text) {
  const lower = String(text || '').toLowerCase()
  const tokens = []

  for (const match of lower.matchAll(/[a-z][a-z0-9_]{1,}/g)) {
    if (!STOPWORDS.has(match[0])) tokens.push(match[0])
  }

  for (const run of lower.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let i = 0; i < run.length; i += 1) {
      tokens.push(run[i])
      if (i + 1 < run.length) tokens.push(run.slice(i, i + 2))
    }
  }

  return tokens
}

/** Cosine similarity of two L2-normalised sparse vectors stored as Maps. */
function dot(a, b) {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  let sum = 0
  for (const [token, weight] of small) {
    const other = large.get(token)
    if (other !== undefined) sum += weight * other
  }
  return sum
}

/**
 * Group skills by lexical similarity.
 *
 * @param skills - catalogue rows.
 * @returns `Map<skillName, clusterLabel>`.
 */
export function lexicalClusters(skills) {
  if (skills.length === 0) return new Map()

  const docs = skills.map((skill) => tokenize(
    (skill.whenToUse || '') + ' ' + (skill.description || '') + ' ' + skill.name,
  ))

  // Document frequency over the whole catalogue.
  const df = new Map()
  for (const doc of docs) {
    for (const token of new Set(doc)) df.set(token, (df.get(token) ?? 0) + 1)
  }
  const total = docs.length

  // TF-IDF, L2-normalised so that a dot product is a cosine.
  const vectors = docs.map((doc) => {
    const tf = new Map()
    for (const token of doc) tf.set(token, (tf.get(token) ?? 0) + 1)
    const vector = new Map()
    let norm = 0
    for (const [token, count] of tf) {
      const idf = Math.log(1 + total / (df.get(token) ?? 1))
      const weight = (1 + Math.log(count)) * idf
      if (weight === 0) continue
      vector.set(token, weight)
      norm += weight * weight
    }
    const length = Math.sqrt(norm) || 1
    for (const [token, weight] of vector) vector.set(token, weight / length)
    return vector
  })

  const k = Math.max(4, Math.min(16, Math.round(Math.sqrt(skills.length))))

  // Deterministic seeding, so the same catalogue always yields the same groups.
  const centroids = []
  for (let c = 0; c < k; c += 1) {
    centroids.push(new Map(vectors[Math.floor(((c + 0.5) / k) * vectors.length)]))
  }

  const assignment = new Array(vectors.length).fill(-1)
  for (let iteration = 0; iteration < 12; iteration += 1) {
    let moved = false
    for (let i = 0; i < vectors.length; i += 1) {
      let best = 0
      let bestScore = -Infinity
      for (let c = 0; c < centroids.length; c += 1) {
        const score = dot(vectors[i], centroids[c])
        if (score > bestScore) { bestScore = score; best = c }
      }
      if (assignment[i] !== best) { assignment[i] = best; moved = true }
    }

    // Recompute centroids as normalised sums of their members.
    const sums = centroids.map(() => new Map())
    for (let i = 0; i < vectors.length; i += 1) {
      const target = sums[assignment[i]]
      for (const [token, weight] of vectors[i]) {
        target.set(token, (target.get(token) ?? 0) + weight)
      }
    }
    for (let c = 0; c < centroids.length; c += 1) {
      let norm = 0
      for (const weight of sums[c].values()) norm += weight * weight
      const length = Math.sqrt(norm)
      if (length === 0) continue
      const next = new Map()
      for (const [token, weight] of sums[c]) next.set(token, weight / length)
      centroids[c] = next
    }
    if (!moved) break
  }

  // Label each group with its most common name prefix, then disambiguate.
  const members = centroids.map(() => [])
  for (let i = 0; i < assignment.length; i += 1) {
    members[assignment[i] < 0 ? 0 : assignment[i]].push(i)
  }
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
  const seen = new Map()
  const unique = labels.map((label) => {
    const n = (seen.get(label) ?? 0) + 1
    seen.set(label, n)
    return n === 1 ? label : label + '#' + String(n)
  })

  const map = new Map()
  for (let i = 0; i < skills.length; i += 1) {
    map.set(skills[i].name, unique[assignment[i] < 0 ? 0 : assignment[i]])
  }
  return map
}
