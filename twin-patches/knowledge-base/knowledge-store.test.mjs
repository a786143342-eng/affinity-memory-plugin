import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { KnowledgeStore } from './knowledge-store.mjs';

function tempFile(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twin-knowledge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'knowledge_base.jsonl');
}

test('rejects knowledge without evidence or a person owner', (t) => {
  const store = new KnowledgeStore({ file: tempFile(t) });
  assert.throws(() => store.learn({ text: '用户偏好先看结论', scope: 'general' }), /evidence/i);
  assert.throws(
    () => store.learn({ text: '用户偏好先看结论', scope: 'person', evidence: [{ type: 'memory', id: 'mem_1' }] }),
    /personId/i,
  );
});

test('writes and replays an active row', (t) => {
  const file = tempFile(t);
  const store = new KnowledgeStore({ file });
  const row = store.learn({
    text: '用户偏好先看结论，再看过程。',
    scope: 'person',
    personId: 'user',
    kind: 'preference',
    topic: '沟通',
    evidence: [{ type: 'memory', id: 'mem_1', summary: '用户要求先给结论' }],
  });
  assert.equal(row.status, 'active');
  assert.equal(row.personId, 'user');
  assert.ok(row.confidence > 0.5);
  assert.equal(row.evidenceCount, 1);

  const replayed = new KnowledgeStore({ file });
  const rows = replayed.list({ personId: 'user' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, row.text);
  assert.equal(rows[0].evidence[0].id, 'mem_1');
});

test('same key with new text supersedes the old row without deleting it', (t) => {
  const file = tempFile(t);
  const store = new KnowledgeStore({ file });
  const first = store.learn({
    text: '用户偏好先看结论。',
    scope: 'general',
    key: 'communication.conclusion-first',
    evidence: [{ type: 'memory', id: 'mem_1' }],
  });
  const second = store.learn({
    text: '用户偏好先看结论，再听理由。',
    scope: 'general',
    key: 'communication.conclusion-first',
    evidence: [{ type: 'memory', id: 'mem_2' }],
  });
  assert.notEqual(first.knowledgeId, second.knowledgeId);
  const active = store.list({ includeInactive: false });
  assert.equal(active.length, 1);
  assert.equal(active[0].text, second.text);
  const all = store.list({ includeInactive: true });
  assert.equal(all.length, 2);
  assert.ok(all.some((row) => row.status === 'superseded' && row.knowledgeId === first.knowledgeId));

  const replayed = new KnowledgeStore({ file });
  assert.equal(replayed.status().superseded, 1);
  assert.equal(replayed.list().length, 1);
});

test('same key and same text merges evidence and raises confidence', (t) => {
  const store = new KnowledgeStore({ file: tempFile(t) });
  const first = store.learn({
    text: '项目规则：先写测试再改代码。',
    scope: 'project',
    project: 'twin',
    key: 'process.test-first',
    evidence: [{ type: 'event', id: 'evt_1' }],
  });
  const second = store.learn({
    text: '项目规则：先写测试再改代码。',
    scope: 'project',
    project: 'twin',
    key: 'process.test-first',
    evidence: [{ type: 'event', id: 'evt_2' }],
  });
  assert.equal(first.knowledgeId, second.knowledgeId);
  assert.equal(second.evidenceCount, 2);
  assert.ok(second.confidence > first.confidence);
});

test('archive hides a row but keeps the audit row', (t) => {
  const file = tempFile(t);
  const store = new KnowledgeStore({ file });
  const row = store.learn({
    text: '通用事实：WorkBuddy 的 hy4free 模型免费。',
    scope: 'general',
    evidence: [{ type: 'knowledge', id: 'kn_1' }],
  });
  store.archive(row.knowledgeId);
  assert.equal(store.list().length, 0);
  assert.equal(store.list({ includeInactive: true })[0].status, 'archived');
  const replayed = new KnowledgeStore({ file });
  assert.equal(replayed.status().archived, 1);
  assert.equal(replayed.list().length, 0);
});

test('recall ranks matching text and filters scope', (t) => {
  const store = new KnowledgeStore({ file: tempFile(t) });
  store.learn({
    text: '用户偏好先看结论。',
    scope: 'person',
    personId: 'user',
    kind: 'preference',
    evidence: [{ type: 'memory', id: 'mem_1' }],
  });
  store.learn({
    text: '项目使用 Node 22 运行测试。',
    scope: 'project',
    project: 'twin',
    evidence: [{ type: 'event', id: 'evt_1' }],
  });
  const hits = store.recall('先看结论', { personId: 'user' });
  assert.equal(hits.length, 1);
  assert.match(hits[0].text, /结论/);
  assert.equal(store.status().byScope.person, 1);
  assert.equal(store.status().byScope.project, 1);
});

test('append-only file does not contain affinity fields', (t) => {
  const file = tempFile(t);
  const store = new KnowledgeStore({ file });
  store.learn({
    text: '用户偏好先看结论。',
    scope: 'general',
    evidence: [{ type: 'memory', id: 'mem_1' }],
  });
  const raw = readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /"delta"|affinity/i);
  assert.match(raw, /"op":"upsert"/);
});
