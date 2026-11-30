/**
 * Memo-layer helpers.
 *
 * A memo is not a memory and not knowledge: it is an actionable reminder that
 * can be recalled on every turn. Priority is computed only among memos, so a
 * memo never competes with ordinary memories for their top-k budget.
 */

export const MEMO_STATUSES = Object.freeze(['active', 'done', 'cancelled', 'expired']);
export const MEMO_KINDS = Object.freeze(['reminder', 'rule', 'boundary', 'task']);

const DAY_MS = 86_400_000;

export function memoKindLabel(kind) {
  return {
    reminder: '叮嘱',
    rule: '规则',
    boundary: '边界',
    task: '任务',
  }[kind] ?? '叮嘱';
}

export function memoStatusLabel(status) {
  return {
    active: '进行中',
    done: '已完成',
    cancelled: '已取消',
    expired: '已过期',
  }[status] ?? status;
}

/** Positive means still in the future; negative means overdue. */
export function daysUntil(dueAt, now = Date.now()) {
  if (!dueAt) return null;
  const due = Date.parse(dueAt);
  if (!Number.isFinite(due)) return null;
  return (due - now) / DAY_MS;
}

export function memoDueLabel(dueAt, now = Date.now()) {
  const days = daysUntil(dueAt, now);
  if (days === null) return '无截止';
  if (days < 0) {
    const overdue = Math.max(1, Math.ceil(-days));
    return `已过期 ${overdue} 天`;
  }
  if (days < 1) return '今天截止';
  if (days < 2) return '明天截止';
  if (days <= 7) return `${Math.ceil(days)} 天内截止`;
  return `${Math.ceil(days)} 天后截止`;
}

/**
 * Memo-only priority. The bands are deliberately coarse: importance is the
 * main signal, deadline proximity is a bounded adjustment, and an expired
 * memo loses most of its weight without being deleted.
 */
export function memoScore(memo, now = Date.now()) {
  if (!memo) return Number.NEGATIVE_INFINITY;
  if (memo.status === 'done' || memo.status === 'cancelled') return Number.NEGATIVE_INFINITY;
  const importance = Math.max(1, Math.min(5, Number(memo.importance) || 3));
  let score = importance * 10;
  if (memo.scope === 'person') score += 4;
  if (memo.memoKind === 'boundary') score += 3;
  else if (memo.memoKind === 'rule') score += 2;
  const days = daysUntil(memo.dueAt, now);
  if (days !== null) {
    if (days < 0) score -= 24;
    else if (days <= 1) score += 12;
    else if (days <= 3) score += 8;
    else if (days <= 7) score += 4;
    else if (days > 30) score -= 6;
    else score -= 2;
  }
  if (memo.status === 'expired') score -= 18;
  const updated = Date.parse(memo.updatedAt ?? memo.createdAt ?? '');
  if (Number.isFinite(updated)) {
    const ageDays = Math.max(0, (now - updated) / DAY_MS);
    score += Math.max(0, 2 - ageDays / 14);
  }
  return score;
}

export function normalizeMemoText(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, 300);
}

export function memoScopeOfKnowledge(record) {
  if (!record) return null;
  return record.scope === 'person' ? 'person' : 'global';
}

/** Stable but local-only id; no network or global identity involved. */
export function memoIdFor({ scope, personId, text, now = Date.now() }) {
  let hash = 2166136261;
  const input = `${scope}|${personId ?? ''}|${text}|${now}`;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `memo_${(hash >>> 0).toString(36)}_${now.toString(36).slice(-4)}`;
}
