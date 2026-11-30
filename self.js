/**
 * Self-profile helpers.
 *
 * This is my understanding of myself, not a fact table and not a person card.
 * It never creates an affinity target, never changes affinity, and never enters
 * another person's memories. Evidence is required so the profile cannot drift
 * into self-flattery or a mood-of-the-day diary.
 */

export const SELF_SECTIONS = Object.freeze([
  'identity',
  'trait',
  'preference',
  'boundary',
  'commitment',
  'focus',
]);

export const SELF_CONFIDENCE_CAP = 0.8;

const ABSOLUTE_WORDS = /本质|永远|从来|就是这种人|天生|注定|绝不会|绝对/u;

export function selfSectionLabel(section) {
  return {
    identity: '我是谁',
    trait: '我的倾向',
    preference: '我的偏好',
    boundary: '我的边界',
    commitment: '我答应过的',
    focus: '我现在在做的',
  }[section] ?? '我';
}

export function normalizeSelfText(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, 240);
}

export function assertSelfText(text) {
  const clean = normalizeSelfText(text);
  if (!clean) throw new Error('自我画像不能为空。');
  if (ABSOLUTE_WORDS.test(clean)) {
    throw new Error('自我画像不能使用“本质/永远/就是这种人”这类绝对化或诊断词。');
  }
  return clean;
}

export function clampSelfConfidence(value) {
  return Math.min(SELF_CONFIDENCE_CAP, Math.max(0.1, Number(value) || 0.5));
}

export function selfEntryScore(entry, now = Date.now()) {
  if (!entry || entry.status !== 'active') return Number.NEGATIVE_INFINITY;
  const sectionWeight = {
    identity: 10,
    boundary: 8,
    commitment: 7,
    trait: 5,
    preference: 4,
    focus: 3,
  }[entry.section] ?? 2;
  const confidence = clampSelfConfidence(entry.confidence);
  const updated = Date.parse(entry.updatedAt ?? entry.createdAt ?? '');
  const ageDays = Number.isFinite(updated) ? Math.max(0, (now - updated) / 86_400_000) : 999;
  return sectionWeight * 10 + confidence * 8 + Math.max(0, 3 - ageDays / 30);
}

export function selfIdFor({ section, key, text, now = Date.now() }) {
  let hash = 2166136261;
  const input = `${section}|${key ?? ''}|${text}|${now}`;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `self_${(hash >>> 0).toString(36)}_${now.toString(36).slice(-4)}`;
}
