/**
 * Portable knowledge store for the twin upgrade.
 *
 * This file is deliberately standalone: it does not import the host engine,
 * does not read `state.json`, and never touches affinity, people cards or chat
 * logs. A knowledge row is a fact/preference/rule with at least one evidence
 * pointer; it is append-only and can be replayed after a crash.
 *
 * Integration rule: the owning engine remains responsible for deciding when a
 * fact is worth learning and for passing real evidence ids. This store only
 * validates, deduplicates by key, supersedes changed text, and recalls.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

export const KNOWLEDGE_SCOPES = ['person', 'project', 'general'];
export const KNOWLEDGE_KINDS = ['rule', 'preference', 'fact', 'decision', 'lesson', 'other'];
export const EVIDENCE_TYPES = ['memory', 'event', 'knowledge', 'side_memory', 'testimony', 'manual'];

const MAX_TEXT = 300;
const MAX_KEY = 120;
const MAX_TOPIC = 24;
const MAX_TAGS = 8;

function iso(now) {
  return new Date(now).toISOString();
}

function fingerprint(value) {
  return createHash('sha1').update(String(value)).digest('hex').slice(0, 12);
}

function normalizeText(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ');
}

function normalizeEvidence(evidence) {
  const list = Array.isArray(evidence) ? evidence : [];
  if (list.length === 0) {
    throw new Error('knowledge requires at least one evidence item');
  }
  const normalized = [];
  for (const item of list) {
    const type = String(item?.type ?? '').trim();
    const id = String(item?.id ?? '').trim();
    if (!EVIDENCE_TYPES.includes(type)) {
      throw new Error(`unsupported evidence type: ${type || '(empty)'}`);
    }
    if (!id) throw new Error('evidence id is required');
    normalized.push({
      type,
      id,
      ...(item?.summary ? { summary: String(item.summary).slice(0, 200) } : {}),
    });
  }
  return normalized;
}

function evidenceWeight(type) {
  return type === 'memory' || type === 'event' ? 1 : 0.3;
}

function confidenceOf(evidence) {
  const strong = evidence.filter((item) => evidenceWeight(item.type) >= 1).length;
  const weak = evidence.length - strong;
  if (strong === 0) return Number(Math.min(0.45, 0.2 + Math.max(0, weak - 1) * 0.05).toFixed(3));
  return Number(Math.min(0.95, 0.55 + (strong - 1) * 0.12 + weak * 0.02).toFixed(3));
}

function inferKind(text, scope) {
  if (/^(?:必须|不要|禁止|只能|一律)/u.test(text)) return 'rule';
  if (/(?:偏好|喜欢|习惯|更愿意|不喜欢)/u.test(text)) return 'preference';
  if (/(?:决定|定了|采用|改成)/u.test(text)) return 'decision';
  if (/(?:经验|踩坑|教训|发现)/u.test(text)) return 'lesson';
  if (scope === 'project') return 'fact';
  return 'other';
}

function inferTopic({ text, kind, scope, project }) {
  if (project) return String(project).slice(0, MAX_TOPIC);
  const label = {
    rule: '规则',
    preference: '偏好',
    fact: '事实',
    decision: '决定',
    lesson: '经验',
    other: '其它',
  }[kind] ?? '其它';
  return String(`${scope === 'general' ? '通用' : label}`).slice(0, MAX_TOPIC);
}

function tokenize(text) {
  return new Set(
    String(text ?? '')
      .toLowerCase()
      .split(/[\s，。！？、；：""''（）()【】[\]{}<>,.;:!?/\\|_-]+/u)
      .map((token) => token.trim())
      .filter((token) => token.length >= 2),
  );
}

function overlapScore(queryTokens, text) {
  if (queryTokens.size === 0) return 0;
  const tokens = tokenize(text);
  let hits = 0;
  for (const token of queryTokens) if (tokens.has(token)) hits += 1;
  return hits / queryTokens.size;
}

export class KnowledgeStore {
  constructor({ file, clock = () => Date.now() } = {}) {
    if (!file) throw new Error('KnowledgeStore requires a file path');
    this.file = path.resolve(file);
    this.clock = clock;
    this.records = new Map();
    mkdirSync(path.dirname(this.file), { recursive: true });
    this.#replay();
  }

  #append(row) {
    appendFileSync(this.file, `${JSON.stringify(row)}\n`, 'utf8');
  }

  #replay() {
    if (!existsSync(this.file)) return;
    const raw = readFileSync(this.file, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue; // a broken audit row must not hide the rest
      }
      const id = String(row.knowledge_id ?? row.knowledgeId ?? row.id ?? '').trim();
      if (!id) continue;
      if (row.op === 'archive') {
        const current = this.records.get(id);
        if (current) current.status = 'archived';
        continue;
      }
      if (row.op === 'supersede') {
        const current = this.records.get(id);
        if (current) {
          current.status = 'superseded';
          current.supersededBy = row.superseded_by ?? null;
        }
        continue;
      }
      if (row.op === 'upsert' && row.text) {
        this.records.set(id, {
          id,
          scope: KNOWLEDGE_SCOPES.includes(row.scope) ? row.scope : 'general',
          personId: row.person_id ?? null,
          project: row.project ?? null,
          key: String(row.key ?? '').slice(0, MAX_KEY),
          kind: KNOWLEDGE_KINDS.includes(row.kind) ? row.kind : 'other',
          topic: String(row.topic ?? '').slice(0, MAX_TOPIC),
          text: String(row.text).slice(0, MAX_TEXT),
          tags: Array.isArray(row.tags) ? row.tags.slice(0, MAX_TAGS) : [],
          evidence: Array.isArray(row.evidence) ? row.evidence : [],
          confidence: Number(row.confidence ?? 0.2),
          revision: Number(row.revision ?? 1),
          status: row.status === 'archived' ? 'archived' : 'active',
          supersedes: Array.isArray(row.supersedes) ? row.supersedes : [],
          supersededBy: row.superseded_by ?? null,
          firstSeenAt: row.first_seen_at ?? iso(this.clock()),
          lastSeenAt: row.last_seen_at ?? iso(this.clock()),
        });
      }
    }
  }

  #key({ scope, personId, project, key, text }) {
    const explicit = String(key ?? '').trim();
    if (explicit) return explicit.slice(0, MAX_KEY);
    return `auto:${fingerprint(`${scope}:${personId ?? ''}:${project ?? ''}:${normalizeText(text).toLowerCase()}`)}`;
  }

  #view(record) {
    return {
      knowledgeId: record.id,
      scope: record.scope,
      personId: record.personId,
      project: record.project,
      key: record.key,
      kind: record.kind,
      topic: record.topic,
      text: record.text,
      tags: [...record.tags],
      evidence: record.evidence.map((item) => ({ ...item })),
      evidenceCount: record.evidence.length,
      confidence: record.confidence,
      revision: record.revision,
      status: record.status,
      firstSeenAt: record.firstSeenAt,
      lastSeenAt: record.lastSeenAt,
    };
  }

  learn({
    text,
    scope = 'person',
    personId = null,
    project = null,
    kind = null,
    topic = null,
    key = null,
    tags = [],
    evidence,
  } = {}) {
    const clean = normalizeText(text).slice(0, MAX_TEXT);
    if (!clean) throw new Error('knowledge text is required');
    const normalizedScope = KNOWLEDGE_SCOPES.includes(scope) ? scope : 'person';
    if (normalizedScope === 'person' && !personId) {
      throw new Error('person-scoped knowledge requires personId');
    }
    const normalizedProject = normalizedScope === 'project'
      ? (String(project ?? '').trim().slice(0, 40) || 'general')
      : null;
    const normalizedEvidence = normalizeEvidence(evidence);
    const normalizedKind = KNOWLEDGE_KINDS.includes(kind) ? kind : inferKind(clean, normalizedScope);
    const normalizedTopic = String(topic ?? '').trim().slice(0, MAX_TOPIC)
      || inferTopic({ text: clean, kind: normalizedKind, scope: normalizedScope, project: normalizedProject });
    const normalizedKey = this.#key({
      scope: normalizedScope,
      personId: normalizedScope === 'person' ? personId : null,
      project: normalizedProject,
      key,
      text: clean,
    });
    const now = this.clock();
    const existing = [...this.records.values()].find((record) => record.key === normalizedKey
      && record.status !== 'superseded'
      && record.status !== 'archived');
    const mergedEvidence = [...(existing?.evidence ?? [])];
    for (const item of normalizedEvidence) {
      if (!mergedEvidence.some((old) => old.type === item.type && old.id === item.id)) {
        mergedEvidence.push(item);
      }
    }
    const changed = Boolean(existing) && normalizeText(existing.text) !== clean;
    const id = changed || !existing
      ? `kb_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      : existing.id;
    const record = {
      id,
      scope: normalizedScope,
      personId: normalizedScope === 'person' ? personId : null,
      project: normalizedProject,
      key: normalizedKey,
      kind: normalizedKind,
      topic: normalizedTopic,
      text: changed || !existing ? clean : existing.text,
      tags: [...new Set([...(existing?.tags ?? []), ...(Array.isArray(tags) ? tags : [])]
        .map((tag) => String(tag).trim())
        .filter(Boolean))].slice(0, MAX_TAGS),
      evidence: mergedEvidence,
      confidence: confidenceOf(mergedEvidence),
      revision: Number(existing?.revision ?? 0) + 1,
      status: 'active',
      supersedes: [...new Set([...(existing?.supersedes ?? []), ...(changed ? [existing.id] : [])])],
      supersededBy: null,
      firstSeenAt: existing?.firstSeenAt ?? iso(now),
      lastSeenAt: iso(now),
    };
    if (existing && changed) {
      existing.status = 'superseded';
      existing.supersededBy = record.id;
      this.#append({
        op: 'supersede',
        knowledge_id: existing.id,
        superseded_by: record.id,
        logged_at: iso(now),
      });
    }
    this.records.set(record.id, record);
    this.#append({
      op: 'upsert',
      knowledge_id: record.id,
      person_id: record.personId,
      scope: record.scope,
      project: record.project,
      key: record.key,
      kind: record.kind,
      topic: record.topic,
      text: record.text,
      tags: record.tags,
      evidence: record.evidence,
      confidence: record.confidence,
      revision: record.revision,
      status: record.status,
      supersedes: record.supersedes,
      superseded_by: record.supersededBy,
      first_seen_at: record.firstSeenAt,
      last_seen_at: record.lastSeenAt,
      logged_at: iso(now),
    });
    return this.#view(record);
  }

  list({
    scope = null,
    personId = null,
    project = null,
    kind = null,
    topic = null,
    query = '',
    includeInactive = false,
    limit = 50,
  } = {}) {
    const queryTokens = tokenize(query);
    const rows = [...this.records.values()].filter((record) => {
      if (!includeInactive && record.status !== 'active') return false;
      if (scope && record.scope !== scope) return false;
      if (personId && record.personId !== personId) return false;
      if (project && record.project !== project) return false;
      if (kind && record.kind !== kind) return false;
      if (topic && record.topic !== topic) return false;
      return true;
    });
    return rows
      .map((record) => {
        const score = overlapScore(queryTokens, `${record.text} ${record.topic} ${record.tags.join(' ')}`);
        return { record, score };
      })
      .sort((a, b) => {
        if (queryTokens.size > 0 && b.score !== a.score) return b.score - a.score;
        if (b.record.confidence !== a.record.confidence) return b.record.confidence - a.record.confidence;
        return String(b.record.lastSeenAt).localeCompare(String(a.record.lastSeenAt));
      })
      .slice(0, Math.max(1, Math.min(200, Number(limit) || 50)))
      .map(({ record, score }) => ({ ...this.#view(record), relevance: Number(score.toFixed(3)) }));
  }

  recall(query, { limit = 3, ...filters } = {}) {
    return this.list({ ...filters, query, limit });
  }

  archive(knowledgeId) {
    const record = this.records.get(String(knowledgeId ?? '').trim());
    if (!record) return null;
    if (record.status !== 'archived') {
      record.status = 'archived';
      this.#append({
        op: 'archive',
        knowledge_id: record.id,
        logged_at: iso(this.clock()),
      });
    }
    return this.#view(record);
  }

  status() {
    const rows = [...this.records.values()];
    const active = rows.filter((record) => record.status === 'active');
    const byScope = {};
    for (const scope of KNOWLEDGE_SCOPES) byScope[scope] = active.filter((record) => record.scope === scope).length;
    const byKind = {};
    for (const kind of KNOWLEDGE_KINDS) byKind[kind] = active.filter((record) => record.kind === kind).length;
    return {
      total: rows.length,
      active: active.length,
      archived: rows.filter((record) => record.status === 'archived').length,
      superseded: rows.filter((record) => record.status === 'superseded').length,
      byScope,
      byKind,
      file: this.file,
    };
  }
}
