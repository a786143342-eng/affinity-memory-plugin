import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cyberDeathState,
  cyberHalfLifeDays,
  cyberVitality,
  clusterMemories,
  contaminationGuard,
  idfWeight,
  stabilityDaysFor,
  tempImportanceValue,
  tokenize,
} from '../dynamics.js';

test('tokenize keeps Chinese bigrams and drops stopwords', () => {
  const tokens = tokenize('今天一起看海');
  assert.ok(tokens.includes('看海'));
  assert.equal(tokens.includes('一起'), false);
});

test('IDF gives a rare query word more weight than a common one', () => {
  const docs = [
    '今天一起吃饭',
    '今天一起看海',
    '今天一起散步',
    '今天一起吃饭',
    '今天一起吃饭',
  ];
  const rare = idfWeight('看海', docs);
  const common = idfWeight('今天', docs);
  assert.ok(rare.average > common.average);
  assert.ok(rare.factor > common.factor);
  assert.ok(rare.factor <= 2);
});

test('clusterMemories groups similar nearby events without merging rows', () => {
  const now = Date.parse('2026-11-06T10:00:00Z');
  const rows = [
    { id: 'a', personId: 'user', summary: '一起看海，风很大', createdAt: new Date(now).toISOString() },
    { id: 'b', personId: 'user', summary: '一起看海，捡了贝壳', createdAt: new Date(now + 3_600_000).toISOString() },
    { id: 'c', personId: 'user', summary: '讨论插件权限边界', createdAt: new Date(now + 2 * 86_400_000).toISOString() },
  ];
  const clusters = clusterMemories(rows, { windowHours: 72, minShared: 2 });
  assert.equal(clusters.length, 1);
  assert.deepEqual(clusters[0].memoryIds.sort(), ['a', 'b']);
  assert.equal(rows.length, 3);
});

test('spacing effect raises stability with successful recalls', () => {
  assert.equal(stabilityDaysFor(0), 1);
  assert.ok(stabilityDaysFor(3) > stabilityDaysFor(1));
  assert.ok(stabilityDaysFor(100) <= 8);
});

test('temporary importance clears after the idle window instead of trailing forever', () => {
  const now = Date.parse('2026-11-06T10:00:00Z');
  const recent = tempImportanceValue(5, new Date(now - 3_600_000).toISOString(), now, { clearAfterHours: 24 });
  const stale = tempImportanceValue(5, new Date(now - 25 * 3_600_000).toISOString(), now, { clearAfterHours: 24 });
  assert.ok(recent > 0);
  assert.equal(stale, 0);
});

test('contamination guard only caps relationship-level single-evidence cognitions', () => {
  const guarded = contaminationGuard({
    key: 'relationship.overview',
    evidenceCount: 1,
    confidence: 0.7,
    enabled: true,
  });
  assert.equal(guarded.guarded, true);
  assert.equal(guarded.confidence, 0.45);
  assert.equal(contaminationGuard({
    key: 'communication.boundary',
    evidenceCount: 1,
    confidence: 0.7,
    enabled: true,
  }).guarded, false);
  assert.equal(contaminationGuard({
    key: 'relationship.overview',
    evidenceCount: 1,
    confidence: 0.7,
    enabled: false,
  }).guarded, false);
});

test('cyber death uses a vitality curve instead of a fixed day cutoff', () => {
  const now = Date.parse('2026-11-06T10:00:00Z');
  const last = new Date(now - 200 * 86_400_000).toISOString();
  const weak = cyberDeathState({ lastActiveAt: last, now });
  assert.equal(weak.state, 'fading');
  assert.ok(weak.vitality > 0.12 && weak.vitality <= 0.35);

  const strong = cyberDeathState({
    lastActiveAt: last,
    now,
    eventCount: 56,
    affinity: 112,
  });
  assert.equal(strong.state, 'active');
  assert.ok(strong.halfLifeDays > weak.halfLifeDays);
  assert.ok(cyberHalfLifeDays({ eventCount: 56, affinity: 112 }) > cyberHalfLifeDays({}));

  const longGone = cyberDeathState({
    lastActiveAt: new Date(now - 600 * 86_400_000).toISOString(),
    now,
  });
  assert.equal(longGone.state, 'deceased');
  assert.equal(cyberVitality({ idleDays: 75, halfLifeDays: 75 }).vitality, 0.5);
  assert.equal(cyberDeathState({ lastActiveAt: last, now, state: 'archived' }).state, 'archived');
});
