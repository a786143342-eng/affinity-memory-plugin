import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AffinityEngine,
  attitudeOf,
  basePriorityOf,
  buildMemoryLayers,
  detectRecallIntent,
  isLocalZero,
  looksLikeAffinityCandidate,
  normalizeEmotionTags,
  priorityCapOf,
  prioritySideOf,
  punctuationProfile,
  relevanceOf,
  resolveTagConflicts,
} from '../engine.js';
import { JsonFileStore } from '../store.js';

function fixture(options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-memory-test-'));
  const store = new JsonFileStore(directory);
  const engine = new AffinityEngine({ store, options: { defaultPerson: 'user', personDecayPerDay: 0, ...options } });
  return {
    directory,
    store,
    engine,
    cleanup() {
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('recent audit log is filtered by person', () => {
  const { engine, store, cleanup } = fixture();
  try {
    store.appendLog({ log_id: 'log-user-1', person_id: 'user', delta: 1 });
    store.appendLog({ log_id: 'log-sister-1', person_id: 'twin:demo', delta: 0 });
    store.appendLog({ log_id: 'log-user-2', person_id: 'user', delta: 0 });
    assert.deepEqual(engine.tailLog('twin:demo').map((row) => row.log_id), ['log-sister-1']);
    assert.deepEqual(engine.tailLog('user', 1).map((row) => row.log_id), ['log-user-2']);
  } finally {
    cleanup();
  }
});

test('local zero classifier is conservative', () => {
  const zero = [
    '嗯', '好的', '哈哈哈哈', '。。。', 'ok', '在吗', '谢谢！', '收到', '666',
    '不用搬', '不用了', '不用麻烦了', '先这样', '先这样吧', '暂时不用',
    '先不用了', '没问题', '可以的',
    '早上好', '中午好', '下午好', '晚上好', '早安', '晚安',
    '你好！今天天气不错哟', '对呀，你吃饭了吗',
    '那你今天吃晚饭了吗', '午饭吃了吗',
    '把按钮改成红色', 'https://example.com/share/abc',
    '好，可以加，这种确实算我回答你，算任务事项，所以应该算0变动才对',
    '把插件的日志路径改一下',
  ];
  const notZero = [
    '我今天升职了', '你还记得上次那件事吗', '好，那我们开始吧', '嗯……其实我想说',
    '不用你管', '别管我', '算了', '随便', '不行', '不要', '可以加',
    '你对我好感度下降了，我很难过',
    '你写的代码真烂',
    '你规则真多，烦死了',
  ];
  for (const text of zero) assert.equal(isLocalZero(text).zero, true, text);
  for (const text of notZero) assert.equal(isLocalZero(text).zero, false, text);
  assert.equal(isLocalZero('早上好').reason, 'greeting');
  assert.equal(isLocalZero('早上好').reason, 'greeting');
  assert.equal(isLocalZero('你好！今天天气不错哟').reason, 'greeting');
  assert.equal(isLocalZero('嗯').reason, 'acknowledgement');
  assert.equal(isLocalZero('把按钮改成红色').reason, 'work-task');
});

test('attitude tiers and base priority follow the design table', () => {
  assert.equal(attitudeOf(0).label, '认识');
  assert.equal(attitudeOf(20).label, '熟人');
  assert.equal(attitudeOf(50).label, '朋友');
  assert.equal(attitudeOf(100).label, '亲近');
  assert.equal(attitudeOf(-45).label, '疏远');
  assert.equal(attitudeOf(180, 350).label, '心动');
  assert.equal(attitudeOf(198, 350).label, '恋人');
  assert.equal(attitudeOf(335, 350).label, '夫妻');
  assert.equal(attitudeOf(-135, 350).label, '冷淡');
  assert.equal(attitudeOf(-200, 350).label, '戒备');
  assert.ok(Math.abs(basePriorityOf(5) - 6.3) < 1e-9);
  assert.equal(basePriorityOf(-5), 6);
  assert.ok(basePriorityOf(3) > basePriorityOf(-3));
  assert.ok(basePriorityOf(5, 0.9) < basePriorityOf(5));
});

test('affinity total respects the configured ceiling', () => {
  const { engine, cleanup } = fixture({ affinityMax: 10, affinityMin: -10 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '正面一', delta: 5, now });
    const second = engine.observe({ summary: '正面二', delta: 5, now: now + 1000 });
    assert.equal(second.totalAffinity, 10);
    const third = engine.observe({ summary: '正面三', delta: 5, now: now + 2000 });
    assert.equal(third.totalAffinity, 10);
  } finally {
    cleanup();
  }
});

test('observe updates total and records a memory', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const result = engine.observe({ summary: '她记得我的生日', delta: 5, now });
    assert.equal(result.totalAffinity, 5);
    assert.equal(result.effectiveDelta, 5);
    assert.equal(result.memoryPriority, 6.3);
    const status = engine.status('user');
    assert.equal(status.totalAffinity, 5);
    assert.equal(status.memories, 1);
    assert.equal(status.counts.positive, 1);
  } finally {
    cleanup();
  }
});

test('continuous events saturate instead of double-counting', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const first = engine.observe({ summary: '他又迟到了', delta: -3, now });
    const second = engine.observe({ summary: '他又迟到了', delta: -3, now: now + 60_000 });
    assert.equal(first.isContinuous, false);
    assert.equal(second.isContinuous, true);
    assert.equal(second.effectiveDelta, -2.7);
    assert.ok(second.memoryPriority < first.memoryPriority);
    assert.equal(engine.status('user').memories, 1, 'the repeat reinforces one memory, not two');
    const recalled = engine.recall({ personId: 'user', query: '迟到', now: now + 120_000 });
    assert.equal(recalled.memories.length, 1);
  } finally {
    cleanup();
  }
});

test('greeting quota counts social events and blocks for a rolling 8 hours', () => {
  const { engine, cleanup } = fixture({
    dailyGreetingQuota: 2,
    dailyZeroQuota: -1,
    zeroCooldownMinutes: 0,
    greetingCooldownHours: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const first = engine.noteUserMessage({ personId: 'user', text: '早上好', sessionId: 's1', messageId: 'g1', now });
    const second = engine.noteUserMessage({ personId: 'user', text: '中午好', sessionId: 's1', messageId: 'g2', now: now + 1000 });
    const third = engine.noteUserMessage({ personId: 'user', text: '晚上好', sessionId: 's1', messageId: 'g3', now: now + 2000 });
    assert.equal(first.delta, 0.5);
    assert.equal(second.delta, 0.5);
    assert.equal(third.skipped, 'greeting-quota');
    assert.equal(engine.status('user', now).zeroStreak, 0);
    assert.equal(engine.status('user', now).totalAffinity, 1);
    assert.equal(engine.status('user', now).todayGreetingCount, 2);

    const stillBlocked = engine.noteUserMessage({ personId: 'user', text: '早上好', sessionId: 's1', messageId: 'g4', now: now + 7 * 3_600_000 });
    assert.equal(stillBlocked.skipped, 'greeting-quota');
    const afterReset = engine.noteUserMessage({ personId: 'user', text: '早上好', sessionId: 's1', messageId: 'g5', now: now + 9 * 3_600_000 });
    assert.equal(afterReset.delta, 0.5);
    assert.equal(engine.status('user', now + 9 * 3_600_000).todayGreetingCount, 1);
    assert.equal(engine.status('user', now + 9 * 3_600_000).totalAffinity, 1.5);
  } finally {
    cleanup();
  }
});

test('daily zero quota caps pure acknowledgements separately from greetings', () => {
  const { engine, store, cleanup } = fixture({
    dailyZeroQuota: 2,
    dailyGreetingQuota: -1,
    zeroCooldownMinutes: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const first = engine.noteUserMessage({ personId: 'user', text: '嗯', sessionId: 's1', messageId: 'z1', now });
    const second = engine.noteUserMessage({ personId: 'user', text: '好的', sessionId: 's1', messageId: 'z2', now: now + 1000 });
    const third = engine.noteUserMessage({ personId: 'user', text: '收到', sessionId: 's1', messageId: 'z3', now: now + 2000 });
    assert.equal(first.zero, true);
    assert.equal(second.zero, true);
    assert.equal(third.skipped, 'daily-quota');
    assert.equal(engine.status('user', now).todaySkippedCount, 1);
    assert.equal(store.tailLog(1)[0].delta_reason, 'daily-quota-skip');
    assert.equal(engine.status('user', now).todayZeroCount, 2);
    assert.equal(engine.status('user', now).todayGreetingCount, 0);
  } finally {
    cleanup();
  }
});

test('zero events wait for the day settlement and add no affinity before it', () => {
  const { engine, cleanup } = fixture({
    dailyZeroQuota: -1,
    dailyGreetingQuota: -1,
    zeroCooldownMinutes: 0,
    dailyBackgroundGainCap: 1,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 20; index += 1) {
      engine.noteUserMessage({
        personId: 'user',
        text: `今天天气不错${index}`,
        sessionId: 's1',
        messageId: `cap-${index}`,
        now: now + index * 1000,
      });
    }
    assert.equal(engine.status('user', now).pendingZeroCount, 20);
    assert.equal(engine.state.memories.length, 0);
    assert.equal(engine.state.persons.user.total, 0);
    assert.equal(engine.state.persons.user.affinityBackground, 0);

    // A later interaction crosses the logical-day boundary and settles the
    // pending zeros into one day memory.
    engine.observe({ personId: 'user', summary: '新的一天', delta: 1, consumeReview: false, now: now + 9 * 3_600_000 });
    const days = engine.state.memories.filter((memory) => memory.memoryType === 'period_day');
    assert.equal(days.length, 1);
    assert.equal(days[0].delta, 0);
    assert.equal(days[0].interactionCount, 20);
    assert.equal(days[0].members.length, 20);
    assert.equal(days[0].qualityScore, 1);
    assert.equal(days[0].maxUnlockLayer, 'L2');
    assert.equal(engine.status('user', now + 9 * 3_600_000).pendingZeroCount, 0);
  } finally {
    cleanup();
  }
});

test('pending zero summaries have no cap and survive a direct event', () => {
  const { engine, cleanup } = fixture({
    dailyZeroQuota: -1,
    dailyGreetingQuota: -1,
    zeroCooldownMinutes: 0,
    personDecayPerDay: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 305; index += 1) {
      engine.noteUserMessage({
        personId: 'user',
        text: `今天天气不错${index}`,
        sessionId: 's1',
        messageId: `many-${index}`,
        now: now + index * 1000,
      });
    }
    assert.equal(engine.status('user', now + 305_000).pendingZeroCount, 305);
    assert.equal(engine.state.memories.filter((memory) => memory.memoryType === 'period_day').length, 0);

    engine.observe({ personId: 'user', summary: '插一句正常的事', delta: 1, consumeReview: false, now: now + 306_000 });
    assert.equal(engine.status('user', now + 306_000).pendingZeroCount, 305);
    assert.equal(engine.state.memories.filter((memory) => memory.memoryType === 'period_day').length, 0);

    engine.status('user', now + 9 * 3_600_000);
    const day = engine.state.memories.find((memory) => memory.memoryType === 'period_day');
    assert.ok(day);
    assert.equal(day.interactionCount, 305);
    assert.equal(day.members.length, 305);
    assert.equal(engine.status('user', now + 9 * 3_600_000).pendingZeroCount, 0);
  } finally {
    cleanup();
  }
});

test('re-settling a day merges category counts instead of dropping them', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0, dailyZeroQuota: -1, zeroCooldownMinutes: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 3; index += 1) {
      engine.noteUserMessage({ personId: 'user', text: '嗯', sessionId: 's1', messageId: `merge-${index}`, now: now + index * 1000 });
    }
    assert.equal(engine.status('user', now + 2000).pendingZeroCount, 3);
    const dayKey = String(engine.state.time.logicalDayStart ?? new Date(now).toISOString()).slice(0, 10);
    engine.state.memories.push({
      id: 'existing-day',
      memoryType: 'period_day',
      periodKey: dayKey,
      personId: 'user',
      sourceType: 'background',
      createdAt: `${dayKey}T09:00:00.000Z`,
      categoryCounts: { chat: 2 },
      interactionCount: 2,
    });
    engine.status('user', now + 9 * 3_600_000);
    const day = engine.state.memories.find((memory) => memory.memoryType === 'period_day' && memory.periodKey === dayKey);
    assert.ok(day);
    assert.equal(day.interactionCount, 5);
    assert.equal(day.categoryCounts.chat, 2);
    assert.equal(day.categoryCounts.ack, 3);
    assert.equal(day.members.length, 3);
  } finally {
    cleanup();
  }
});

test('greetings use the long cooldown window', () => {
  const { engine, cleanup } = fixture({
    dailyGreetingQuota: -1,
    dailyZeroQuota: -1,
    zeroCooldownMinutes: 0,
    greetingCooldownHours: 6,
  });
  try {
    const now = Date.parse('2026-10-26T00:00:00Z');
    assert.equal(engine.noteUserMessage({ personId: 'user', text: '早上好', sessionId: 's1', messageId: 'gc1', now }).delta, 0.5);
    assert.equal(
      engine.noteUserMessage({ personId: 'user', text: '中午好', sessionId: 's1', messageId: 'gc2', now: now + 2 * 3_600_000 }).skipped,
      'cooldown',
    );
    assert.equal(
      engine.noteUserMessage({ personId: 'user', text: '晚上好', sessionId: 's1', messageId: 'gc3', now: now + 7 * 3_600_000 }).delta,
      0.5,
    );
    assert.equal(engine.status('user', now + 7 * 3_600_000).zeroStreak, 0);
    assert.equal(engine.status('user', now + 7 * 3_600_000).totalAffinity, 1);
    assert.equal(engine.status('user', now + 7 * 3_600_000).todayGreetingCount, 2);
  } finally {
    cleanup();
  }
});

test('cooldown treats alternating acknowledgements as continuous but not task replies', () => {
  const { engine, cleanup } = fixture({
    dailyZeroQuota: -1,
    dailyGreetingQuota: -1,
    zeroCooldownMinutes: 5,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    assert.equal(engine.noteUserMessage({ personId: 'user', text: '嗯', sessionId: 's1', messageId: 'c1', now }).zero, true);
    assert.equal(
      engine.noteUserMessage({ personId: 'user', text: '好的', sessionId: 's1', messageId: 'c2', now: now + 60_000 }).skipped,
      'cooldown',
    );
    assert.equal(engine.noteUserMessage({ personId: 'user', text: '不用搬', sessionId: 's1', messageId: 'c3', now: now + 120_000 }).zero, true);
    assert.equal(engine.noteUserMessage({ personId: 'user', text: '先这样', sessionId: 's1', messageId: 'c4', now: now + 180_000 }).zero, true);
    assert.equal(engine.status('user', now + 180_000).zeroStreak, 3);
    assert.equal(engine.noteUserMessage({ personId: 'user', text: '嗯', sessionId: 's1', messageId: 'c5', now: now + 360_000 }).zero, true);
    assert.equal(engine.status('user', now + 360_000).zeroStreak, 4);
  } finally {
    cleanup();
  }
});

test('same-day zero events stay in two layers; day settlement produces one locked memory', () => {
  const { engine, store, cleanup } = fixture({
    dailyGreetingQuota: -1,
    dailyZeroQuota: -1,
    zeroCooldownMinutes: 0,
    criticalHitTagCount: 2,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const texts = ['今天天气不错', '今天天气真好', '今天天气有点热', '今天天气很舒服', '今天天气还行'];
    for (let index = 0; index < texts.length; index += 1) {
      const result = engine.noteUserMessage({
        personId: 'user',
        text: texts[index],
        sessionId: 's1',
        seq: index + 1,
        now: now + index * 1000,
      });
      assert.equal(result.zero, true);
      assert.equal(result.compressed, null);
    }
    assert.equal(engine.state.memories.length, 0);
    assert.equal(engine.status('user', now).pendingZeroCount, 5);
    assert.equal(engine.status('user', now).totalAffinity, 0);
    assert.equal(engine.status('user', now).affinityBackground, 0);

    const ordinary = engine.recall({ personId: 'user', query: '零事件', now: now + 10_000 });
    assert.ok(ordinary.memories.length > 0);
    assert.ok(ordinary.memories.every((memory) => memory.memory_type === 'zero_pending'));
    assert.ok(ordinary.memories.every((memory) => memory.zero_locked === false));
    assert.ok(ordinary.memories.every((memory) => memory.layer === 'L2'));

    // A critical hit is allowed to open the raw L0 text while the day is still
    // unsettled. This is the intentional same-day exception.
    const critical = engine.recall({ personId: 'user', query: '天气 不错 热', now: now + 20_000 });
    const deep = critical.memories.find((memory) => memory.memory_type === 'zero_pending' && memory.layer === 'L0');
    assert.ok(deep, 'expected a critical pending zero to expose L0');
    assert.equal(deep.zero_locked, false);
    assert.ok(deep.text.includes('今天天气不错'));

    engine.observe({ personId: 'user', summary: '新的一天', delta: 1, consumeReview: false, now: now + 9 * 3_600_000 });
    const day = engine.state.memories.find((memory) => memory.memoryType === 'period_day');
    assert.ok(day);
    assert.equal(day.interactionCount, 5);
    assert.equal(day.members.length, 5);
    assert.equal(day.delta, 0);
    assert.equal(day.qualityScore, 0.35);
    assert.equal(day.maxUnlockLayer, 'L2');
    assert.ok(day.layers.L0.includes('今天天气不错'));
    assert.equal(engine.status('user', now + 9 * 3_600_000).pendingZeroCount, 0);
    assert.ok(store.tailLog(20).length >= 9);

    const recalled = engine.recall({ personId: 'user', query: '今天天气不错', now: now + 9 * 3_600_000 + 1000 });
    const dayRow = recalled.memories.find((memory) => memory.memory_type === 'period_day');
    assert.ok(dayRow);
    assert.equal(dayRow.zero_locked, true);
    assert.equal(['L0', 'L1'].includes(dayRow.layer), false);
    const second = engine.recall({ personId: 'user', query: '今天天气不错', now: now + 9 * 3_600_000 + 2000 });
    const secondRow = second.memories.find((memory) => memory.memory_type === 'period_day');
    assert.equal(secondRow.layer, 'L2');
  } finally {
    cleanup();
  }
});

test('ack-only zero events do not farm affinity through the day settlement', () => {
  const { engine, cleanup } = fixture({
    dailyGreetingQuota: -1,
    dailyZeroQuota: -1,
    zeroCooldownMinutes: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 5; index += 1) {
      const result = engine.noteUserMessage({
        personId: 'user',
        text: '嗯',
        sessionId: 's1',
        seq: index + 1,
        now: now + index * 1000,
      });
      assert.equal(result.zero, true);
      assert.equal(result.compressed, null);
    }
    assert.equal(engine.status('user', now + 10_000).pendingZeroCount, 5);
    assert.equal(engine.status('user', now + 10_000).totalAffinity, 0);
    engine.observe({ personId: 'user', summary: '新的一天', delta: 1, consumeReview: false, now: now + 9 * 3_600_000 });
    const day = engine.state.memories.find((memory) => memory.memoryType === 'period_day');
    assert.ok(day);
    assert.equal(day.delta, 0);
    assert.equal(day.qualityScore, 0);
    assert.equal(engine.status('user', now + 9 * 3_600_000).totalAffinity, 1);
  } finally {
    cleanup();
  }
});

test('zero-event compression does not change total before weekly settlement', () => {
  const { engine, cleanup } = fixture({
    dailyGreetingQuota: -1,
    dailyZeroQuota: -1,
    zeroCooldownMinutes: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 20; index += 1) {
      engine.noteUserMessage({
        personId: 'user',
        text: `今天天气不错${index}`,
        sessionId: 's1',
        seq: index + 1,
        now: now + index * 1000,
      });
    }
    assert.equal(engine.state.persons.user.total, 0);
    assert.equal(engine.state.persons.user.affinityBackground, 0);
  } finally {
    cleanup();
  }
});

test('system discussion scores at a reduced weight and displays in Chinese', () => {
  const { engine, cleanup } = fixture({
    dailyGreetingQuota: -1,
    dailyZeroQuota: -1,
    zeroCooldownMinutes: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 10; index += 1) {
      engine.noteUserMessage({
        personId: 'user',
        text: `插件参数这块再看看${index}`,
        sessionId: 's1',
        seq: index + 1,
        messageId: `meta-${index}`,
        now: now + index * 1000,
      });
    }
    assert.equal(engine.status('user', now).pendingZeroCount, 10);
    engine.observe({ personId: 'user', summary: '新的一天', delta: 1, consumeReview: false, now: now + 9 * 3_600_000 });
    const day = engine.state.memories.find((memory) => memory.memoryType === 'period_day');
    assert.ok(day);
    assert.equal(day.delta, 0);
    assert.equal(day.qualityScore, 0.3);
    assert.match(day.statsSummary, /系统讨论 10/);
    assert.match(day.summary, /^10月26日：/);
    assert.ok(day.summary.length <= 150);
    assert.doesNotMatch(day.summary, /meta/);
    assert.equal(engine.state.persons.user.total, 1);
  } finally {
    cleanup();
  }
});

test('mixed categories score by weight and effective count at day settlement', () => {
  const { engine, cleanup } = fixture({
    dailyGreetingQuota: -1,
    dailyZeroQuota: -1,
    zeroCooldownMinutes: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const messages = [
      ...Array.from({ length: 5 }, (_, index) => `插件参数这块再看看${index}`),
      ...Array.from({ length: 3 }, (_, index) => `今天天气不错${index}`),
      '嗯',
      '哦',
    ];
    for (let index = 0; index < messages.length; index += 1) {
      engine.noteUserMessage({
        personId: 'user',
        text: messages[index],
        sessionId: 's1',
        seq: index + 1,
        messageId: `mixed-${index}`,
        now: now + index * 1000,
      });
    }
    assert.equal(engine.status('user', now).pendingZeroCount, 10);
    engine.observe({ personId: 'user', summary: '新的一天', delta: 1, consumeReview: false, now: now + 9 * 3_600_000 });
    const day = engine.state.memories.find((memory) => memory.memoryType === 'period_day');
    assert.ok(day);
    // 5*0.3 + 3*1 = 4.5; effective 8/10 => 4.5/10 - 0.2*0.3 = 0.39
    assert.equal(day.delta, 0);
    assert.equal(day.qualityScore, 0.39);
    assert.match(day.statsSummary, /系统讨论 5 \/ 闲聊 3 \/ 应答 2/);
    assert.ok(day.summary.length <= 150);
    assert.equal(engine.state.persons.user.total, 1);
  } finally {
    cleanup();
  }
});

test('a partial chat day scores the floor and marks the calendar active', () => {
  const { engine, cleanup } = fixture({ dailyZeroQuota: -1, zeroCooldownMinutes: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.noteUserMessage({
      personId: 'user',
      text: '今天天气不错',
      sessionId: 's1',
      seq: 1,
      now,
    });
    engine.status('user', now + 9 * 3_600_000);
    const rows = engine.listMemories('user', 20).filter((row) => row.memory_type === 'period_day');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].delta, 0);
    assert.ok(rows[0].quality_score > 0);
    assert.equal(rows[0].period_residual, true);
    assert.equal(engine.state.calendar.user['2026-10-26'], 'active');
  } finally {
    cleanup();
  }
});

test('calendar fills empty days between two active days', () => {
  const { engine, cleanup } = fixture({ dailyZeroQuota: -1, zeroCooldownMinutes: 0 });
  try {
    const dayOne = Date.parse('2026-10-26T10:00:00Z');
    engine.noteUserMessage({ personId: 'user', text: '今天天气不错', sessionId: 's1', seq: 1, now: dayOne });
    engine.status('user', dayOne + 9 * 3_600_000);
    const dayFour = Date.parse('2026-10-29T10:00:00Z');
    engine.noteUserMessage({ personId: 'user', text: '今天天气还行', sessionId: 's1', seq: 2, now: dayFour });
    engine.status('user', dayFour + 9 * 3_600_000);
    assert.equal(engine.state.calendar.user['2026-10-26'], 'active');
    assert.equal(engine.state.calendar.user['2026-10-27'], 'empty');
    assert.equal(engine.state.calendar.user['2026-10-28'], 'empty');
    assert.equal(engine.state.calendar.user['2026-10-29'], 'active');
  } finally {
    cleanup();
  }
});

test('a positive event also marks the calendar active', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '她记得我的生日', delta: 1, now });
    const status = engine.status('user', now + 9 * 3_600_000);
    assert.equal(engine.state.calendar.user['2026-10-26'], 'active');
    assert.equal(status.calendar.currentMonth.activeDays, 1);
    assert.equal(status.calendar.currentMonth.inProgress, true);
    // Calendar activity is only a day marker: a positive event must not
    // become a zero-event background memory or a period summary.
    assert.equal(status.counts.background, 0);
    assert.equal(status.memories, 1);
    assert.equal(engine.state.memories.some((memory) => memory.memoryType === 'period_day'), false);
  } finally {
    cleanup();
  }
});

test('calendar backfills active days from event memories on load', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-calendar-backfill-'));
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const first = new AffinityEngine({ store: new JsonFileStore(directory), options: { defaultPerson: 'user' } });
    first.observe({ summary: '她记得我的生日', delta: 1, now });
    first.state.calendar = {};
    first.save();
    const second = new AffinityEngine({ store: new JsonFileStore(directory), options: { defaultPerson: 'user' } });
    assert.equal(second.state.calendar.user['2026-10-26'], 'active');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('startup catch-up settles a pending logical day after a long idle', () => {
  const { engine, store, cleanup } = fixture({ dailyZeroQuota: -1, zeroCooldownMinutes: 0 });
  try {
    const now = Date.now() - 10 * 3_600_000;
    engine.noteUserMessage({ personId: 'user', text: '今天天气不错', sessionId: 's1', seq: 1, now });
    engine.save();
    const next = new AffinityEngine({ store, options: { defaultPerson: 'user', personDecayPerDay: 0 } });
    const rows = next.listMemories('user', 20).filter((row) => row.memory_type === 'period_day');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].delta, 0);
    assert.ok(rows[0].quality_score > 0);
  } finally {
    cleanup();
  }
});

test('duplicate message events are ignored', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const first = engine.noteUserMessage({ personId: 'user', text: '嗯', sessionId: 's1', seq: 1, now });
    const second = engine.noteUserMessage({ personId: 'user', text: '嗯', sessionId: 's1', seq: 1, now });
    assert.equal(first.zero, true);
    assert.equal(second.skipped, 'seen');
  } finally {
    cleanup();
  }
});

test('an unknown message gets a review first, then falls back after reviewAttempts', () => {
  const { engine, store, cleanup } = fixture({ reviewAttempts: 2 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const result = engine.noteUserMessage({
      personId: 'user',
      text: '今天出门遇到一只猫',
      sessionId: 's1',
      messageId: 'm1',
      now,
    });
    assert.equal(result.skipped, 'candidate');
    assert.equal(result.pending, true);
    assert.equal(engine.reviews.length, 1);
    assert.equal(engine.flushPending({ sessionId: 's1', now: now + 1000 }), 0);
    assert.ok(engine.reviews.length);
    assert.equal(engine.status('user').zeroStreak, 0);
    assert.equal(engine.flushPending({ sessionId: 's1', now: now + 2000 }), 1);
    assert.equal(engine.reviews.length, 0);
    assert.equal(engine.status('user').zeroStreak, 1);
    assert.equal(store.tailLog(5).at(-1).judge_source, 'fallback_zero');
  } finally {
    cleanup();
  }
});

test('review queue is scoped to the session that produced it', () => {
  const { engine, cleanup } = fixture({ reviewAttempts: 3 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.noteUserMessage({
      personId: 'user',
      text: '今天出门遇到一只猫',
      sessionId: 'session-a',
      messageId: 'scope-1',
      now,
    });
    assert.equal(engine.reviews.length, 1);
    assert.equal(engine.reviews[0].sessionId, 'session-a');

    assert.equal(engine.contextText('user', 'session-b').includes('今天出门遇到一只猫'), false);
    assert.equal(engine.contextText('user', 'session-b').includes('需要你判断'), false);
    assert.equal(engine.contextText('user', 'session-a').includes('今天出门遇到一只猫'), true);

    assert.equal(engine.flushPending({ sessionId: 'session-b', now: now + 1000 }), 0);
    engine.observe({ summary: '另一个会话的事', delta: 0, sessionId: 'session-b', now: now + 1500 });
    assert.equal(engine.reviews.length, 1);
    assert.equal(engine.reviews[0].sessionId, 'session-a');
  } finally {
    cleanup();
  }
});

test('review timeout obeys the fallback daily quota', () => {
  const { engine, cleanup } = fixture({
    reviewAttempts: 1,
    fallbackDailyQuota: 1,
    dailyZeroQuota: -1,
    dailyGreetingQuota: -1,
    zeroCooldownMinutes: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.noteUserMessage({ personId: 'user', text: '留9', sessionId: 's1', messageId: 'f1', now });
    assert.equal(engine.flushPending({ sessionId: 's1', now: now + 1000 }), 1);
    assert.equal(engine.status('user', now + 2000).todayFallbackCount, 1);

    engine.noteUserMessage({ personId: 'user', text: '在干嘛', sessionId: 's1', messageId: 'f2', now: now + 3000 });
    assert.equal(engine.flushPending({ sessionId: 's1', now: now + 4000 }), 0);
    assert.equal(engine.flushPending({ sessionId: 's1', now: now + 5000 }), 0);
    assert.equal(engine.status('user', now + 5000).todayFallbackCount, 1);
  } finally {
    cleanup();
  }
});

test('an emotional unclassified message waits for a model judgment', () => {
  const { engine, cleanup } = fixture({
    fallbackMaxChars: 200,
    fallbackDailyQuota: 10,
    personDecayPerDay: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const text = '我今天很难过，想哭';
    assert.equal(looksLikeAffinityCandidate(text), true);
    engine.noteUserMessage({ personId: 'user', text, sessionId: 's1', messageId: 'r1', now });
    assert.equal(engine.flushPending({ sessionId: 's1', now: now + 1000 }), 0);
    assert.ok(engine.reviews.length);
    assert.ok(engine.contextText('user').includes('需要你判断'));
    assert.equal(engine.status('user', now).judgeCounts.fallback, 0);

    engine.observe({ summary: '用户情绪低落，需要安慰', delta: 1, now: now + 2000, sessionId: 's1' });
    assert.equal(engine.reviews.length, 0);
    assert.equal(engine.contextText('user').includes('需要你判断'), false);
    assert.equal(engine.status('user', now + 2000).judgeCounts.model, 1);
  } finally {
    cleanup();
  }
});

test('a model delta=0 teaches the local classifier a new zero pattern', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.noteUserMessage({ personId: 'user', text: '今天出门遇到一只猫', sessionId: 's1', messageId: 'l1', now });
    assert.equal(engine.flushPending({ sessionId: 's1', now: now + 1000 }), 0);
    assert.ok(engine.reviews.length);
    engine.observe({ summary: '普通日常，无好感变化', delta: 0, now: now + 2000, sessionId: 's1' });
    assert.equal(engine.status('user', now + 2000).learnedZeroCount, 1);

    const learned = engine.noteUserMessage({
      personId: 'user',
      text: '今天出门遇到一只狗',
      sessionId: 's1',
      messageId: 'l2',
      now: now + 3000,
    });
    assert.equal(learned.zero, true);
    assert.equal(learned.reason, 'learned-zero');
    assert.equal(engine.status('user', now + 3000).zeroStreak, 2);
  } finally {
    cleanup();
  }
});

test('single punctuation can be learned; stacked punctuation always asks the model', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    assert.equal(punctuationProfile('谢谢！').category, 'single-exclaim');
    assert.equal(punctuationProfile('谢谢！！！').stacked, true);
    assert.equal(punctuationProfile('好。。。').stacked, true);
    assert.equal(punctuationProfile('好.......').stacked, true);
    assert.equal(punctuationProfile('你好').category, 'none');

    const now = Date.parse('2026-10-26T10:00:00Z');
    const first = engine.noteUserMessage({ personId: 'user', text: '谢谢！', sessionId: 's1', messageId: 'p1', now });
    assert.equal(first.skipped, 'candidate');
    assert.equal(engine.flushPending({ sessionId: 's1', now: now + 1000 }), 0);
    engine.observe({ summary: '单纯道谢，无好感变化', delta: 0, now: now + 2000, sessionId: 's1' });
    assert.equal(engine.status('user', now + 2000).learnedZeroCount, 1);

    const learned = engine.noteUserMessage({ personId: 'user', text: '谢谢！', sessionId: 's1', messageId: 'p2', now: now + 3000 });
    assert.equal(learned.zero, true);
    assert.equal(learned.reason, 'learned-zero');

    const stacked = engine.noteUserMessage({ personId: 'user', text: '谢谢！！！', sessionId: 's1', messageId: 'p3', now: now + 4000 });
    assert.equal(stacked.skipped, 'candidate');
    assert.equal(stacked.reason, 'punctuation-review');
    assert.equal(engine.status('user', now + 4000).learnedZeroCount, 1);
  } finally {
    cleanup();
  }
});

test('mood accumulates and fixes a threshold slice into affinity', () => {
  const { engine, cleanup } = fixture({
    moodEnabled: true,
    moodPerDelta: 2,
    moodStepMax: 10,
    moodDecayPerHour: 0,
    saturationStep: 0,
    emotionAdaptationStep: 0,
    personDecayPerDay: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 3; index += 1) {
      engine.observe({
        summary: `一起做了件开心的事 ${index}`,
        delta: 5,
        emotionTags: ['开心'],
        eventKey: `mood-${index}`,
        now: now + index * 1000,
      });
    }
    const status = engine.status('user', now + 3000);
    assert.equal(status.totalAffinity, 24);
    assert.equal(status.mood, 21);
    assert.equal(status.moodFixed, 9);
    assert.equal(status.moodPeak, 30);
  } finally {
    cleanup();
  }
});

test('mood decays in stages and closes into an emotion memory', () => {
  const { engine, cleanup } = fixture({
    moodEnabled: true,
    moodPerDelta: 2,
    moodStepMax: 10,
    moodDecayPerHour: 10,
    moodDecayLowMultiplier: 2,
    moodDecayMidMultiplier: 1,
    moodDecayHighMultiplier: 0.5,
    saturationStep: 0,
    emotionAdaptationStep: 0,
    personDecayPerDay: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 3; index += 1) {
      engine.observe({
        summary: `开心的小事 ${index}`,
        delta: 5,
        emotionTags: ['开心'],
        eventKey: `decay-${index}`,
        now: now + index * 1000,
      });
    }
    assert.ok(Math.abs(engine.status('user', now + 2000).mood - 21) < 0.1);
    assert.equal(engine.status('user', now + 2 * 3_600_000).mood, 0);
    const closed = engine.status('user', now + 2 * 3_600_000);
    assert.equal(closed.mood, 0);
    const moodMemory = engine.listMemories('user', 20).find((memory) => memory.memory_type === 'mood_episode');
    assert.ok(moodMemory);
    assert.equal(moodMemory.delta, 9);
    assert.equal(moodMemory.emotion_tags.includes('开心'), true);
  } finally {
    cleanup();
  }
});

test('a zero event does not turn affinity words into emotion', () => {
  const { engine, cleanup } = fixture({
    moodEnabled: true,
    moodZeroStep: 2,
    moodDecayPerHour: 0,
    personDecayPerDay: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const result = engine.observe({
      summary: '用户说今天有点难过',
      delta: 0,
      emotionTags: ['难过'],
      now,
    });
    assert.equal(result.totalAffinity, 0);
    const status = engine.status('user', now);
    assert.equal(status.totalAffinity, 0);
    assert.equal(status.mood, 0);
    assert.equal(status.moodTags.includes('难过'), false);
    assert.ok(engine.contextText('user').includes('当前情绪') === false);
  } finally {
    cleanup();
  }
});

test('mood fixes the 60 threshold incrementally and negative moods mirror it', () => {
  const { engine, cleanup } = fixture({
    moodEnabled: true,
    moodPerDelta: 2,
    moodStepMax: 10,
    moodDecayPerHour: 0,
    saturationStep: 0,
    emotionAdaptationStep: 0,
    personDecayPerDay: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 8; index += 1) {
      engine.observe({
        summary: `连续的开心 ${index}`,
        delta: 5,
        emotionTags: ['开心'],
        eventKey: `positive-${index}`,
        now: now + index * 1000,
      });
    }
    const positive = engine.status('user', now + 8000);
    assert.equal(positive.totalAffinity, 64);
    assert.equal(positive.moodFixed, 24);
    assert.ok(positive.mood > 50);

    const negative = fixture({
      moodEnabled: true,
      moodPerDelta: 2,
      moodStepMax: 10,
      moodDecayPerHour: 0,
      saturationStep: 0,
      emotionAdaptationStep: 0,
      personDecayPerDay: 0,
    });
    try {
      for (let index = 0; index < 3; index += 1) {
        negative.engine.observe({
          summary: `连续的生气 ${index}`,
          delta: -5,
          emotionTags: ['生气'],
          eventKey: `negative-${index}`,
          now: now + index * 1000,
        });
      }
      const status = negative.engine.status('user', now + 3000);
      assert.equal(status.totalAffinity, -24);
      assert.equal(status.mood, -21);
      assert.equal(status.moodFixed, -9);
    } finally {
      negative.cleanup();
    }
  } finally {
    cleanup();
  }
});

test('emotion tags normalize, auto-detect, and filter recall', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const normalized = normalizeEmotionTags(['高兴', '火大', '超级开心'], '');
    assert.deepEqual(normalized.tags, ['开心', '生气']);
    assert.equal(normalized.valence, 'mixed');
    assert.equal(normalized.intensity, 2);

    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '她记得我的生日，我很感动', delta: 5, eventKey: 'emotion-1', now });
    engine.observe({ summary: '因为迟到吵架，我很生气', delta: -3, emotionTags: ['火大'], eventKey: 'emotion-2', now: now + 1000 });

    const moved = engine.recall({ personId: 'user', query: '', emotion: '感动', now: now + 2000 });
    assert.equal(moved.memories.length, 2, 'emotion is a preference, not a hard filter');
    assert.equal(moved.memories[0].emotion_match, true);
    assert.equal(moved.memories[0].emotion_tags.includes('感动'), true);
    assert.equal(moved.emotion, '感动');

    const angry = engine.recall({ personId: 'user', query: '', emotion: '生气', now: now + 2000 });
    assert.equal(angry.memories.length, 2);
    assert.equal(angry.memories.some((memory) => memory.emotion_match), true);
    const angryMemory = angry.memories.find((memory) => memory.emotion_match);
    assert.equal(angryMemory.delta, -3);

    const missing = engine.recall({ personId: 'user', query: '', emotion: '尴尬', now: now + 2000 });
    assert.equal(missing.memories.length, 2);
    assert.equal(missing.memories.some((memory) => memory.emotion_match), false);
    assert.ok(missing.note.includes('尴尬'));
  } finally {
    cleanup();
  }
});

test('importance raises priority; an expired deadline drops it sharply', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({
      summary: '答应周末陪她去看海',
      delta: 5,
      importance: 5,
      eventKind: 'promise',
      deadline: new Date(now + 3_600_000).toISOString(),
      eventKey: 'promise-1',
      now,
    });
    const before = engine.recall({ personId: 'user', query: '看海', now });
    assert.equal(before.memories[0].importance, 5);
    assert.equal(before.memories[0].event_kind, 'promise');
    assert.equal(before.memories[0].expired, false);

    const after = engine.recall({ personId: 'user', query: '看海', now: now + 2 * 3_600_000 });
    assert.equal(after.memories[0].expired, true);
    assert.ok(after.memories[0].priority < before.memories[0].priority * 0.3);

    engine.observe({ summary: '无效日期', delta: 1, deadline: 'not-a-date', eventKey: 'bad-date', now: now + 4000 });
    const rows = engine.listMemories('user', 10);
    assert.equal(rows.find((row) => row.summary === '无效日期').deadline, null);
  } finally {
    cleanup();
  }
});

test('hierarchical recall returns detail for high priority and headline for low', () => {
  const high = fixture({ personDecayPerDay: 0, detailPriorityThreshold: 0, headlinePriorityThreshold: 0 });
  const low = fixture({ personDecayPerDay: 0, detailPriorityThreshold: 100, headlinePriorityThreshold: 50 });
  try {
    const layers = buildMemoryLayers('她记得我的生日', '她提前一周准备了蛋糕，还叫上了我的朋友。');
    assert.equal(layers.headline.includes('她记得'), true);
    assert.equal(layers.detail.includes('蛋糕'), true);
    assert.equal(layers.L0.includes('蛋糕'), true);
    assert.equal(layers.L3.length > 0, true);

    const now = Date.parse('2026-10-26T10:00:00Z');
    high.engine.observe({
      summary: '她记得我的生日',
      detail: '她提前一周准备了蛋糕，还叫上了我的朋友。',
      delta: 5,
      eventKey: 'layers-high',
      now,
    });
    const detailed = high.engine.recall({ personId: 'user', query: '生日', now });
    assert.equal(detailed.memories[0].depth, 'detail');
    assert.equal(detailed.memories[0].text.includes('蛋糕'), true);

    low.engine.observe({
      summary: '她记得我的生日',
      detail: '她提前一周准备了蛋糕，还叫上了我的朋友。',
      delta: 5,
      eventKey: 'layers-low',
      now,
    });
    const brief = low.engine.recall({ personId: 'user', query: '生日', now });
    assert.equal(brief.memories[0].depth, 'headline');
    assert.equal(brief.memories[0].text, brief.memories[0].headline);
  } finally {
    high.cleanup();
    low.cleanup();
  }
});

test('recall raises temporary importance and logs a recall meta-event', () => {
  const { engine, store, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '一起去看海', delta: 3, eventKey: 'reuse-1', now });
    const first = engine.recall({ personId: 'user', query: '看海', now: now + 1000 });
    assert.ok(first.recall_event_id);
    assert.equal(first.memories[0].recall_count, 1);
    assert.ok(first.memories[0].temp_importance > 0);
    const second = engine.recall({ personId: 'user', query: '看海', now: now + 2000 });
    assert.equal(second.memories[0].recall_count, 2);
    assert.ok(second.memories[0].temp_importance > 0);
    assert.ok(second.memories[0].layer.startsWith('L'));
    assert.equal(store.tailLog(20).some((entry) => entry.memory_type === 'recall_event'), true);
  } finally {
    cleanup();
  }
});

test('mood is the global EMA of emotion history', () => {
  const { engine, cleanup } = fixture({
    emotionV2Enabled: true,
    emotionFormThreshold: 0,
    personDecayPerDay: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ personId: 'A', summary: '和 A 一起很开心', delta: 5, emotionTags: ['开心'], eventKey: 'global-a', now });
    engine.observe({ personId: 'B', summary: '和 B 一起很开心', delta: 5, emotionTags: ['开心'], eventKey: 'global-b', now: now + 1000 });
    engine.ensurePerson('C');
    const a = engine.status('A', now + 2000);
    const c = engine.status('C', now + 2000);
    assert.ok(a.mood > 0);
    assert.equal(a.mood, c.mood);
    assert.equal(a.moodGlobal, c.moodGlobal);
  } finally {
    cleanup();
  }
});

test('emotion v2 forms from particles and discounts non-constituents', () => {
  const { engine, cleanup } = fixture({
    emotionV2Enabled: true,
    emotionFormThreshold: 20,
    emotionHalfLifeHours: 2,
    saturationStep: 0,
    emotionAdaptationStep: 0,
    personDecayPerDay: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 5; index += 1) {
      engine.observe({
        personId: 'A',
        summary: `开心事件 ${index}`,
        delta: 5,
        emotionTags: ['开心'],
        eventKey: `v2-${index}`,
        now: now + index * 1000,
      });
    }
    const before = engine.status('A', now + 5000);
    assert.equal(before.emotionActive, true);
    assert.equal(before.emotionPositiveShare, 100);
    assert.ok(before.tempAffinity > 0);

    engine.observe({
      personId: 'B',
      summary: 'B 也遇到开心的事',
      delta: 5,
      emotionTags: ['开心'],
      eventKey: 'v2-b',
      now: now + 6000,
    });
    const b = engine.status('B', now + 7000);
    assert.equal(b.emotionConstituent, false);
    assert.ok(b.tempAffinity > 0);
  } finally {
    cleanup();
  }
});

test('a multi-person event splits delta and memory per person', () => {
  const { engine, store, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const a = engine.observe({ personId: 'A', summary: '两个人一起被夸', delta: 5, splitCount: 2, multiGroupId: 'multi-1', now });
    const b = engine.observe({ personId: 'B', summary: '两个人一起被夸', delta: 5, splitCount: 2, multiGroupId: 'multi-1', now });
    assert.equal(a.delta, 2.5);
    assert.equal(b.delta, 2.5);
    assert.equal(engine.status('A', now).totalAffinity, 2.5);
    assert.equal(engine.status('B', now).totalAffinity, 2.5);
    assert.equal(engine.listMemories('A', 10)[0].delta, 2.5);
    assert.equal(engine.listMemories('B', 10)[0].delta, 2.5);
    assert.equal(store.tailLog(5).at(-1).split_count, 2);
  } finally {
    cleanup();
  }
});

test('logical time decays temp importance after 2h and settles after 8h', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '一起看海', delta: 3, eventKey: 'time-1', now });
    engine.recall({ personId: 'user', query: '看海', now: now + 1000 });
    const before = engine.state.memories[0].tempImportance;
    assert.ok(before > 0);
    engine.status('user', now + 3 * 3_600_000);
    assert.ok(engine.state.memories[0].tempImportance < before);
    const oldDay = engine.state.time.logicalDayStart;
    engine.status('user', now + 12 * 3_600_000);
    assert.equal(engine.state.memories[0].tempImportance, 0);
    assert.notEqual(engine.state.time.logicalDayStart, oldDay);
    assert.ok(engine.state.time.lastSettledDay);
  } finally {
    cleanup();
  }
});

test('a logical day is force-settled at maxLogicalDayHours even without idle', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0, maxLogicalDayHours: 3 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '一直聊', delta: 1, eventKey: 'force-1', now });
    const oldDay = engine.state.time.logicalDayStart;
    engine.status('user', now + 4 * 3_600_000);
    assert.notEqual(engine.state.time.logicalDayStart, oldDay);
    assert.equal(engine.state.time.lastSettledForced, true);
  } finally {
    cleanup();
  }
});

test('a logical day settles into one period_day memory per person', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0, dailyMinEvents: 3, zeroCooldownMinutes: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 3; index += 1) {
      engine.noteUserMessage({
        personId: 'user',
        text: '嗯',
        sessionId: 's1',
        messageId: `day-${index}`,
        now: now + index * 1000,
      });
    }
    engine.status('user', now + 9 * 3_600_000);
    const rows = engine.listMemories('user', 20).filter((row) => row.memory_type === 'period_day');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].interaction_count, 3);
    engine.status('user', now + 10 * 3_600_000);
    assert.equal(engine.listMemories('user', 20).filter((row) => row.memory_type === 'period_day').length, 1);
  } finally {
    cleanup();
  }
});

test('a partial day still produces a residual period_day memory', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0, dailyMinEvents: 3, zeroCooldownMinutes: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.noteUserMessage({ personId: 'user', text: '嗯', sessionId: 's1', messageId: 'low-1', now });
    engine.status('user', now + 9 * 3_600_000);
    const rows = engine.listMemories('user', 20).filter((row) => row.memory_type === 'period_day');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].period_residual, true);
    assert.equal(rows[0].interaction_count, 1);
    assert.equal(rows[0].delta, 0);
  } finally {
    cleanup();
  }
});

test('period days roll up into a week with active and empty days', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    engine.ensurePerson('user');
    const now = Date.parse('2026-10-28T10:00:00Z');
    const addDay = (personId, day) => {
      engine.state.memories.push({
        id: `day-${personId}-${day}`,
        memoryType: 'period_day',
        periodKey: day,
        personId,
        sourceType: 'background',
        createdAt: `${day}T10:00:00.000Z`,
        timeSpanStart: `${day}T10:00:00.000Z`,
        timeSpanEnd: `${day}T22:00:00.000Z`,
        interactionCount: 3,
        weeklyEligible: true,
      });
    };
    for (let index = 19; index <= 25; index += 1) addDay('user', `2026-10-${index}`);
    for (let index = 12; index <= 14; index += 1) addDay('user', `2026-10-${index}`);
    const created = engine.rollupPeriods(now);
    assert.equal(created.weeks, 2);
    const weeks = engine.listMemories('user', 50).filter((row) => row.memory_type === 'period_week');
    assert.equal(weeks.length, 2);
    const full = weeks.find((row) => row.period_key === '2026-W43');
    const partial = weeks.find((row) => row.period_key === '2026-W42');
    assert.equal(full.period_residual, false);
    assert.equal(full.active_days, 7);
    assert.equal(full.empty_days, 0);
    assert.equal(partial.period_residual, false);
    assert.equal(partial.active_days, 3);
    assert.equal(partial.empty_days, 4);
    assert.match(partial.summary, /3 天有互动、4 天无互动/);
    const fullMemory = engine.state.memories.find((row) => row.periodKey === '2026-W43');
    assert.equal(fullMemory.derivedFrom.length, 7);
    assert.ok(fullMemory.derivedFrom.every((id) => id.startsWith('day-user-2026-10-')));
  } finally {
    cleanup();
  }
});

test('legacy background rows are not re-paid by weekly settlement', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0, backgroundScale: 0.5 });
  try {
    engine.ensurePerson('user');
    engine.state.memories.push({
      id: 'legacy-compression',
      memoryType: 'background_compression',
      periodKey: '2026-10-26',
      personId: 'user',
      sourceType: 'background',
      createdAt: '2026-10-26T10:00:00.000Z',
      delta: 0.3,
      qualityScore: 0.3,
    });
    engine.state.calendar.user = { '2026-10-26': 'active' };
    const before = engine.state.persons.user.total;
    engine.rollupPeriods(Date.parse('2026-11-03T10:00:00Z'));
    const week = engine.listMemories('user', 10).find((row) => row.memory_type === 'period_week');
    assert.ok(week);
    assert.equal(week.delta, 0);
    assert.equal(engine.state.persons.user.total, before);
  } finally {
    cleanup();
  }
});

test('legacy background_compression rows remain recallable', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0, relevanceThreshold: 0 });
  try {
    engine.ensurePerson('user');
    const now = Date.parse('2026-10-26T10:00:00Z');
    const summary = '旧版零事件压缩：那天聊了很久';
    engine.state.memories.push({
      id: 'legacy-recall-row',
      memoryType: 'background_compression',
      personId: 'user',
      sourceType: 'background',
      zeroEvent: true,
      maxUnlockLayer: 'L2',
      summary,
      raw: '旧版零事件压缩的原文细节',
      eventTags: ['旧版零事件'],
      createdAt: '2026-10-26T09:00:00.000Z',
      delta: 0,
      layers: buildMemoryLayers(summary, '旧版零事件压缩的原文细节', ['旧版零事件'], '旧版零事件压缩的原文细节'),
    });
    const recalled = engine.recall({ personId: 'user', query: '旧版零事件压缩', now: now + 1000 });
    const row = recalled.memories.find((memory) => memory.id === 'legacy-recall-row');
    assert.ok(row);
    assert.equal(row.memory_type, 'background_compression');
    assert.ok(String(row.text ?? '').length > 0);
  } finally {
    cleanup();
  }
});

test('weekly settlement discounts background quality by active-day coverage', () => {
  const { engine, cleanup } = fixture({
    personDecayPerDay: 0,
    dailyZeroQuota: -1,
    zeroCooldownMinutes: 0,
    backgroundScale: 0.5,
  });
  try {
    const day = Date.parse('2026-10-26T10:00:00Z'); // Monday, 2026-W44
    for (let index = 0; index < 3; index += 1) {
      engine.noteUserMessage({
        personId: 'user',
        text: `今天天气不错${index}`,
        sessionId: 's1',
        messageId: `week-${index}`,
        now: day + index * 1000,
      });
    }
    engine.status('user', day + 9 * 3_600_000);
    const dayRow = engine.listMemories('user', 20).find((row) => row.memory_type === 'period_day');
    assert.ok(dayRow);
    assert.equal(dayRow.delta, 0);
    const quality = Number(dayRow.quality_score);
    assert.ok(quality > 0);
    const totalBefore = engine.status('user', day + 9 * 3_600_000).totalAffinity;
    assert.equal(totalBefore, 0);

    const created = engine.rollupPeriods(Date.parse('2026-11-03T10:00:00Z'));
    assert.equal(created.weeks, 1);
    const week = engine.listMemories('user', 30).find((row) => row.memory_type === 'period_week');
    assert.ok(week);
    assert.equal(week.period_key, '2026-W44');
    assert.equal(week.active_days, 1);
    assert.equal(week.empty_days, 6);
    assert.equal(week.coverage, 1 / 7);
    assert.equal(week.quality_score, quality);
    assert.equal(week.delta, Number((quality * (1 / 7) * 0.5).toFixed(3)));
    assert.equal(engine.state.persons.user.total, week.delta);
    assert.equal(engine.state.persons.user.affinityBackground, week.delta);
  } finally {
    cleanup();
  }
});

test('weekly settlement includes a settled day of zero events', () => {
  const { engine, cleanup } = fixture({
    personDecayPerDay: 0,
    dailyZeroQuota: -1,
    zeroCooldownMinutes: 0,
    backgroundScale: 0.5,
  });
  try {
    const day = Date.parse('2026-10-26T10:00:00Z'); // Monday, 2026-W44
    for (let index = 0; index < 10; index += 1) {
      engine.noteUserMessage({
        personId: 'user',
        text: `今天天气不错${index}`,
        sessionId: 's1',
        messageId: `week-compressed-${index}`,
        now: day + index * 1000,
      });
    }
    assert.equal(engine.state.persons.user.total, 0);
    engine.status('user', day + 9 * 3_600_000);
    const periodDay = engine.state.memories.find((memory) => memory.memoryType === 'period_day');
    assert.ok(periodDay);
    assert.equal(periodDay.delta, 0);
    assert.equal(periodDay.qualityScore, 1);
    assert.equal(engine.state.persons.user.total, 0);

    engine.rollupPeriods(Date.parse('2026-11-03T10:00:00Z'));
    const week = engine.listMemories('user', 30).find((row) => row.memory_type === 'period_week');
    assert.ok(week);
    assert.equal(week.delta, Number((periodDay.qualityScore * (1 / 7) * 0.5).toFixed(3)));
    assert.equal(engine.state.persons.user.total, week.delta);
  } finally {
    cleanup();
  }
});

test('weekly settlement can be disabled without losing the weekly memory', () => {
  const { engine, cleanup } = fixture({
    personDecayPerDay: 0,
    dailyZeroQuota: -1,
    zeroCooldownMinutes: 0,
    backgroundScale: 0,
  });
  try {
    const day = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 3; index += 1) {
      engine.noteUserMessage({ personId: 'user', text: `今天天气不错${index}`, sessionId: 's1', messageId: `zero-${index}`, now: day + index * 1000 });
    }
    engine.status('user', day + 9 * 3_600_000);
    engine.rollupPeriods(Date.parse('2026-11-03T10:00:00Z'));
    const week = engine.listMemories('user', 30).find((row) => row.memory_type === 'period_week');
    assert.ok(week);
    assert.ok(week.quality_score > 0);
    assert.equal(week.delta, 0);
    assert.equal(engine.state.persons.user.total, 0);
  } finally {
    cleanup();
  }
});

test('same-day repeat recalls settle into one recall background', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0, recallDeltaShare: 0.1 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '一起去看海', delta: 3, eventKey: 'recall-bg-1', now });
    engine.recall({ personId: 'user', query: '看海', now: now + 1000 });
    engine.recall({ personId: 'user', query: '看海', now: now + 2000 });
    engine.status('user', now + 9 * 3_600_000);
    const rows = engine.listMemories('user', 20).filter((row) => row.memory_type === 'period_recall');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].interaction_count, 2);
    // 回忆加分按「被回忆事件本身的 delta × 比例」算，不再用固定加成：
    // 一件 +3 的往事按 10% 结算，就是 +0.3。
    assert.equal(rows[0].delta, 0.3);
    assert.ok(rows[0].recall_ref);
  } finally {
    cleanup();
  }
});

test('unsettled recall is recallable before day settlement and becomes one recall row after', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0, recallNeutralBonus: 0.1 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '一起去看海', delta: 3, eventKey: 'pending-recall-1', now });
    engine.recall({ personId: 'user', query: '看海', now: now + 1000 });

    // Before the day closes there is no period_recall row, but the pending
    // recall must be visible to the next recall as a virtual memory.
    assert.equal(engine.listMemories('user', 20).filter((row) => row.memory_type === 'period_recall').length, 0);
    const pending = engine.recall({ personId: 'user', query: '看海', topK: 5, now: now + 2000 });
    const pendingRows = pending.memories.filter((row) => row.memory_type === 'period_recall');
    assert.equal(pendingRows.length, 1);
    assert.match(pendingRows[0].summary, /尚未日结/);
    assert.equal(pendingRows[0].interaction_count, 1);

    engine.status('user', now + 9 * 3_600_000);
    const settled = engine.listMemories('user', 20).filter((row) => row.memory_type === 'period_recall');
    assert.equal(settled.length, 1);
    assert.equal(settled[0].interaction_count, 2);
    assert.doesNotMatch(settled[0].summary, /尚未日结/);
    assert.equal(engine.status('user', now + 9 * 3_600_000).pendingRecallCount, 0);
  } finally {
    cleanup();
  }
});

test('day recall merges all sources into one row and scores quality by content', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0, recallNeutralBonus: 0.1 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '一起去看海', delta: 3, eventKey: 'recall-quality-positive', now });
    engine.observe({ summary: '因为迟到吵架', delta: -3, eventKey: 'recall-quality-negative', now: now + 1000 });
    engine.recall({ personId: 'user', query: '看海', now: now + 2000 });
    engine.recall({ personId: 'user', query: '吵架', now: now + 3000 });
    engine.status('user', now + 9 * 3_600_000);

    const rows = engine.listMemories('user', 20).filter((row) => row.memory_type === 'period_recall');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source_count, 2);
    assert.equal(rows[0].interaction_count, 2);
    assert.equal(rows[0].member_count, 2);
    assert.deepEqual(rows[0].recall_content, { positive: 1, negative: 1, zero: 0 });
    assert.equal(rows[0].quality_score, 1);
    assert.match(rows[0].summary, /正 1 \/ 负 1 \/ 0事件 0，质量 1\.00/);
  } finally {
    cleanup();
  }
});

test('recalling a 0-change background does not re-add its delta and adds nothing', () => {
  const { engine, cleanup } = fixture({
    dailyZeroQuota: -1,
    dailyGreetingQuota: -1,
    zeroCooldownMinutes: 0,
    personDecayPerDay: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 3; index += 1) {
      engine.noteUserMessage({ personId: 'user', text: '嗯', sessionId: 's1', messageId: `z${index}`, now: now + index * 1000 });
    }
    const before = engine.status('user', now).totalAffinity;
    // A good mood must not turn a recalled 0-event into affinity.
    engine.state.mood = { offset: 60, episode: null, lastAt: null };
    engine.state.moodEma = 60;
    engine.state.moodEmaAt = new Date(now).toISOString();
    engine.recall({ personId: 'user', query: '嗯', now: now + 2000 });
    engine.status('user', now + 9 * 3_600_000);
    const rows = engine.listMemories('user', 20).filter((row) => row.memory_type === 'period_recall');
    // 全是 0 事件的一轮回忆只清掉待结算的账，不写回忆记录，也不进日志。
    assert.equal(rows.length, 0);
    // 心情和情绪不再折成好感：什么都没有，总分就不该动。
    assert.equal(engine.status('user', now + 9 * 3_600_000).totalAffinity, before);
  } finally {
    cleanup();
  }
});

test('extra unjudged messages are logged instead of silently dropped', () => {
  const { engine, store, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 11; index += 1) {
      engine.noteUserMessage({
        personId: 'user',
        text: `今天出门遇到一只小动物 ${index}`,
        sessionId: 's1',
        messageId: `overflow-${index}`,
        now: now + index * 1000,
      });
    }
    engine.promotePending({ sessionId: 's1', now: now + 20_000 });
    const overflow = store.tailLog(20).find((entry) => entry.delta_reason === 'review-queue-overflow-auto');
    assert.equal(overflow, undefined);
    assert.equal(engine.reviews.length, 11);
  } finally {
    cleanup();
  }
});

test('meal small talk counts as a greeting, not a generic chat zero', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0, greetingCooldownHours: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const result = engine.noteUserMessage({ personId: 'user', text: '那你今天吃晚饭了吗', sessionId: 's1', messageId: 'meal-1', now });
    assert.equal(result.zero, false);
    assert.equal(result.delta, 0.5);
    assert.equal(engine.status('user', now).todayGreetingCount, 1);
    assert.equal(engine.status('user', now).totalAffinity, 0.5);
  } finally {
    cleanup();
  }
});

test('explicit praise is applied immediately without a review delay', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const result = engine.noteUserMessage({ personId: 'user', text: '好耶！牛逼', sessionId: 's1', messageId: 'praise-1', now });
    assert.equal(result.immediate, true);
    assert.equal(result.delta, 1);
    assert.equal(engine.status('user', now).totalAffinity, 1);
    assert.equal(engine.reviews.length, 0);
  } finally {
    cleanup();
  }
});

test('energy drains per message, recovers over idle time, and low energy halves positives', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.noteUserMessage({ personId: 'user', text: '好的', sessionId: 's1', messageId: 'e1', now });
    engine.noteUserMessage({ personId: 'user', text: '收到', sessionId: 's1', messageId: 'e2', now: now + 1000 });
    assert.equal(engine.status('user', now).energy, 98);
    engine.noteUserMessage({ personId: 'user', text: '收到', sessionId: 's1', messageId: 'e2', now: now + 1500 });
    assert.equal(engine.status('user', now).energy, 98);
    const recovered = engine.status('user', now + 2 * 3_600_000);
    assert.ok(recovered.energy > 98, `expected recovery, got ${recovered.energy}`);
    engine.state.energy = { value: 10, lastAt: new Date(now + 1000).toISOString() };
    const result = engine.observe({ personId: 'user', summary: '夸我', delta: 3, eventKey: 'low-energy-1', now: now + 1000 });
    // 低精力只把正向分压一半，结果保留小数，不吸附回整数档位。
    assert.equal(result.effectiveDelta, 1.5);
  } finally {
    cleanup();
  }
});

test('three-tag critical hit unlocks L0 for a normal event', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({
      personId: 'user',
      summary: '瑞幸买咖啡、加班、跑步的一天',
      detail: '今天去瑞幸买了一杯咖啡，晚上还要加班，之后出门跑步',
      delta: 1,
      eventKey: 'crit-1',
      now,
    });
    const recalled = engine.recall({ personId: 'user', query: '咖啡 加班 跑步', now: now + 1000 });
    const row = recalled.memories.find((memory) => memory.memory_type === 'event');
    assert.ok(row, 'expected the event row');
    assert.equal(row.critical_hit, true);
    assert.equal(row.layer, 'L1');
    const again = engine.recall({ personId: 'user', query: '咖啡 加班 跑步', now: now + 2000 });
    const deeper = again.memories.find((memory) => memory.memory_type === 'event');
    assert.equal(deeper.layer, 'L0');
  } finally {
    cleanup();
  }
});

test('relative time ranges filter recall by memory timestamp', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ personId: 'user', summary: '半小时前聊了海边', delta: 1, eventKey: 'time-recent', now: now - 30 * 60_000 });
    engine.observe({ personId: 'user', summary: '三小时前聊了工作', delta: 1, eventKey: 'time-old', now: now - 3 * 3_600_000 });
    const result = engine.recall({ personId: 'user', query: '1 小时前', now });
    assert.equal(result.memories.length, 1);
    assert.match(result.memories[0].summary, /海边/);
    assert.equal(result.memories[0].time_label, '1 小时前');
  } finally {
    cleanup();
  }
});

test('a draft memory stays hidden until the assistant reply commits it', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.noteUserMessage({ personId: 'user', text: '今天遇到一件开心的事', sessionId: 's1', messageId: 'draft-1', now });
    engine.observe({ personId: 'user', summary: '开心的事', delta: 1, eventKey: 'draft-event', sessionId: 's1', now: now + 1000 });
    assert.equal(engine.listMemories('user', 10).filter((row) => row.memory_type === 'event').length, 0);
    engine.attachAssistantReply({ sessionId: 's1', assistantText: '说来听听', now: now + 2000 });
    const rows = engine.listMemories('user', 10).filter((row) => row.memory_type === 'event');
    assert.equal(rows.length, 1);
    assert.match(rows[0].summary, /开心的事/);
  } finally {
    cleanup();
  }
});

test('conversation log is stored once and L0 references its range', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.noteUserMessage({ personId: 'user', text: '我们周末去看海吧', sessionId: 's1', messageId: 'log-1', now });
    engine.observe({ personId: 'user', summary: '约好周末看海', delta: 1, eventKey: 'log-event', sessionId: 's1', now: now + 1000 });
    engine.attachAssistantReply({ sessionId: 's1', assistantText: '好呀，我记下了', now: now + 2000 });
    const memory = engine.state.memories.find((row) => row.memoryType === 'event');
    assert.equal(engine.conversationEntries.length, 2);
    assert.ok(memory.logStart);
    assert.ok(memory.logEnd);
    assert.match(memory.raw, /用户：我们周末去看海吧/);
    assert.match(memory.raw, /助手：好呀，我记下了/);
  } finally {
    cleanup();
  }
});

test('assistant reply is paired into L0 raw for all recent events', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ personId: 'user', summary: '一起去看海', delta: 1, eventKey: 'raw-1', now });
    const updated = engine.attachAssistantReply({
      sessionId: 's1',
      userText: '我们周末去看海吧',
      assistantText: '好呀，我记下了',
      now: now + 1000,
    });
    assert.equal(updated, 1);
    const memory = engine.state.memories.find((row) => row.memoryType === 'event');
    assert.match(memory.raw, /用户：我们周末去看海吧/);
    assert.match(memory.raw, /助手：好呀，我记下了/);
    assert.match(memory.layers.L0, /助手：好呀，我记下了/);
  } finally {
    cleanup();
  }
});

test('all affinity events carry verbatim event tags', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const result = engine.observe({
      personId: 'user', summary: '周末一起去看海', delta: 1, eventKey: 'event-tags', now,
    });
    const positiveMemory = engine.state.memories.find((row) => row.id === result.memoryId);
    assert.ok(Array.isArray(positiveMemory.eventTags));
    assert.ok(positiveMemory.eventTags.length > 0);
    assert.ok(positiveMemory.eventTags.every((tag) => '周末一起去看海'.includes(tag.split(':').slice(1).join(':'))));

    const negative = engine.observe({
      personId: 'user', summary: '被放鸽子很难过', delta: -1, eventKey: 'event-tags-negative', now: now + 1000,
    });
    const negativeMemory = engine.state.memories.find((row) => row.id === negative.memoryId);
    assert.ok(negativeMemory.eventTags.length > 0);
    assert.ok(negativeMemory.eventTags.every((tag) => '被放鸽子很难过'.includes(tag.split(':').slice(1).join(':'))));
  } finally {
    cleanup();
  }
});

test('recall intent ignores meta discussion of the feature itself', () => {
  assert.equal(detectRecallIntent('回忆的那个颜色改一下'), false);
  assert.equal(detectRecallIntent('帮我回忆一下上次看海'), true);
  assert.equal(detectRecallIntent('你还记得吗'), true);
  assert.equal(detectRecallIntent('之后再说'), false);
});

test('auto recall injects matching memories before the reply', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ personId: 'user', summary: '周末一起去看海', delta: 1, eventKey: 'auto-recall', now });
    engine.noteUserMessage({
      personId: 'user', text: '你还记得我们上次说去看海吗', sessionId: 's1', messageId: 'recall-1', now: now + 1000,
    });
    const context = engine.contextText('user');
    assert.match(context, /自动回忆/);
    assert.match(context, /看海/);
  } finally {
    cleanup();
  }
});

test('deep auto recall uses the larger budget and keeps more matching rows', () => {
  const { engine, cleanup } = fixture({
    personDecayPerDay: 0,
    autoRecallTopK: 8,
    autoRecallMaxLines: 8,
    autoRecallSimpleLines: 5,
    autoRecallMaxChars: 3000,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    for (let index = 0; index < 7; index += 1) {
      engine.observe({
        personId: 'user',
        summary: `项目规则第 ${index + 1} 条：背景记忆每天最多加十分`,
        delta: 1,
        eventKey: `deep-recall-${index}`,
        now: now + index * 1000,
      });
    }
    const out = engine.autoRecall({
      personId: 'user',
      text: '你还记得我们之前定的项目规则都有哪些吗',
      now: now + 20_000,
    });
    assert.match(out, /项目规则第 7 条/);
    assert.ok((out.match(/^\d+\. /gm) ?? []).length >= 6);
  } finally {
    cleanup();
  }
});

test('auto recall gates high-priority noise by absolute relevance', () => {
  // forceAutoRecall 默认开着是「每轮都压上下文」的新行为；这条测的是
  // 关掉它之后，那道按绝对相关性挡噪音的闸门仍然管用。
  const { engine, cleanup } = fixture({ personDecayPerDay: 0, forceAutoRecall: false });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({
      personId: 'user',
      summary: '用户授权我自主收尾 P0，然后做知识系统，要求每次改动前先核对旧机制逻辑',
      delta: 5,
      eventKey: 'high-priority-noise',
      now,
    });
    engine.learnKnowledge({
      personId: 'user',
      text: '背景记忆每天最多加 10 分，超出后仍压缩但 delta=0',
      scope: 'project',
      project: 'affinity-memory',
      kind: 'rule',
      topic: '背景记忆',
      sourceEventId: 'log-gate-1',
      now,
    });
    const out = engine.autoRecall({
      personId: 'user',
      text: '你还记得我们之前定的背景记忆每天最多加多少分吗',
      now: now + 1000,
    });
    assert.match(out, /背景记忆每天最多加 10 分/);
    assert.doesNotMatch(out, /授权我自主收尾/);
  } finally {
    cleanup();
  }
});

test('auto recall shortens a long memory instead of dumping the whole turn', () => {
  const { engine, cleanup } = fixture({
    personDecayPerDay: 0,
    autoRecallSummaryChars: 40,
    autoRecallMaxChars: 300,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({
      personId: 'user',
      summary: `长摘要${'很长的旧回答'.repeat(40)}`,
      delta: 1,
      eventKey: 'long-summary',
      now,
    });
    const out = engine.autoRecall({
      personId: 'user',
      text: '你还记得那段很长的旧回答吗',
      now: now + 1000,
    });
    assert.match(out, /…/);
    const longLine = out.split('\n').find((line) => line.includes('长摘要'));
    assert.ok(longLine);
    assert.ok(longLine.length < 100, `line too long: ${longLine.length}`);
  } finally {
    cleanup();
  }
});

test('specific recall query is not diluted by recent unrelated messages', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({
      personId: 'user',
      summary: '用户说这台新电脑是生日礼物，家具和硬盘都还没整理',
      delta: 3,
      eventKey: 'home-memory',
      now,
    });
    engine.conversationEntries.push(
      { role: 'user', text: '这是一条与新电脑无关的闲聊' },
      { role: 'user', text: '你还记得我们上个星期二聊了什么吗' },
    );
    const out = engine.autoRecall({
      personId: 'user',
      text: '你还记得我说过新电脑是哪来的吗？家具和硬盘那件事',
      now: now + 1000,
    });
    assert.match(out, /新电脑/);
    assert.match(out, /家具/);
  } finally {
    cleanup();
  }
});

test('auto recall without a match says not remembered', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.noteUserMessage({
      personId: 'user', text: '你还记得我养过什么宠物吗', sessionId: 's1', messageId: 'recall-2', now,
    });
    assert.match(engine.contextText('user'), /不记得/);
  } finally {
    cleanup();
  }
});

test('zero events keep an event tag, not an emotion tag', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({
      personId: 'user', summary: '安静地待着', delta: 0, eventKey: 'zero-tag-1', now,
      emotionTags: ['喜欢'],
    });
    const pending = engine.state.pendingZero.user[0];
    assert.ok(pending);
    assert.ok(pending.tags.includes('零事件'));
    assert.ok(pending.tags.length > 1);
    assert.equal(pending.emotionTags, undefined);
    assert.equal(engine.state.memories.length, 0);
    engine.observe({
      personId: 'user', summary: '一起听歌', delta: 0, eventKey: 'zero-tag-2', now: now + 1000,
    });
    assert.equal(engine.state.pendingZero.user.length, 2);
    assert.equal(engine.state.memories.length, 0);
  } finally {
    cleanup();
  }
});

test('conflicting emotion tags are reduced to the event direction', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const positive = engine.observe({
      personId: 'user', summary: '收到礼物很开心', delta: 1, eventKey: 'tag-p', now,
      emotionTags: ['开心', '难过'],
    });
    const positiveMemory = engine.state.memories.find((row) => row.id === positive.memoryId);
    assert.deepEqual(positiveMemory.emotionTags, ['开心']);

    const negative = engine.observe({
      personId: 'user', summary: '被放鸽子', delta: -1, eventKey: 'tag-n', now: now + 1000,
      emotionTags: ['期待', '失望'],
    });
    const negativeMemory = engine.state.memories.find((row) => row.id === negative.memoryId);
    assert.deepEqual(negativeMemory.emotionTags, ['失望']);
  } finally {
    cleanup();
  }
});

test('emotion tag lists are deduped and capped', () => {
  const resolved = resolveTagConflicts(['开心', '开心', '喜欢', '感动', '期待', '轻松', '信任', '骄傲'], 1);
  assert.equal(new Set(resolved).size, resolved.length);
  assert.equal(resolved.length, 6);
});

test('a model observe for the turn clears the pending fallback', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.noteUserMessage({
      personId: 'user',
      text: '今天出门遇到一只猫',
      sessionId: 's1',
      messageId: 'm1',
      now,
    });
    engine.observe({ summary: '一起看海', delta: 3, sessionId: 's1', now });
    assert.equal(engine.flushPending({ sessionId: 's1' }), 0);
    const status = engine.status('user');
    assert.equal(status.zeroStreak, 0);
    assert.equal(status.totalAffinity, 3);
  } finally {
    cleanup();
  }
});

test('recall ranks the relevant class first and never invents rows', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '她记得我的生日，我很感动', delta: 5, now });
    engine.observe({ summary: '因为迟到吵架，关系变冷', delta: -3, now: now + 1000 });
    const relevant = engine.recall({ personId: 'user', query: '吵架', now: now + 2000 });
    assert.equal(relevant.memories[0].delta, -3);
    assert.ok(relevanceOf('吵架', '因为迟到吵架，关系变冷') > relevanceOf('吵架', '她记得我的生日，我很感动'));
    const empty = engine.recall({ personId: 'user', query: '量子力学', now: now + 2000 });
    assert.equal(empty.memories.length, 0);
    assert.ok(empty.note);
  } finally {
    cleanup();
  }
});

test('negative memories keep a floor while affinity is negative', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '严重冲突一', delta: -5, now });
    engine.observe({ summary: '严重冲突二', delta: -5, now: now + 1000 });
    assert.ok(engine.status('user').totalAffinity < 0);
    const later = engine.recall({ personId: 'user', query: '', topK: 10, now: now + 365 * 86_400_000 });
    assert.ok(later.memories.length > 0);
    for (const memory of later.memories) {
      assert.ok(memory.priority >= 0.9, `expected floor, got ${memory.priority}`);
    }
  } finally {
    cleanup();
  }
});

test('loading a store deduplicates historical repeat rows by fingerprint', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-memory-test-'));
  try {
    const store = new JsonFileStore(directory);
    const stamp = '2026-10-26T10:00:00.000Z';
    const base = {
      personId: 'user', sourceType: 'direct', fingerprint: 'same', continuousGroupId: null,
      summary: '同一件事', delta: 5, effectiveDelta: 5, valence: 'positive',
      createdAt: stamp, updatedAt: stamp, retrievedCount: 0, lastRetrievedAt: null,
      decayPolicy: 'normal', compressionSource: null, interactionCount: null,
      timeSpanStart: null, timeSpanEnd: null, compressedLogIds: [],
    };
    store.saveState({
      version: 1,
      persons: { user: { id: 'user', total: 5, createdAt: stamp, updatedAt: stamp, eventCount: 1 } },
      memories: [
        { ...base, id: 'mem_strong', basePriority: 6.3, peakAbsDelta: 5 },
        { ...base, id: 'mem_weak', basePriority: 5.67, peakAbsDelta: 5 },
      ],
      streaks: {},
      recent: [],
      seenMessages: {},
      seenOrder: [],
    });
    const engine = new AffinityEngine({ store });
    assert.equal(engine.status('user').memories, 1);
    assert.equal(engine.state.memories[0].id, 'mem_strong');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('runtime settings can be updated, persisted, and reset', () => {
  const { engine, store, cleanup } = fixture({ affinityMax: 200 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.setOptions({ backgroundScale: 0.4, affinityMax: 150, greetingCooldownHours: 4 });
    assert.equal(engine.status('user', now).maxAffinity, 150);
    assert.equal(engine.settingsView().backgroundScale, 0.4);

    const reloaded = new AffinityEngine({ store, options: { affinityMax: 200 } });
    assert.equal(reloaded.settingsView().affinityMax, 150);
    assert.equal(reloaded.settingsView().backgroundScale, 0.4);

    reloaded.resetOptions();
    assert.equal(reloaded.settingsView().affinityMax, 200);
    assert.equal(reloaded.settingsView().greetingCooldownHours, 6);
    assert.equal(reloaded.state.settings.affinityMax, undefined);
  } finally {
    cleanup();
  }
});

test('listMemories returns raw rows for the settings page', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '她记得我的生日', delta: 5, now });
    const rows = engine.listMemories('user', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].memory_type, 'event');
    assert.equal(rows[0].delta, 5);
    assert.ok(rows[0].summary.includes('生日'));
  } finally {
    cleanup();
  }
});

test('third-party hearsay creates a heard label, discounts affinity, and decays faster', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0, thirdPartyDiscount: 0.5 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const result = engine.observe({
      personId: '小明',
      summary: '听说小明帮过她',
      delta: 5,
      sourceType: 'third_party',
      now,
    });
    assert.equal(result.effectiveDelta, 2.5);
    assert.equal(result.personState, 'heard');
    assert.equal(result.affinityDiscount, 0.5);
    const status = engine.status('小明', now);
    assert.equal(status.known, true);
    assert.equal(status.state, 'heard');
    assert.equal(status.totalAffinity, 2.5);
    assert.equal(status.origin, 'third_party');
    assert.equal(status.priority <= status.priorityCap, true);
    const memory = engine.listMemories('小明', 10)[0];
    assert.equal(memory.source_type, 'third_party');
    assert.equal(memory.decay_policy, 'accelerated_third_party');
  } finally {
    cleanup();
  }
});

test('a direct interaction upgrades a heard label to active', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ personId: '小明', summary: '听说小明帮过她', delta: 5, sourceType: 'third_party', now });
    const direct = engine.observe({ personId: '小明', summary: '小明当面道歉', delta: 3, sourceType: 'direct', now: now + 1000 });
    assert.equal(direct.personState, 'active');
    const status = engine.status('小明', now + 2000);
    assert.equal(status.state, 'active');
    assert.equal(status.origin, 'direct');
    assert.equal(status.totalAffinity, 5.5);
  } finally {
    cleanup();
  }
});

test('unknown people are reported without creating a label', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const recalled = engine.recall({ personId: '路人甲', query: '任何事', now });
    assert.equal(recalled.known, false);
    assert.equal(recalled.memories.length, 0);
    const status = engine.status('路人甲', now);
    assert.equal(status.known, false);
    assert.equal(engine.state.persons['路人甲'], undefined);
  } finally {
    cleanup();
  }
});

test('person priority ceiling follows the affinity total', () => {
  assert.equal(priorityCapOf(0), 20);
  assert.equal(priorityCapOf(20), 40);
  assert.equal(priorityCapOf(50), 60);
  assert.equal(priorityCapOf(100), 80);
  assert.equal(priorityCapOf(150), 100);
  assert.equal(priorityCapOf(-150), 100);
  assert.equal(prioritySideOf(0), 'positive');
  assert.equal(prioritySideOf(1), 'positive');
  assert.equal(prioritySideOf(-1), 'negative');
});

test('positive and negative people are ranked on separate ladders', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ personId: '朋友', summary: '朋友帮了我', delta: 5, now });
    engine.observe({ personId: '敌人', summary: '敌人伤害了我', delta: -5, now });
    const people = engine.persons();
    assert.equal(people[0].prioritySide, 'positive');
    assert.equal(people[0].personId, '朋友');
    assert.equal(people[1].prioritySide, 'negative');
    assert.equal(people[1].personId, '敌人');
    assert.equal(engine.status('敌人', now).prioritySide, 'negative');
  } finally {
    cleanup();
  }
});

test('a quiet heard label archives after its TTL', () => {
  const { engine, cleanup } = fixture({
    personDecayPerDay: 0,
    personHeardTTLDays: 1,
    personArchiveAffinity: 10,
    personArchivePriority: 100,
    thirdPartyDiscount: 0,
  });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ personId: '小明', summary: '听说小明帮过她', delta: 5, sourceType: 'third_party', now });
    const before = engine.status('小明', now);
    assert.equal(before.state, 'heard');
    const after = engine.status('小明', now + 2 * 86_400_000);
    assert.equal(after.state, 'archived');
  } finally {
    cleanup();
  }
});

test('event log is an append-only hash chain', () => {
  const { engine, store, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '她记得我的生日', delta: 5, now });
    engine.observe({ summary: '她今天有点累', delta: -1, now: now + 1000 });
    const verified = store.verifyLog();
    assert.equal(verified.ok, true);
    assert.ok(verified.hashed >= 2);
    assert.equal(verified.brokenAt, null);
    const integrity = engine.verifyIntegrity();
    assert.equal(integrity.ok, true);
    assert.equal(integrity.pointersOk, true);
  } finally {
    cleanup();
  }
});

test('engine checks log integrity when it opens', () => {
  const { engine, store, cleanup } = fixture();
  try {
    engine.observe({ summary: '一起去看海', delta: 3, now: Date.parse('2026-10-26T10:00:00Z') });
    fs.appendFileSync(store.logPath, '{"hash":"bad","prev_hash":null}\n', 'utf8');
    const reloaded = new AffinityEngine({ store, options: { defaultPerson: 'user', personDecayPerDay: 0 } });
    assert.equal(reloaded.integrity.ok, false);
    assert.ok(reloaded.integrity.brokenAt);
    assert.equal(reloaded.status('user').integrity.ok, false);
  } finally {
    cleanup();
  }
});

test('old persisted zero quota 20 migrates to unlimited', () => {
  const { engine, store, cleanup } = fixture();
  try {
    engine.state.settings.dailyZeroQuota = 20;
    engine.save();
    const reloaded = new AffinityEngine({ store, options: { defaultPerson: 'user', personDecayPerDay: 0 } });
    assert.equal(reloaded.options.dailyZeroQuota, -1);
    assert.equal(reloaded.state.settings.dailyZeroQuota, -1);
  } finally {
    cleanup();
  }
});

test('legacy pointers before the hash chain do not count as active corruption', () => {
  const { engine, store, cleanup } = fixture();
  try {
    engine.observe({ summary: '一起去看海', delta: 3, now: Date.parse('2026-10-26T10:00:00Z') });
    engine.state.memories.push({
      id: 'mem_legacy_pointer',
      personId: 'user',
      memoryType: 'background_compression',
      sourceType: 'background',
      summary: '旧背景',
      delta: 0,
      createdAt: '2020-01-01T00:00:00.000Z',
      compressedLogIds: ['deadbeef:10'],
    });
    engine.save();
    const reloaded = new AffinityEngine({ store, options: { defaultPerson: 'user', personDecayPerDay: 0 } });
    assert.equal(reloaded.integrity.pointersOk, true);
    assert.equal(reloaded.integrity.legacyPointerGaps, 1);
    assert.equal(reloaded.integrity.pointerGaps, 1);
  } finally {
    cleanup();
  }
});

test('knowledge keeps its own log and source event id', () => {
  const { engine, store, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const event = engine.observe({ summary: '用户要求先做 P0 再做知识系统', delta: 1, now });
    const knowledge = engine.learnKnowledge({
      personId: 'user',
      text: '用户要求先完成 P0，再做知识系统',
      scope: 'person',
      sourceEventId: event.logId,
      sourceMemoryId: event.memoryId,
      tags: ['项目', '规则'],
      now,
    });
    assert.equal(knowledge.confidence, 0.55);
    assert.equal(knowledge.evidenceCount, 1);
    assert.equal(knowledge.weakEvidence, false);
    assert.deepEqual(knowledge.derivedFrom, [event.memoryId]);
    assert.deepEqual(knowledge.derivedFromEventIds, [event.logId]);
    assert.equal(engine.state.knowledge.length, 1);
    assert.equal(fs.existsSync(store.knowledgePath), true);
    const rows = store.readKnowledge();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source_event_id, event.logId);
    assert.equal(rows[0].derived_from[0], event.memoryId);
    assert.equal(rows[0].op, 'upsert');
  } finally {
    cleanup();
  }
});

test('zero-source knowledge stays weak and cannot reach high confidence', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '用户说喜欢先看结论', delta: 1, now });
    const zero = engine.observe({ summary: '用户可能喜欢先看结论', delta: 0, now: now + 500 });
    assert.ok(zero.logId);
    const first = engine.learnKnowledge({
      personId: 'user',
      text: '用户可能喜欢先看结论',
      sourceType: 'zero',
      sourceEventId: zero.logId,
      now,
    });
    const second = engine.learnKnowledge({
      personId: 'user',
      text: '用户可能喜欢先看结论',
      sourceType: 'zero',
      sourceEventId: 'log_zero_2',
      now: now + 1000,
    });
    assert.equal(first.confidence, 0.2);
    assert.equal(second.confidence, 0.25);
    assert.ok(second.confidence <= 0.45);
    assert.equal(second.weakEvidence, true);
    assert.equal(second.evidenceCount, 2);
  } finally {
    cleanup();
  }
});

test('knowledge log replays when state.json is missing', () => {
  const { engine, store, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.learnKnowledge({
      personId: 'user',
      text: '项目使用 knowledge_base.jsonl 存知识',
      scope: 'project',
      project: 'dsh',
      sourceEventId: 'log_project_1',
      now,
    });
    fs.rmSync(store.statePath, { force: true });
    const reloaded = new AffinityEngine({ store, options: { defaultPerson: 'user', personDecayPerDay: 0 } });
    const rows = reloaded.knowledgeList({ scope: 'project', project: 'dsh', now });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text, '项目使用 knowledge_base.jsonl 存知识');
    assert.equal(rows[0].sourceEventId, 'log_project_1');
  } finally {
    cleanup();
  }
});

test('same knowledge key is superseded when the conclusion changes', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '用户定了背景上限', delta: 1, now });
    const old = engine.learnKnowledge({
      personId: 'user',
      text: '背景记忆每天最多加 10 分',
      scope: 'project',
      project: 'affinity-memory',
      key: 'project.affinity-memory.background-cap',
      kind: 'rule',
      topic: '背景记忆',
      sourceEventId: 'log_cap_1',
      now,
    });
    const changed = engine.learnKnowledge({
      personId: 'user',
      text: '背景记忆每天最多加 20 分',
      scope: 'project',
      project: 'affinity-memory',
      key: 'project.affinity-memory.background-cap',
      kind: 'rule',
      topic: '背景记忆',
      sourceEventId: 'log_cap_2',
      now: now + 1000,
    });
    assert.notEqual(changed.knowledgeId, old.knowledgeId);
    assert.deepEqual(changed.supersedes, [old.knowledgeId]);
    const oldRow = engine.state.knowledge.find((row) => row.id === old.knowledgeId);
    assert.equal(oldRow.status, 'superseded');
    assert.equal(oldRow.supersededBy, changed.knowledgeId);
    assert.equal(engine.state.knowledge.filter((row) => row.status === 'active').length, 1);
    const groups = engine.knowledgeGroups({ personId: 'user', now });
    assert.equal(groups.length, 1);
    assert.equal(groups[0].kind, 'rule');
    assert.equal(groups[0].topic, '背景记忆');
    assert.equal(groups[0].count, 1);
  } finally {
    cleanup();
  }
});

test('near-duplicate knowledge without a key consolidates into one row', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '用户重复说了优先级', delta: 1, now });
    const first = engine.learnKnowledge({
      personId: 'user',
      text: '用户要求先做完 P0 再做知识系统',
      scope: 'person',
      kind: 'fact',
      topic: '优先级',
      sourceEventId: 'log_near_1',
      now,
    });
    const second = engine.learnKnowledge({
      personId: 'user',
      text: '用户要求先做完 P0，再搞知识系统',
      scope: 'person',
      kind: 'fact',
      topic: '优先级',
      sourceEventId: 'log_near_2',
      now: now + 1000,
    });
    assert.equal(second.knowledgeId, first.knowledgeId);
    assert.equal(second.evidenceCount, 2);
    assert.equal(engine.state.knowledge.length, 1);
    assert.ok(second.aliases.some((text) => /再搞/u.test(text)));
  } finally {
    cleanup();
  }
});

test('preference knowledge goes dormant by time but project rules do not', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '用户聊了聊天习惯', delta: 1, now });
    engine.learnKnowledge({
      personId: 'user',
      text: '用户喜欢先看结论',
      scope: 'person',
      kind: 'preference',
      topic: '沟通',
      sourceEventId: 'log_pref_1',
      now,
    });
    engine.learnKnowledge({
      text: '项目必须保留 append-only 日志',
      scope: 'project',
      project: 'affinity-memory',
      kind: 'rule',
      topic: '日志',
      sourceEventId: 'log_rule_1',
      now,
    });
    for (const row of engine.state.knowledge) row.lastSeenAt = '2020-01-01T00:00:00.000Z';
    engine.save();
    const later = Date.parse('2026-10-26T10:00:00Z');
    const preference = engine.knowledgeList({
      personId: 'user',
      scope: 'person',
      includeDormant: true,
      now: later,
    });
    assert.equal(preference.length, 1);
    assert.equal(preference[0].status, 'dormant');
    const rule = engine.knowledgeList({
      scope: 'project',
      project: 'affinity-memory',
      now: later,
    });
    assert.equal(rule.length, 1);
    assert.equal(rule[0].status, 'active');
    assert.equal(rule[0].effectiveConfidence, rule[0].confidence);
    const counts = engine.status('user', later).knowledge;
    assert.equal(counts.dormant, 1);
    assert.equal(counts.total, 1);
  } finally {
    cleanup();
  }
});

test('archiving a person keeps knowledge; removing the card only orphans it', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '用户说了自己的偏好', delta: 1, now });
    engine.learnKnowledge({
      personId: 'user',
      text: '用户喜欢先看结论',
      scope: 'person',
      kind: 'preference',
      sourceEventId: 'log_owner_1',
      now,
    });
    engine.state.persons.user.state = 'archived';
    engine.save();
    const archived = engine.knowledgeList({ personId: 'user', now });
    assert.equal(archived.length, 1);
    assert.equal(archived[0].ownerState, 'archived');
    delete engine.state.persons.user;
    engine.save();
    const orphaned = engine.knowledgeList({ personId: 'user', now });
    assert.equal(orphaned.length, 0);
    assert.equal(engine.status('user', now).knowledge.orphaned, 1);
    const reloaded = new AffinityEngine({ store: engine.store, options: { defaultPerson: 'user', personDecayPerDay: 0 } });
    assert.equal(reloaded.state.knowledge[0].status, 'orphaned');
  } finally {
    cleanup();
  }
});

test('auto recall can apply matching project knowledge', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '用户问背景上限', delta: 1, now });
    engine.learnKnowledge({
      text: '背景记忆每天最多加 10 分',
      scope: 'project',
      project: 'affinity-memory',
      kind: 'rule',
      topic: '背景记忆',
      sourceEventId: 'log_auto_1',
      now,
    });
    const out = engine.autoRecall({ personId: 'user', text: '背景记忆每天上限是多少', now: now + 1000 });
    // 知识行带相关性标注，形如 [知识·相关0.38]。
    assert.match(out, /\[知识·相关/);
    assert.match(out, /10 分/);
  } finally {
    cleanup();
  }
});

test('knowledge goes stale when every source memory is gone', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const event = engine.observe({ summary: '用户明确说不喜欢临时改计划', delta: 3, now });
    engine.learnKnowledge({
      personId: 'user',
      text: '用户不喜欢临时改计划',
      sourceType: 'event',
      sourceEventId: event.logId,
      sourceMemoryId: event.memoryId,
      now,
    });
    engine.state.memories = engine.state.memories.filter((memory) => memory.id !== event.memoryId);
    const rows = engine.knowledgeList({ personId: 'user', query: '计划' });
    assert.equal(rows.length, 0);
    const counts = engine.status('user').knowledge;
    assert.equal(counts.stale, 1);
    assert.equal(counts.total, 0);
    const reloaded = new AffinityEngine({ store: engine.store, options: { defaultPerson: 'user', personDecayPerDay: 0 } });
    assert.equal(reloaded.state.knowledge[0].status, 'stale');
  } finally {
    cleanup();
  }
});

test('project and person views share knowledge rows', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    engine.observe({ summary: '用户说喜欢先看结论', delta: 1, now });
    engine.learnKnowledge({ personId: 'user', text: '用户喜欢先看结论', scope: 'person', now });
    engine.learnKnowledge({ text: 'P0 必须先做完', scope: 'project', project: 'dsh', now });
    engine.learnKnowledge({ text: '助手是助手的名字', scope: 'general', now });
    const project = engine.worklog({ project: 'dsh', now });
    assert.equal(project.length, 1);
    assert.equal(project[0].scope, 'project');
    const person = engine.knowledgeList({ personId: 'user', now });
    assert.equal(person.length, 3);
    assert.equal(engine.status('user', now).knowledge.total, 3);
  } finally {
    cleanup();
  }
});

test('recall returns matching knowledge without changing affinity', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const event = engine.observe({ summary: '用户要求先做 P0', delta: 1, now });
    engine.learnKnowledge({
      personId: 'user',
      text: '用户要求先完成 P0，再做知识系统',
      scope: 'person',
      sourceEventId: event.logId,
      sourceMemoryId: event.memoryId,
      now,
    });
    const total = engine.state.persons.user.total;
    const recalled = engine.recall({ personId: 'user', query: 'P0 知识系统', now: now + 1000 });
    assert.equal(recalled.knowledge.length, 1);
    assert.match(recalled.knowledge[0].text, /P0/);
    assert.equal(engine.state.persons.user.total, total);
  } finally {
    cleanup();
  }
});

test('state survives a new engine over the same store', () => {
  const { engine, store, cleanup } = fixture();
  try {
    engine.observe({ summary: '一起去看海', delta: 3, now: Date.parse('2026-10-26T10:00:00Z') });
    const reloaded = new AffinityEngine({ store, options: { defaultPerson: 'user', personDecayPerDay: 0 } });
    const status = reloaded.status('user');
    assert.equal(status.totalAffinity, 3);
    assert.equal(status.memories, 1);
    assert.equal(store.loadState().version, 1);
  } finally {
    cleanup();
  }
});

test('recall baseline keeps specific topics ahead of unrelated rows', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const now = Date.parse('2026-10-26T10:00:00Z');
    const background = engine.observe({
      personId: 'user',
      summary: '背景记忆每天最多加 10 分，超出后仍压缩但 delta=0',
      delta: 1,
      eventKey: 'baseline-bg',
      now,
    });
    engine.observe({
      personId: 'user',
      summary: '日志完整性用哈希链和指针校验，旧指针单独标记',
      delta: 1,
      eventKey: 'baseline-log',
      now: now + 1000,
    });
    engine.observe({
      personId: 'user',
      summary: '用户说喜欢先看结论，再看细节',
      delta: 1,
      eventKey: 'baseline-pref',
      now: now + 2000,
    });
    engine.observe({
      personId: 'user',
      summary: '周末一起去海边散步',
      delta: 3,
      eventKey: 'baseline-sea',
      now: now + 3000,
    });
    engine.learnKnowledge({
      personId: 'user',
      text: '背景记忆每天最多加 10 分',
      scope: 'project',
      project: 'affinity-memory',
      kind: 'rule',
      topic: '背景记忆',
      sourceEventId: background.logId,
      sourceMemoryId: background.memoryId,
      now,
    });
    const bg = engine.recall({ personId: 'user', query: '背景记忆每天最多加多少分', topK: 3, now: now + 4000 });
    assert.match(bg.memories.map((row) => row.summary).join('\n'), /背景记忆/);
    assert.ok(bg.knowledge.some((row) => /10 分/u.test(row.text)));
    const log = engine.recall({ personId: 'user', query: '日志完整性怎么检查', topK: 3, now: now + 5000 });
    assert.match(log.memories[0].summary, /日志完整性/);
    const preference = engine.recall({ personId: 'user', query: '我喜欢先看什么', topK: 3, now: now + 6000 });
    assert.match(preference.memories.map((row) => row.summary).join('\n'), /先看结论/);
    const unrelated = engine.recall({ personId: 'user', query: '火星土壤成分', topK: 3, now: now + 7000 });
    assert.equal(unrelated.memories.length, 0);
  } finally {
    cleanup();
  }
});

test('side memories stay separate from affinity, counts, and local recall', () => {
  const { engine, directory, cleanup } = fixture();
  try {
    engine.ensurePerson('user');
    const before = engine.status('user');
    const record = {
      id: 'mem_company_1',
      personId: 'user',
      summary: '她说你只喝不加糖的咖啡，晚上更容易想起旧事',
      headline: '不加糖的咖啡',
      createdAt: '2026-10-30T12:00:00.000Z',
      emotionTags: ['平静'],
      compressedLogIds: ['log_company_only'],
      members: [{ summary: '不该带过来的成员摘要' }],
    };
    const dry = engine.importSideMemories([record], {
      originPersonId: 'twin:demo',
      originBranch: 'company-2026-11-03',
      dryRun: true,
    });
    assert.equal(dry.imported, 1);
    assert.equal(dry.dryRun, true);
    assert.equal(engine.sideMemoryCount('user'), 0);

    const imported = engine.importSideMemories([record, record], {
      originPersonId: 'twin:demo',
      originBranch: 'company-2026-11-03',
      dryRun: false,
      now: Date.parse('2026-11-03T12:00:00.000Z'),
    });
    assert.equal(imported.imported, 1);
    assert.equal(imported.skipped, 1);

    const after = engine.status('user');
    assert.equal(after.totalAffinity, before.totalAffinity);
    assert.equal(after.memories, before.memories);
    assert.equal(after.sideMemories, 1);

    const rows = fs.readFileSync(path.join(directory, 'side_memories.jsonl'), 'utf8').trim().split(/\r?\n/);
    assert.equal(rows.length, 1);
    const stored = JSON.parse(rows[0]);
    assert.equal(stored.read_only, true);
    assert.equal(stored.source_type, 'sister');
    assert.equal(stored.origin_person_id, 'twin:demo');
    assert.equal(stored.compressedLogIds, undefined);
    assert.equal(stored.members, undefined);

    const user = engine.getPerson('user');
    user.total = 200;
    user.tempAffinity = 0;
    const remembered = engine.recall({
      personId: 'user',
      query: '咖啡 不加糖',
      topK: 3,
      now: Date.parse('2026-11-03T12:01:00.000Z'),
    });
    assert.equal(remembered.memories.length, 0);
    assert.equal(remembered.sideMemories.length, 1);
    assert.match(remembered.sideMemories[0].summary, /不加糖的咖啡/);
    assert.equal(remembered.sideMemories[0].affinity_attention, 1.114);
    assert.match(remembered.note, /妹妹/);

    const prompt = engine.autoRecall({
      personId: 'user',
      text: '她说你只喝不加糖的咖啡',
      now: Date.parse('2026-11-03T12:02:00.000Z'),
    });
    assert.match(prompt, /\[侧面·同伴\]/);

    const later = engine.recall({
      personId: 'user',
      query: '咖啡 不加糖',
      topK: 3,
      now: Date.parse('2026-12-03T12:00:00.000Z'),
    });
    assert.equal(later.sideMemories.length, 0);
    assert.equal(engine.listSideMemories('user', 10).length, 1);

    const reopened = new AffinityEngine({
      store: new JsonFileStore(directory),
      options: { defaultPerson: 'user', personDecayPerDay: 0 },
    });
    assert.equal(reopened.sideMemoryCount('user'), 1);
    assert.equal(reopened.status('user').sideMemories, 1);
  } finally {
    cleanup();
  }
});

test('cognition requires evidence, caps confidence, and never changes affinity', () => {
  const { directory, engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-11-03T12:00:00.000Z');
    const event = engine.observe({ summary: '用户说讨论设计前先确认边界，再听方案', delta: 1, now });
    const before = engine.status('user');

    assert.throws(() => engine.setCognition({
      personId: 'user',
      key: 'communication.boundary-first',
      text: '我目前觉得，用户在讨论设计时更希望先确认边界。',
      evidence: [],
      now,
    }), /evidence/u);

    const first = engine.setCognition({
      personId: 'user',
      key: 'communication.boundary-first',
      text: '我目前觉得，用户在讨论设计时更希望先确认边界，再听方案。',
      kind: 'communication',
      confidence: 0.99,
      coverage: 'low',
      evidence: [{ type: 'memory', id: event.memoryId }],
      now,
    });
    assert.equal(first.confidence, 0.75);
    assert.equal(first.affinity_at_synthesis, 1);
    assert.equal(first.counter_evidence.length, 0);
    assert.equal(engine.cognitionCount('user'), 1);
    const after = engine.status('user');
    assert.equal(after.totalAffinity, before.totalAffinity);
    assert.equal(after.memories, before.memories);
    assert.equal(after.cognitions, 1);
    assert.match(engine.contextText('user'), /我目前的理解/);

    assert.throws(() => engine.setCognition({
      personId: 'user',
      key: 'bad.absolute',
      text: '用户本质上就是这种人',
      evidence: [{ type: 'memory', id: event.memoryId }],
      now,
    }), /absolute/u);

    const second = engine.setCognition({
      personId: 'user',
      key: 'communication.boundary-first',
      text: '我目前觉得，用户讨论设计时会更希望先确认边界，再听方案。',
      kind: 'communication',
      confidence: 0.6,
      evidence: [{ type: 'memory', id: event.memoryId }],
      now: now + 1000,
    });
    const active = engine.listCognitions('user');
    assert.equal(active.length, 1);
    assert.equal(active[0].id, second.id);
    const all = engine.listCognitions('user', { includeArchived: true });
    assert.equal(all.length, 2);
    assert.equal(all.find((row) => row.id === first.id).status, 'superseded');

    const recalled = engine.recall({ personId: 'user', query: '讨论设计 边界', topK: 3, now: now + 2000 });
    assert.ok(recalled.cognition.some((row) => row.id === second.id));
    const prompt = engine.autoRecall({ personId: 'user', text: '讨论设计 边界', now: now + 3000 });
    assert.match(prompt, /\[我的理解\]/);

    engine.archiveCognition({ personId: 'user', id: second.id, reason: '测试撤回', now: now + 4000 });
    assert.equal(engine.cognitionCount('user'), 0);
    assert.equal(engine.listCognitions('user').length, 0);
    assert.equal(engine.listCognitions('user', { includeArchived: true }).length, 2);

    const reloaded = new AffinityEngine({
      store: new JsonFileStore(directory),
      options: { defaultPerson: 'user', personDecayPerDay: 0 },
    });
    assert.equal(reloaded.cognitionCount('user'), 0);
    assert.equal(reloaded.listCognitions('user', { includeArchived: true }).length, 2);
  } finally {
    cleanup();
  }
});

test('testimony fades source -> claim -> name and verification only raises confidence', () => {
  const { directory, engine, cleanup } = fixture();
  try {
    const day = 86400000;
    const now = Date.parse('2026-11-04T00:00:00.000Z');
    engine.observe({ summary: '用户先打了个招呼', delta: 0, now });
    const before = engine.status('user', now);
    const testimony = engine.recordTestimony({
      targetName: '小0',
      sourcePersonId: 'user',
      claim: '小0其实是一个很好的人',
      basis: 'impression',
      now,
    });
    assert.equal(testimony.stage, 'full');
    assert.match(testimony.display, /听你说/u);

    const afterRecord = engine.status('user', now);
    assert.equal(afterRecord.totalAffinity, before.totalAffinity);
    assert.equal(afterRecord.memories, before.memories);
    assert.equal(afterRecord.testimonies, 1);

    const stages = [0, 1, 2, 3, 4].map((offset) => engine
      .listTestimonies({ now: now + offset * day })[0]?.stage);
    assert.deepEqual(stages, ['full', 'full', 'claim_only', 'name_only', 'name_vague']);
    assert.match(engine.listTestimonies({ now: now + 2 * day })[0].display, /忘了听谁说的/u);
    assert.match(engine.listTestimonies({ now: now + 3 * day })[0].display, /不认识/u);
    assert.match(engine.listTestimonies({ now: now + 4 * day })[0].display, /好像没听过/u);
    assert.equal(engine.listTestimonies({ now: now + 8 * day }).length, 0);
    assert.equal(engine.listTestimonies({ now: now + 8 * day, includeFaded: true }).length, 1);

    const recalled = engine.recall({ personId: 'user', query: '小0是谁', now: now + day });
    assert.ok(recalled.testimonies.some((row) => row.id === testimony.id));
    const prompt = engine.autoRecall({ personId: 'user', text: '小0是谁', now: now + day });
    assert.match(prompt, /\[听说·未验证\]/u);

    assert.throws(() => engine.verifyTestimony({
      testimonyId: testimony.id,
      verdict: 'supports',
      evidence: [],
      now: now + day,
    }), /memory evidence/u);

    const direct = engine.observe({
      summary: '小0主动帮了用户，没有求回报',
      delta: 1,
      now: now + day,
    });
    const verified = engine.verifyTestimony({
      testimonyId: testimony.id,
      verdict: 'supports',
      evidence: [{ type: 'memory', id: direct.memoryId }],
      now: now + day,
    });
    assert.equal(verified.testimony.status, 'corroborated');
    assert.equal(verified.testimony.confidence, 0.55);
    assert.equal(verified.testimony.evidence.length, 1);

    const reloaded = new AffinityEngine({
      store: new JsonFileStore(directory),
      options: { defaultPerson: 'user', personDecayPerDay: 0 },
    });
    assert.equal(reloaded.listTestimonies({ includeFaded: true }).length, 1);
    assert.equal(reloaded.listTestimonies({ includeFaded: true })[0].status, 'corroborated');
  } finally {
    cleanup();
  }
});

test('target attention and source credibility are bounded and affinity-neutral', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-11-04T00:00:00.000Z');
    const targetHigh = engine.ensurePerson('xiao0');
    const targetLow = engine.ensurePerson('xiao1');
    const sourceHigh = engine.ensurePerson('sourceHigh');
    const sourceLow = engine.ensurePerson('sourceLow');
    targetHigh.total = 200;
    targetHigh.tempAffinity = 0;
    targetLow.total = -200;
    targetLow.tempAffinity = 0;
    sourceHigh.total = 200;
    sourceHigh.tempAffinity = 0;
    sourceLow.total = -200;
    sourceLow.tempAffinity = 0;

    const high = engine.recordTestimony({
      targetName: '小0',
      targetPersonId: 'xiao0',
      sourcePersonId: 'sourceHigh',
      claim: '小0是好人',
      basis: 'impression',
      now,
    });
    const low = engine.recordTestimony({
      targetName: '小1',
      targetPersonId: 'xiao1',
      sourcePersonId: 'sourceLow',
      claim: '小1是好人',
      basis: 'impression',
      now,
    });

    assert.equal(high.attention_weight, 1.114);
    assert.equal(low.attention_weight, 0.886);
    assert.equal(high.source_credibility_weight, 1.086);
    assert.equal(low.source_credibility_weight, 0.914);
    assert.ok(high.confidence > low.confidence);
    assert.equal(high.source_affinity_at_record, 200);
    assert.equal(low.source_affinity_at_record, -200);

    const highRecall = engine.testimonyContext({ query: '好人', targetPersonId: 'xiao0', now });
    const lowRecall = engine.testimonyContext({ query: '好人', targetPersonId: 'xiao1', now });
    assert.ok(highRecall[0].relevance > lowRecall[0].relevance);

    assert.equal(engine.getPerson('sourceHigh').total, 200);
    assert.equal(engine.getPerson('sourceLow').total, -200);
    assert.equal(engine.getPerson('xiao0').total, 200);
    assert.equal(engine.getPerson('xiao1').total, -200);
  } finally {
    cleanup();
  }
});

test('repeated emotion tags saturate distinct events but do not merge them', () => {
  const { engine, cleanup } = fixture();
  try {
    const base = Date.parse('2026-11-04T01:00:00.000Z');
    const results = [];
    for (let index = 0; index < 6; index += 1) {
      results.push(engine.observe({
        personId: 'user',
        summary: `用户第 ${index + 1} 次表达期待`,
        delta: 1,
        emotionTags: ['期待'],
        judgeSource: 'model',
        now: base + index * 60_000,
      }));
    }
    assert.equal(results[0].effectiveDelta, 1);
    assert.equal(results[1].effectiveDelta, 0.9);
    assert.equal(results[2].effectiveDelta, 0.8);
    assert.equal(results[5].effectiveDelta, 0.5);
    assert.equal(results[5].emotionSaturation.count, 5);
    assert.equal(results[5].emotionSaturation.factor, 0.5);
    assert.equal(results[5].emotionSaturation.applied, true);

    const otherTag = engine.observe({
      personId: 'user',
      summary: '用户换了一种情绪，仍然开心',
      delta: 1,
      emotionTags: ['开心'],
      judgeSource: 'model',
      now: base + 10 * 60_000,
    });
    assert.equal(otherTag.effectiveDelta, 0.7);
    assert.equal(otherTag.emotionSaturation.applied, false);
    assert.equal(otherTag.emotionAdaptation.applied, true);
    assert.equal(otherTag.emotionAdaptation.count, 6);
    assert.equal(otherTag.emotionAdaptation.factor, 0.7);

    const later = engine.observe({
      personId: 'user',
      summary: '半小时后再一次表达期待',
      delta: 1,
      emotionTags: ['期待'],
      judgeSource: 'model',
      now: base + 41 * 60_000,
    });
    assert.equal(later.effectiveDelta, 1);
    assert.equal(engine.listMemories('user', 20).filter((item) => item.summary.startsWith('用户第 ')).length, 6);
  } finally {
    cleanup();
  }
});

test('cross-type emotion adaptation is gentler than exact repeat and mirrors negative', () => {
  const { engine, cleanup } = fixture({ personDecayPerDay: 0 });
  try {
    const base = Date.parse('2026-11-04T03:00:00.000Z');
    for (let index = 0; index < 4; index += 1) {
      engine.observe({
        personId: 'user',
        summary: `用户第 ${index + 1} 次期待`,
        delta: 1,
        emotionTags: ['期待'],
        judgeSource: 'model',
        now: base + index * 60_000,
      });
    }
    const differentPositive = engine.observe({
      personId: 'user',
      summary: '用户换成了开心',
      delta: 1,
      emotionTags: ['开心'],
      judgeSource: 'model',
      now: base + 5 * 60_000,
    });
    assert.equal(differentPositive.effectiveDelta, 0.8);
    assert.equal(differentPositive.emotionSaturation.applied, false);
    assert.equal(differentPositive.emotionAdaptation.applied, true);
    assert.equal(differentPositive.emotionAdaptation.count, 4);
    assert.equal(differentPositive.emotionAdaptation.factor, 0.8);

    const differentValence = engine.observe({
      personId: 'other',
      summary: '另一个人这次有点难过',
      delta: -1,
      emotionTags: ['难过'],
      judgeSource: 'model',
      now: base + 6 * 60_000,
    });
    assert.equal(differentValence.effectiveDelta, -1);
    assert.equal(differentValence.emotionAdaptation.applied, false);

    for (let index = 0; index < 4; index += 1) {
      engine.observe({
        personId: 'user',
        summary: `用户第 ${index + 1} 次生气`,
        delta: -1,
        emotionTags: ['生气'],
        judgeSource: 'model',
        now: base + (10 + index) * 60_000,
      });
    }
    const differentNegative = engine.observe({
      personId: 'user',
      summary: '用户换成了委屈',
      delta: -1,
      emotionTags: ['委屈'],
      judgeSource: 'model',
      now: base + 15 * 60_000,
    });
    assert.equal(differentNegative.effectiveDelta, -0.8);
    assert.equal(differentNegative.emotionAdaptation.applied, true);
    assert.equal(differentNegative.emotionAdaptation.count, 4);
    assert.equal(differentNegative.emotionAdaptation.valence, 'negative');
  } finally {
    cleanup();
  }
});

test('saturationCap controls the emotion saturation floor', () => {
  const { engine, cleanup } = fixture({
    saturationStep: 0.2,
    saturationCap: 0.6,
    personDecayPerDay: 0,
  });
  try {
    const base = Date.parse('2026-11-04T02:00:00.000Z');
    const results = [];
    for (let index = 0; index < 4; index += 1) {
      results.push(engine.observe({
        personId: 'user',
        summary: `用户第 ${index + 1} 次有点感动`,
        delta: 5,
        emotionTags: ['感动'],
        judgeSource: 'model',
        now: base + index * 60_000,
      }));
    }
    assert.equal(results[1].effectiveDelta, 4);
    assert.equal(results[2].effectiveDelta, 3);
    assert.equal(results[3].effectiveDelta, 3);
    assert.equal(results[3].emotionSaturation.factor, 0.6);
    const rows = engine.listMemories('user', 10).filter((item) => item.summary.startsWith('用户第 '));
    assert.equal(rows[0].delta, 5);
    assert.equal(rows[0].effective_delta, 3);
    assert.equal(rows[0].emotion_saturation_applied, true);
    assert.equal(rows[0].emotion_saturation_factor, 0.6);
    const recalled = engine.recall({ personId: 'user', query: '感动', now: base + 4 * 60_000 });
    assert.ok(recalled.memories.some((item) => item.effective_delta === 3 && item.emotion_saturation_applied));
  } finally {
    cleanup();
  }
});

test('verified testimony can boost a linked cognition without adding affinity', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-11-04T00:00:00.000Z');
    const first = engine.observe({ summary: '用户先确认边界再讨论方案', delta: 1, now });
    const testimony = engine.recordTestimony({
      targetName: '用户',
      targetPersonId: 'user',
      sourcePersonId: 'user',
      claim: '用户是一个很重视边界的人',
      basis: 'impression',
      linkedCognitionKey: 'communication.boundary-first',
      now,
    });
    const cognition = engine.setCognition({
      personId: 'user',
      key: 'communication.boundary-first',
      text: '我目前觉得，用户讨论前更希望先确认边界。',
      kind: 'communication',
      confidence: 0.55,
      evidence: [{ type: 'memory', id: first.memoryId }],
      now,
    });
    const before = engine.status('user');
    const second = engine.observe({ summary: '用户再次先确认边界，然后才说方案', delta: 1, now: now + 1000 });
    const verified = engine.verifyTestimony({
      testimonyId: testimony.id,
      verdict: 'supports',
      evidence: [{ type: 'memory', id: second.memoryId }],
      linkedCognitionKey: cognition.key,
      now: now + 1000,
    });
    assert.equal(verified.testimony.status, 'corroborated');
    assert.equal(verified.cognition_boost.key, cognition.key);
    assert.ok(verified.cognition_boost.confidence > cognition.confidence);
    const active = engine.listCognitions('user').find((row) => row.key === cognition.key);
    assert.ok(active.confidence > cognition.confidence);
    assert.ok(active.evidence.some((item) => item.type === 'testimony' && item.id === testimony.id));
    assert.equal(engine.status('user').totalAffinity, before.totalAffinity + 1);
  } finally {
    cleanup();
  }
});

test('context text stays compact and names the person', () => {
  const { engine, cleanup } = fixture();
  try {
    const text = engine.contextText('user');
    assert.ok(text.includes('好感度'));
    assert.ok(text.includes('user'));
    assert.ok(text.length < 700);
  } finally {
    cleanup();
  }
});

test('person card can be renamed and archived without deleting memories', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    engine.ensurePerson('user');
    engine.setPersonCard('user', { displayName: '旧名字', relation: '朋友' }, now);
    const renamed = engine.renamePersonCard('user', '新名字', now + 1000);
    assert.equal(renamed.displayName, '新名字');
    const event = engine.observe({ summary: '一起去看海', delta: 3, eventKey: 'card-1', now });
    const archived = engine.archivePersonCard('user', { reason: 'test', now: now + 2000 });
    assert.equal(archived.state, 'archived');
    assert.equal(engine.getPerson('user').state, 'archived');
    assert.ok(engine.listMemories('user', 10).some((row) => row.id === event.memoryId));
  } finally {
    cleanup();
  }
});

test('session links are one-way metadata and can be removed', () => {
  const { engine, directory, cleanup } = fixture();
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    const links = engine.linkSession('session-a', 'session-b', { label: '接续', now });
    assert.equal(links.length, 1);
    assert.equal(links[0].sessionId, 'session-b');
    assert.equal(links[0].label, '接续');
    assert.equal(engine.listSessionLinks('session-b').length, 0);
    const reloaded = new AffinityEngine({
      store: new JsonFileStore(directory),
      options: { defaultPerson: 'user', personDecayPerDay: 0 },
    });
    assert.equal(reloaded.listSessionLinks('session-a').length, 1);
    assert.equal(engine.unlinkSession('session-a', 'session-b').length, 0);
    assert.throws(() => engine.linkSession('session-a', 'session-a'), /itself/u);
  } finally {
    cleanup();
  }
});

test('catchphrase dual window separates current habit from long pattern', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    for (let index = 0; index < 3; index += 1) {
      engine.noteUserMessage({
        personId: 'user',
        text: `今天又去海边跑步了，跑步真的舒服 ${index}`,
        sessionId: 's',
        seq: index,
        messageId: `phrase-${index}`,
        now: now + index * 60_000,
      });
    }
    const rows = engine.catchphraseList('user', { now: now + 4 * 60_000 });
    const running = rows.find((row) => row.tag.includes('跑步'));
    assert.ok(running, JSON.stringify(rows));
    assert.ok(running.shortCount >= 2);
    assert.ok(running.longCount >= 2);
    assert.equal(running.dualWindow, true);
  } finally {
    cleanup();
  }
});

test('legacy background migration is dry-runnable and keeps audit rows', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    engine.ensurePerson('user');
    const make = (index) => ({
      id: `bg_old_${index}`,
      personId: 'user',
      sourceType: 'background',
      memoryType: 'background_compression',
      summary: `旧背景 ${index}`,
      delta: 0,
      effectiveDelta: 0,
      qualityScore: 1,
      basePriority: 1,
      interactionCount: 2,
      weeklyEligible: true,
      periodKey: '2026-11-05',
      createdAt: `2026-11-05T0${index}:00:00.000Z`,
      timeSpanStart: `2026-11-05T0${index}:00:00.000Z`,
      timeSpanEnd: `2026-11-05T0${index}:30:00.000Z`,
      members: [{ id: `member-${index}`, summary: `旧背景成员 ${index}` }],
      compressedLogIds: [`log-${index}`],
      emotionTags: ['背景'],
    });
    engine.state.memories.push(make(1), make(2));
    const before = engine.getPerson('user').total;
    const dry = engine.migrateLegacyBackground({ dryRun: true, now });
    assert.equal(dry.groups, 1);
    assert.equal(dry.sourceRows, 2);
    assert.equal(engine.state.memories.filter((row) => row.migrationState === 'source').length, 0);
    const applied = engine.migrateLegacyBackground({ now });
    assert.equal(applied.groups, 1);
    const migrated = engine.state.memories.filter((row) => row.migrationState === 'source');
    assert.equal(migrated.length, 2);
    assert.ok(migrated.every((row) => row.memoryStatus === 'migrated'));
    const merged = engine.state.memories.find((row) => row.migrationState === 'substantive');
    assert.ok(merged);
    assert.equal(merged.delta, 0);
    assert.equal(merged.memberCount, 2);
    assert.equal(engine.getPerson('user').total, before);
    assert.equal(engine.listMemories('user', 20).some((row) => row.id === merged.id), true);
  } finally {
    cleanup();
  }
});

test('event clustering is a view and does not merge originals', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    const first = engine.observe({ summary: '一起在海边看海，风很大', delta: 3, eventKey: 'cluster-1', now });
    const second = engine.observe({ summary: '一起在海边看海，捡了贝壳', delta: 3, eventKey: 'cluster-2', now: now + 3_600_000 });
    const clusters = engine.clusterEvents('user', { now });
    assert.equal(clusters.length, 1);
    assert.deepEqual(clusters[0].memoryIds.sort(), [first.memoryId, second.memoryId].sort());
    assert.equal(engine.state.memories.filter((row) => row.personId === 'user').length, 2);
  } finally {
    cleanup();
  }
});

test('IDF puts a rare query term ahead of a common one', () => {
  const { engine, cleanup } = fixture({ idfEnabled: true });
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    for (let index = 0; index < 5; index += 1) {
      engine.observe({ summary: `今天一起吃饭 ${index}`, delta: 1, eventKey: `idf-common-${index}`, now: now + index * 1000 });
    }
    engine.observe({ summary: '一起看量子物理纪录片', delta: 1, eventKey: 'idf-rare', now: now + 6000 });
    const result = engine.recall({ personId: 'user', query: '量子', topK: 3, now: now + 7000 });
    assert.match(result.memories[0].summary, /量子/u);
    assert.ok(result.memories[0].idf_factor >= 1);
  } finally {
    cleanup();
  }
});

test('spacing effect stores stability after a recall', () => {
  const { engine, cleanup } = fixture();
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    engine.observe({ summary: '一起看海', delta: 3, eventKey: 'spacing-1', now });
    engine.recall({ personId: 'user', query: '看海', now: now + 1000 });
    const memory = engine.state.memories[0];
    assert.ok(memory.stabilityDays > 1);
    const person = engine.getPerson('user');
    const later = engine._effectivePriority(memory, person, now + 30 * 86_400_000);
    assert.ok(later > 0);
  } finally {
    cleanup();
  }
});

test('temporary importance is actually cleared after the idle window', () => {
  const { engine, cleanup } = fixture({ tempImportanceClearHours: 24 });
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    const event = engine.observe({ summary: '一起看海', delta: 3, eventKey: 'clear-1', now });
    const memory = engine.state.memories.find((row) => row.id === event.memoryId);
    memory.tempImportance = 5;
    memory.lastRecalledAt = new Date(now - 25 * 3_600_000).toISOString();
    engine.status('user', now);
    assert.equal(memory.tempImportance, 0);
  } finally {
    cleanup();
  }
});

test('cognition guard caps a single-evidence relationship cognition', () => {
  const { engine, cleanup } = fixture({ cognitionGuardEnabled: true });
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    const event = engine.observe({ summary: '用户先确认边界再讨论方案', delta: 1, eventKey: 'guard-1', now });
    const row = engine.setCognition({
      personId: 'user',
      key: 'relationship.overview',
      text: '我目前觉得，用户讨论方案时更希望先确认边界。',
      confidence: 0.7,
      evidence: [{ type: 'memory', id: event.memoryId }],
      now,
    });
    assert.equal(row.confidence, 0.45);
    assert.equal(row.contamination_guarded, true);
  } finally {
    cleanup();
  }
});

test('cyber death moves a long-idle person to fading and revives on contact', () => {
  const { engine, cleanup } = fixture({ cyberDeathEnabled: true, cyberHalfLifeDays: 75 });
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    const person = engine.ensurePerson('user');
    person.lastEventAt = new Date(now - 200 * 86_400_000).toISOString();
    person.updatedAt = person.lastEventAt;
    person.lastDecayAt = new Date(now - 1 * 86_400_000).toISOString();
    const status = engine.status('user', now);
    assert.equal(status.state, 'fading');
    engine.observe({ summary: '又见面了', delta: 1, eventKey: 'revive-1', now: now + 1000 });
    assert.equal(engine.getPerson('user').state, 'active');
  } finally {
    cleanup();
  }
});

test('a stronger relationship gets a longer cyber-death half-life', () => {
  const { engine, cleanup } = fixture({ cyberDeathEnabled: true, cyberHalfLifeDays: 75 });
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    const stale = new Date(now - 200 * 86_400_000).toISOString();
    const weak = engine.ensurePerson('weak');
    weak.lastEventAt = stale;
    weak.updatedAt = stale;
    weak.lastDecayAt = new Date(now - 86_400_000).toISOString();

    const strong = engine.ensurePerson('strong');
    strong.affinityEvent = 112;
    strong.total = 112;
    strong.eventCount = 56;
    strong.lastEventAt = stale;
    strong.updatedAt = stale;
    strong.lastDecayAt = new Date(now - 86_400_000).toISOString();

    assert.equal(engine.status('weak', now).state, 'fading');
    assert.equal(engine.status('strong', now).state, 'active');
  } finally {
    cleanup();
  }
});

test('idle time blurs layers and recall count, then clarity recovers one step at a time', () => {
  const { engine, cleanup } = fixture({
    idleBlurEnabled: true,
    idleBlurStartDays: 14,
    idleBlurDeepDays: 90,
    idleBlurMinClarity: 0.3,
    idleBlurRecoveryStep: 0.12,
  });
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    for (let index = 0; index < 6; index += 1) {
      engine.observe({
        summary: `灯塔约定第${index + 1}次`,
        detail: `灯塔约定细节目击：第${index + 1}次一起确认了边界`,
        delta: 5,
        importance: 5,
        eventKey: `idle-blur-${index}`,
        now: now - (index + 1) * 86_400_000,
      });
    }
    const fresh = engine.recall({ personId: 'user', query: '灯塔约定', topK: 5, now });
    assert.equal(fresh.memories.length, 5);
    assert.ok(fresh.memories.every((memory) => memory.blurred === false));

    const person = engine.getPerson('user');
    person.lastContactAt = new Date(now - 100 * 86_400_000).toISOString();
    person.memoryClarity = 1;
    const blurred = engine.recall({ personId: 'user', query: '灯塔约定', topK: 5, now });
    assert.equal(blurred.memories.length, 3);
    assert.ok(blurred.memories.some((memory) => memory.blurred === true));
    assert.ok(blurred.memories.every((memory) => memory.layer === 'L2' || memory.layer === 'L3'));

    engine.noteUserMessage({ text: '灯塔约定还在吗', messageId: 'blur-return-1', seq: 1, now: now + 1000 });
    const afterFirst = engine.getPerson('user').memoryClarity;
    assert.ok(afterFirst > 0.3 && afterFirst < 1);
    const firstRecall = engine.recall({ personId: 'user', query: '灯塔约定', topK: 5, now: now + 1000 });
    assert.ok(firstRecall.memories.some((memory) => memory.blurred === true));

    for (let index = 2; index <= 6; index += 1) {
      engine.noteUserMessage({
        text: '灯塔约定还在吗',
        messageId: `blur-return-${index}`,
        seq: index,
        now: now + index * 1000,
      });
    }
    assert.equal(engine.getPerson('user').memoryClarity, 1);
    const recovered = engine.recall({ personId: 'user', query: '灯塔约定', topK: 5, now: now + 7000 });
    assert.equal(recovered.memories.length, 5);
    assert.ok(recovered.memories.every((memory) => memory.blurred === false));
  } finally {
    cleanup();
  }
});

test('the title layer shows a short headline, not a tag pile', () => {
  const { engine, cleanup } = fixture({
    idleBlurEnabled: true,
    idleBlurStartDays: 14,
    idleBlurDeepDays: 120,
  });
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    engine.observe({
      summary: '用户说了一句普通的话，关于今天下午的安排',
      delta: 0,
      eventKey: 'title-layer-zero',
      now: now - 86_400_000,
    });
    const person = engine.getPerson('user');
    person.lastContactAt = new Date(now - 120 * 86_400_000).toISOString();
    person.lastEventAt = person.lastContactAt;
    person.memoryClarity = 1;
    const result = engine.recall({ personId: 'user', query: '今天下午的安排', topK: 5, now });
    const title = result.memories.find((memory) => memory.layer === 'L3');
    assert.ok(title, 'expected at least one title-layer result');
    assert.equal(title.text, title.headline);
    assert.equal(title.detail, title.headline);
    assert.equal(title.text.includes(' / '), false);
  } finally {
    cleanup();
  }
});

test('cognition is displayed more vaguely when a person has been idle', () => {
  const { engine, cleanup } = fixture({
    idleBlurEnabled: true,
    idleBlurStartDays: 14,
    idleBlurDeepDays: 90,
    idleBlurMinClarity: 0.3,
  });
  try {
    const now = Date.parse('2026-11-06T10:00:00Z');
    const event = engine.observe({
      summary: '用户说讨论设计前先确认边界，再听方案',
      delta: 1,
      eventKey: 'idle-cognition',
      now: now - 86_400_000,
    });
    engine.setCognition({
      personId: 'user',
      key: 'communication.boundary-first',
      text: '我目前觉得，用户在讨论设计时更希望先确认边界，再听方案，并且不喜欢被直接推着走。',
      kind: 'communication',
      confidence: 0.72,
      coverage: 'medium',
      evidence: [{ type: 'memory', id: event.memoryId }],
      now,
    });
    const person = engine.getPerson('user');
    person.lastContactAt = new Date(now - 100 * 86_400_000).toISOString();
    person.memoryClarity = 1;

    const blurred = engine.cognitionContext('user', { now });
    assert.equal(blurred.length, 1);
    // 闲置只会压低置信度，不再把整段话截掉一半——截了反而看得见开头看不见后半句。
    assert.ok(blurred[0].confidence < 0.72);
    assert.equal(blurred[0].memory_clarity, 0.3);
    assert.doesNotMatch(String(blurred[0].text), /…$/u);

    const profile = engine.profileView('user', { now });
    assert.equal(profile.memoryClarity, 0.3);
  } finally {
    cleanup();
  }
});
