import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AffinityEngine } from '../engine.js';
import { JsonFileStore } from '../store.js';

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-memo-test-'));
  const store = new JsonFileStore(directory);
  const engine = new AffinityEngine({
    store,
    options: { defaultPerson: 'user', personDecayPerDay: 0, dailyZeroQuota: -1 },
  });
  engine.setPersonCard('user', { displayName: '用户', relation: '本人' });
  engine.setPersonCard('twin:demo', { displayName: '同伴', relation: '妹妹', affinityTarget: false });
  return {
    engine,
    store,
    cleanup() {
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('memo scope is inherited from knowledge and never leaks across people', () => {
  const { engine, cleanup } = fixture();
  try {
    const userFact = engine.learnKnowledge({
      personId: 'user',
      text: '用户不喜欢被反复追问',
      scope: 'person',
      kind: 'preference',
      topic: '沟通',
    });
    const globalRule = engine.learnKnowledge({
      text: '任何人的私信都不偷看，要看先征得同意',
      scope: 'general',
      kind: 'rule',
      topic: '边界',
    });
    const fromPerson = engine.addMemo({
      personId: 'user',
      text: '不要反复追问用户',
      sourceKnowledgeId: userFact.knowledgeId,
    });
    assert.equal(fromPerson.scope, 'person');
    assert.equal(fromPerson.personId, 'user');

    const fromGlobal = engine.addMemo({
      personId: 'user',
      text: '任何人的私信都不偷看',
      sourceKnowledgeId: globalRule.knowledgeId,
    });
    assert.equal(fromGlobal.scope, 'global');
    assert.equal(fromGlobal.personId, null);

    engine.addMemo({
      personId: 'twin:demo',
      text: '不要替同伴做主',
      scope: 'person',
    });
    const recalled = engine.memoRecall({ personId: 'user' });
    assert.ok(recalled.some((memo) => memo.memoId === fromPerson.memoId));
    assert.ok(recalled.some((memo) => memo.memoId === fromGlobal.memoId));
    assert.equal(recalled.some((memo) => memo.text === '不要替同伴做主'), false);
  } finally {
    cleanup();
  }
});

test('memo recall stays inside 3-4, boosts deadlines, and keeps expired items only as fallback', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-11-07T00:00:00Z');
    const near = engine.addMemo({
      personId: 'user',
      text: '今天要交的东西先提醒',
      importance: 3,
      dueAt: '2026-11-07T08:00:00Z',
      now,
    });
    const farA = engine.addMemo({ personId: 'user', text: '远期提醒一', importance: 3, dueAt: '2027-01-01T00:00:00Z', now });
    const farB = engine.addMemo({ personId: 'user', text: '远期提醒二', importance: 3, dueAt: '2027-02-01T00:00:00Z', now });
    engine.addMemo({ personId: 'user', text: '普通提醒三', importance: 3, now });
    engine.addMemo({ personId: 'user', text: '普通提醒四', importance: 3, now });
    const recalled = engine.memoRecall({ personId: 'user', now });
    assert.equal(recalled.length, 4);
    assert.equal(recalled[0].memoId, near.memoId);
    assert.ok(recalled[0].dueLabel.includes('今天'));

    engine.updateMemo({ personId: 'user', memoId: near.memoId, status: 'done', now });
    const afterDone = engine.memoRecall({ personId: 'user', now });
    assert.equal(afterDone.some((memo) => memo.memoId === near.memoId), false);
    engine.updateMemo({ personId: 'user', memoId: farA.memoId, status: 'done', now });
    engine.updateMemo({ personId: 'user', memoId: farB.memoId, status: 'done', now });

    const expired = engine.addMemo({
      personId: 'user',
      text: '已经过期但还要留着的提醒',
      importance: 1,
      dueAt: '2026-11-01T00:00:00Z',
      now,
    });
    const expiredRecall = engine.memoRecall({ personId: 'user', now });
    assert.equal(expiredRecall.some((memo) => memo.memoId === expired.memoId), true);
    assert.ok(expiredRecall.find((memo) => memo.memoId === expired.memoId).status === 'expired'
      || expiredRecall.find((memo) => memo.memoId === expired.memoId).dueLabel.includes('过期'));
  } finally {
    cleanup();
  }
});

test('memo lifecycle writes delta-zero audit rows without touching affinity or pending zeros', () => {
  const { engine, store, cleanup } = fixture();
  try {
    const before = engine.status('user');
    const memo = engine.addMemo({
      personId: 'user',
      text: '回复只用中文',
      importance: 5,
      memoKind: 'rule',
    });
    engine.completeMemo({ personId: 'user', memoId: memo.memoId });
    const after = engine.status('user');
    assert.equal(after.totalAffinity, before.totalAffinity);
    assert.equal(after.pendingZeroCount, before.pendingZeroCount);
    const rows = store.tailLog(20).filter((row) => row.memory_type === 'memo_event');
    assert.ok(rows.some((row) => row.memo_id === memo.memoId && row.delta === 0));
    assert.ok(rows.some((row) => row.event_summary.includes('完成')));
  } finally {
    cleanup();
  }
});

test('profile aggregates card, person knowledge, cognition and injects compactly', () => {
  const { engine, cleanup } = fixture();
  try {
    const fact = engine.learnKnowledge({
      personId: 'user',
      text: '用户偏好中文和少术语',
      scope: 'person',
      kind: 'preference',
      topic: '沟通',
    });
    const memory = engine.observe({
      personId: 'user',
      summary: '用户明确要求回复只用中文',
      delta: 0,
      knowledge: [{ text: '用户要求回复只用中文', scope: 'person', kind: 'rule', topic: '沟通' }],
    });
    const cognition = engine.setCognition({
      personId: 'user',
      key: 'communication.plain-chinese',
      text: '我目前觉得，用户更希望先看到结论和中文解释。',
      kind: 'communication',
      confidence: 0.6,
      evidence: [{ type: 'knowledge', id: fact.knowledgeId }],
    });
    const profile = engine.profileView('user');
    assert.equal(profile.known, true);
    assert.ok(profile.facts.some((item) => item.knowledgeId === fact.knowledgeId));
    assert.ok(profile.cognitions.some((item) => item.cognitionId === cognition.id));
    assert.equal(profile.cognitions[0].notFact, true);

    engine.pendingMemos = engine.memoRecall({ personId: 'user' });
    const text = engine.contextText('user');
    assert.match(text, /对象画像/);
    assert.match(text, /我目前的理解/);
    assert.match(text, /我的理解：/);
    assert.equal(engine.status('user').totalAffinity, 0);
    assert.ok(memory.totalAffinity === 0);
  } finally {
    cleanup();
  }
});
