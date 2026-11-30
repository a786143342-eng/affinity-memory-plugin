/**
 * Pure memory-dynamics helpers.
 *
 * These are deliberately independent of engine state so they can be tested
 * without a store. The engine supplies the rows and applies the result.
 */

const CJK_RE = /[\u3400-\u9fff]{2,}/gu;
const LATIN_RE = /[a-z0-9][a-z0-9_-]{1,}/giu;

const CLUSTER_STOPWORDS = new Set([
  '一起', '今天', '昨天', '明天', '然后', '就是', '还是', '这个', '那个',
  '什么', '怎么', '因为', '所以', '但是', '可以', '没有', '一个', '我们',
  '他们', '自己', '时候', '现在', '已经', '觉得', '知道', '事情', '东西',
]);

export function tokenize(text) {
  const source = String(text ?? '').toLowerCase();
  if (!source) return [];
  const tokens = [];
  for (const match of source.matchAll(CJK_RE)) {
    const word = match[0];
    if (word.length <= 6) tokens.push(word);
    // A Chinese sentence has no spaces; add bigrams so overlapping clauses
    // still match even when the full run is longer than six characters.
    for (let index = 0; index + 2 <= word.length; index += 1) {
      const bigram = word.slice(index, index + 2);
      if (!CLUSTER_STOPWORDS.has(bigram)) tokens.push(bigram);
    }
  }
  for (const match of source.matchAll(LATIN_RE)) tokens.push(match[0]);
  return [...new Set(tokens.filter((token) => token && !CLUSTER_STOPWORDS.has(token)))];
}

function memoryTokens(memory) {
  const parts = [memory.summary, memory.detail, memory.headline];
  for (const tag of [
    ...(memory.emotionTags ?? []),
    ...(memory.eventTags ?? []),
    ...(memory.layers?.layerTags?.L1 ?? []),
    ...(memory.layers?.layerTags?.L2 ?? []),
  ]) {
    parts.push(String(tag).includes(':') ? String(tag).split(':').slice(1).join(':') : tag);
  }
  return new Set(tokenize(parts.filter(Boolean).join(' ')));
}

/**
 * Inverse document frequency over the person's own memories.
 * Returns a multiplier in [1, 2]: a query made of very common words stays near
 * 1, a rare word can nearly double its relevance.
 */
export function idfWeight(query, documents = []) {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return { factor: 1, average: 0, matched: 0 };
  const rows = documents.map((text) => new Set(tokenize(text)));
  if (rows.length === 0) return { factor: 1, average: 0, matched: 0 };
  const weights = [];
  for (const token of queryTokens) {
    const df = rows.reduce((count, row) => count + (row.has(token) ? 1 : 0), 0);
    if (df === 0) continue;
    weights.push(1 + Math.log((rows.length + 1) / (df + 1)));
  }
  if (weights.length === 0) return { factor: 1, average: 0, matched: 0 };
  const average = weights.reduce((sum, value) => sum + value, 0) / weights.length;
  return {
    factor: Math.max(1, Math.min(2, average)),
    average,
    matched: weights.length,
  };
}

/**
 * Cluster event memories by shared tags/tokens and time proximity. The
 * originals are never merged: a cluster is a recall-time view.
 */
export function clusterMemories(memories = [], {
  windowHours = 72,
  minShared = 2,
  minSize = 2,
} = {}) {
  const rows = memories.filter((memory) => memory && memory.id);
  const parent = rows.map((_, index) => index);
  const find = (index) => {
    let root = index;
    while (parent[root] !== root) root = parent[root];
    while (parent[index] !== index) {
      const next = parent[index];
      parent[index] = root;
      index = next;
    }
    return root;
  };
  const union = (a, b) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };
  const tokens = rows.map(memoryTokens);
  const times = rows.map((memory) => {
    const value = Date.parse(memory.createdAt ?? memory.timeSpanStart ?? '');
    return Number.isFinite(value) ? value : 0;
  });
  const windowMs = Math.max(1, Number(windowHours) || 72) * 3_600_000;
  for (let left = 0; left < rows.length; left += 1) {
    for (let right = left + 1; right < rows.length; right += 1) {
      if (rows[left].personId !== rows[right].personId) continue;
      if (times[left] && times[right] && Math.abs(times[left] - times[right]) > windowMs) continue;
      let shared = 0;
      for (const token of tokens[left]) {
        if (tokens[right].has(token)) shared += 1;
        if (shared >= minShared) break;
      }
      if (shared >= minShared) union(left, right);
    }
  }
  const groups = new Map();
  rows.forEach((memory, index) => {
    const root = find(index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push({ memory, index });
  });
  const clusters = [];
  for (const members of groups.values()) {
    if (members.length < Math.max(2, Number(minSize) || 2)) continue;
    const ids = members.map((item) => item.memory.id);
    const timesInGroup = members.map((item) => times[item.index]).filter(Boolean);
    const sharedTags = [...members[0] ? tokens[members[0].index] : []]
      .filter((token) => members.every((item) => tokens[item.index].has(token)))
      .slice(0, 6);
    clusters.push({
      id: `cluster_${String(ids[0]).replace(/^mem_/, '')}`,
      memoryIds: ids,
      size: ids.length,
      start: timesInGroup.length > 0 ? new Date(Math.min(...timesInGroup)).toISOString() : null,
      end: timesInGroup.length > 0 ? new Date(Math.max(...timesInGroup)).toISOString() : null,
      sharedTokens: sharedTags,
    });
  }
  clusters.sort((a, b) => b.size - a.size || String(a.id).localeCompare(String(b.id)));
  return clusters;
}

/** Spacing effect: each successful recall makes the trace a little stabler. */
export function stabilityDaysFor(retrievedCount = 0, { step = 0.25, cap = 8 } = {}) {
  const count = Math.max(0, Number(retrievedCount) || 0);
  return Math.max(1, Math.min(Number(cap) || 8, 1 + count * (Number(step) || 0.25)));
}

/**
 * Temporary importance with an explicit clear point. Before v0.49 this only
 * decayed; an old memory could keep a tiny non-zero temporary boost forever.
 */
export function tempImportanceValue(raw, lastAt, now, {
  halfLifeDays = 10,
  clearAfterHours = 24,
} = {}) {
  const value = Number(raw) || 0;
  if (value <= 0) return 0;
  const last = Date.parse(lastAt ?? '');
  if (!Number.isFinite(last)) return value;
  const hours = Math.max(0, (now - last) / 3_600_000);
  if (clearAfterHours > 0 && hours >= clearAfterHours) return 0;
  const days = hours / 24;
  // Keep the historical 10%-per-day curve; expose halfLifeDays only as a
  // readability hint rather than changing existing memory scores.
  return value * Math.exp(-0.1 * days);
}

/**
 * A single event should not rewrite a relationship-level understanding. This
 * guard only applies to relationship/theme keys and only when there is one
 * independent evidence row: it caps confidence rather than deleting the write.
 */
export function contaminationGuard({
  key = '',
  evidenceCount = 0,
  confidence = 0.5,
  enabled = false,
} = {}) {
  if (!enabled) return { guarded: false, confidence };
  const relationshipLevel = /^(?:relationship|theme)\./u.test(String(key));
  if (!relationshipLevel) return { guarded: false, confidence };
  if (Number(evidenceCount) >= 2) return { guarded: false, confidence };
  return {
    guarded: true,
    confidence: Math.min(Number(confidence) || 0, 0.45),
    reason: '关系级认知只有一条证据，先压到 0.45，等第二条独立证据再升。',
  };
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/**
 * Base half-life is only a starting point; a relationship with more contact
 * and more positive weight cools down more slowly. This replaces the old
 * "fixed day cutoff" with a relationship-specific time scale.
 */
export function cyberHalfLifeDays({
  baseHalfLifeDays = 75,
  eventCount = 0,
  affinity = 0,
  minHalfLifeDays = 14,
  maxHalfLifeDays = 240,
} = {}) {
  const base = Math.max(1, Number(baseHalfLifeDays) || 75);
  const events = Math.max(0, Number(eventCount) || 0);
  const affinityPart = clamp((Number(affinity) || 0) / 200, 0, 1);
  const eventPart = Math.min(1.5, Math.log1p(events) / 4);
  const halfLife = base * (1 + affinityPart + eventPart);
  return clamp(halfLife, Math.max(1, Number(minHalfLifeDays) || 14), Math.max(1, Number(maxHalfLifeDays) || 240));
}

/** Continuous relationship vitality: 1 at last contact, 0.5 after one half-life. */
export function cyberVitality({ idleDays = 0, halfLifeDays = 75 } = {}) {
  const idle = Math.max(0, Number(idleDays) || 0);
  const half = Math.max(1, Number(halfLifeDays) || 75);
  return {
    idleDays: idle,
    halfLifeDays: half,
    vitality: 0.5 ** (idle / half),
  };
}

/**
 * Cyber death is a state transition, not a delete. The person keeps their
 * memories and cards; only the active/attention surface changes.
 *
 * Instead of "180 days then fading", relationship vitality decays
 * exponentially. The stage thresholds are fixed ratios, not fixed calendar
 * days, so a strong/active relationship lasts longer than a weak one.
 */
export function cyberDeathState({
  lastActiveAt,
  now = Date.now(),
  halfLifeDays = null,
  baseHalfLifeDays = 75,
  eventCount = 0,
  affinity = 0,
  fadingThreshold = 0.35,
  memorialThreshold = 0.12,
  state = 'active',
} = {}) {
  if (state === 'archived' || state === 'deceased') {
    return { state, idleDays: null, vitality: null, halfLifeDays: null, changed: false };
  }
  const last = Date.parse(lastActiveAt ?? '');
  if (!Number.isFinite(last)) {
    return { state, idleDays: 0, vitality: 1, halfLifeDays: null, changed: false };
  }
  const idleDays = Math.max(0, (now - last) / 86_400_000);
  const half = Number.isFinite(Number(halfLifeDays)) && Number(halfLifeDays) > 0
    ? Number(halfLifeDays)
    : cyberHalfLifeDays({ baseHalfLifeDays, eventCount, affinity });
  const { vitality } = cyberVitality({ idleDays, halfLifeDays: half });
  const fading = clamp(Number(fadingThreshold) || 0.35, 0.05, 0.95);
  const memorial = Math.min(fading - 0.01, clamp(Number(memorialThreshold) || 0.12, 0.01, 0.94));
  let next = vitality <= memorial ? 'deceased' : vitality <= fading ? 'fading' : 'active';
  // Small hysteresis keeps a person from flapping around a threshold; a real
  // new interaction still resets the state in the engine.
  if (state === 'fading' && next === 'active' && vitality < fading * 1.12) next = 'fading';
  return {
    state: next,
    idleDays,
    vitality,
    halfLifeDays: half,
    changed: next !== state,
  };
}
