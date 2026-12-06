import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply, buildCompactionBrief } from '../index.js';

function harness(config) {
  const tools = new Map();
  const contexts = new Map();
  let sessionListener;
  let agentCreated;
  const ctx = {
    logger: { info() {}, warn() {} },
    systemPrompt: {
      context(definition) {
        contexts.set(definition.name, definition);
        return () => contexts.delete(definition.name);
      },
    },
    on(name, listener) {
      if (name === 'session/event') sessionListener = listener;
      if (name === 'agent/created') agentCreated = listener;
      return () => {};
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
    },
    get() {
      return undefined;
    },
    inject() {
      return () => {};
    },
    effect() {
      return () => {};
    },
  };
  apply(ctx, config);
  return {
    tools,
    contexts,
    session: (event) => sessionListener?.({ id: 'session-1' }, event),
    agentCreated: (agent) => agentCreated?.({ agent }),
  };
}

// 会话默认是关着的：要测「开着的会话怎么走」，先把登记表写出来再 apply。
function enableSession(directory, sessionId) {
  fs.writeFileSync(
    path.join(directory, 'sessions.json'),
    JSON.stringify({
      version: 1,
      legacyAdopted: true,
      sessions: { [sessionId]: { enabledAt: new Date().toISOString(), enabled: true } },
    }),
    'utf8',
  );
}

test('post-compaction brief keeps concrete events and drops background buckets', () => {
  const brief = buildCompactionBrief({
    memories: [
      { memory_type: 'period_day', summary: '2026-10-31：连续 51 次零事件（历史数据）', delta: 0 },
      { memory_type: 'background_compression', summary: '与「user」连续 10 次平静互动', delta: 0.35 },
      { memory_type: 'event', summary: '她记得我的生日', delta: 1 },
      { memory_type: 'event', summary: '她修好了音频输出', delta: -1 },
    ],
  });
  assert.match(brief, /她记得我的生日/);
  assert.match(brief, /她修好了音频输出/);
  assert.doesNotMatch(brief, /日常闲聊|平静互动/);
  assert.equal(brief.startsWith('[压缩后记忆提示] '), true);
  assert.equal(buildCompactionBrief({ memories: [] }), '');
});

test('plugin registers fifteen tools and handles a user message', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-plugin-test-'));
  try {
    enableSession(directory, 'session-1');
    const { tools, contexts, session } = harness({
      dataDir: directory,
      defaultPerson: 'user',
      dailyZeroQuota: -1,
      dailyGreetingQuota: -1,
      zeroCooldownMinutes: 0,
      selfProfileEnabled: true,
    });
    // 这条用例全程只有 session-1 一个会话：调用处没带会话身份时补上，
    // 否则每次断言读到的是兜底库，不是这个会话的记忆。
    for (const definition of tools.values()) {
      const original = definition.execute;
      definition.execute = (args, exec) => original(args, exec?.agent ? exec : { agent: { id: 'session-1' } });
    }
    assert.deepEqual([...tools.keys()].sort(), [
      'affinity_background_migrate',
      'affinity_catchphrase',
      'affinity_cognition',
      'affinity_douyin',
      'affinity_memo',
      'affinity_observe',
      'affinity_person_card',
      'affinity_profile',
      'affinity_recall',
      'affinity_self',
      'affinity_session_link',
      'affinity_status',
      'affinity_testimony',
      'meme_kb',
      'meme_wiki',
    ]);
    assert.equal(contexts.size, 0);

    const observe = tools.get('affinity_observe');
    const result = observe.execute({
      summary: '她记得我的生日',
      delta: 5,
      knowledge: [{
        text: '用户重视生日被记住',
        scope: 'person',
        kind: 'preference',
        topic: '生日',
        tags: ['偏好'],
      }],
    }, { agent: { id: 'session-1' } });
    assert.equal(result.totalAffinity, 5);
    assert.equal(result.knowledge.length, 1);
    assert.equal(result.knowledge[0].confidence, 0.55);
    assert.equal(result.knowledge[0].kind, 'preference');
    assert.equal(result.knowledge[0].topic, '生日');

    const cognition = tools.get('affinity_cognition').execute({
      action: 'set',
      person_id: 'user',
      key: 'relationship.birthday',
      text: '我目前觉得，用户很在意生日这种被记住的小事。',
      kind: 'relationship',
      confidence: 0.9,
      coverage: 'low',
      evidence: [{ type: 'memory', id: result.memoryId }],
    }, {});
    assert.equal(cognition.confidence, 0.75);
    assert.equal(cognition.evidence.length, 1);
    assert.equal(tools.get('affinity_cognition').execute({ action: 'list', person_id: 'user' }, {}).length, 1);
    assert.equal(tools.get('affinity_status').execute({}, {}).cognitions, 1);
    assert.equal(tools.get('affinity_status').execute({}, {}).totalAffinity, 5);

    const memo = tools.get('affinity_memo').execute({
      action: 'add',
      person_id: 'user',
      text: '回复只用中文',
      importance: 5,
      memo_kind: 'rule',
    }, {});
    assert.equal(memo.scope, 'person');
    const memoList = tools.get('affinity_memo').execute({ action: 'list', person_id: 'user' }, {});
    assert.equal(Array.isArray(memoList.memos), true);
    assert.equal(memoList.memos.some((item) => item.memoId === memo.memoId), true);
    assert.equal(tools.get('affinity_status').execute({}, {}).memos, 1);
    assert.equal(tools.get('affinity_profile').execute({ person_id: 'user' }, {}).known, true);

    const selfEntry = tools.get('affinity_self').execute({
      action: 'set',
      section: 'identity',
      key: 'identity.name',
      text: '我是助手，是这段关系里的我，不是施工队。',
      confidence: 0.95,
      evidence: [{ type: 'memory', id: result.memoryId }],
    }, {});
    assert.equal(selfEntry.confidence, 0.8);
    assert.equal(tools.get('affinity_self').execute({ action: 'get' }, {}).count, 1);
    assert.equal(tools.get('affinity_status').execute({}, {}).selfCount, 1);

    const testimony = tools.get('affinity_testimony').execute({
      action: 'record',
      target_name: '小0',
      source_person_id: 'user',
      claim: '小0其实是一个很好的人',
      basis: 'impression',
    }, {});
    assert.equal(testimony.stage, 'full');
    assert.match(testimony.display, /听你说/u);
    assert.equal(tools.get('affinity_status').execute({}, {}).testimonies, 1);
    assert.equal(tools.get('affinity_status').execute({}, {}).totalAffinity, 5);
    const testimonyList = tools.get('affinity_testimony').execute({ action: 'list' }, {});
    assert.equal(testimonyList.testimonies.length, 1);

    const card = tools.get('affinity_person_card').execute({
      action: 'set',
      person_id: 'twin:demo',
      name: '同伴',
      relation: '妹妹',
      kind: 'twin-instance',
      branch: 'company-2026-11-03',
      affinity_target: false,
    }, {});
    assert.equal(card.known, true);
    assert.equal(card.displayName, '同伴');
    assert.equal(card.relation, '妹妹');
    assert.equal(card.affinityTarget, false);
    assert.equal(card.totalAffinity, 0);
    assert.equal(tools.get('affinity_status').execute({}, {}).totalAffinity, 5);
    const sisterStatus = tools.get('affinity_status').execute({ person_id: 'twin:demo' }, {});
    assert.equal(sisterStatus.displayName, '同伴');
    assert.equal(sisterStatus.relation, '妹妹');
    assert.equal(sisterStatus.affinityTarget, false);
    assert.ok(sisterStatus.createdAt);

    const renamedSister = tools.get('affinity_person_card').execute({
      action: 'rename',
      person_id: 'twin:demo',
      name: '阿鲸',
    }, {});
    assert.equal(renamedSister.displayName, '阿鲸');
    const linked = tools.get('affinity_session_link').execute({
      action: 'link',
      target_session_id: 'session-2',
      label: '接续',
    }, { agent: { id: 'session-1' } });
    assert.equal(linked.links.length, 1);
    assert.equal(linked.links[0].sessionId, 'session-2');
    assert.equal(tools.get('affinity_session_link').execute({
      action: 'list',
    }, { agent: { id: 'session-1' } }).links.length, 1);

    for (let seq = 1; seq <= 3; seq += 1) {
      session({
        type: 'user/message',
        seq,
        data: {
          role: 'user',
          content: [{ type: 'text', text: '嗯' }],
          source: { kind: 'user' },
        },
      });
    }

    const status = tools.get('affinity_status').execute({}, {});
    assert.equal(status.totalAffinity, 5);
    assert.equal(status.memories, 1);
    assert.equal(status.counts.background, 0);
    assert.equal(status.zeroStreak, 3);
    assert.equal(status.pendingZeroCount, 3);
    assert.equal(status.knowledge.total, 1);

    const rendered = tools.get('affinity_recall').execute({ query: '生日' }, {});
    assert.equal(rendered.memories[0].delta, 5);
    assert.ok(rendered.cognition.some((row) => row.key === 'relationship.birthday'));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('agent-scoped pre-step hook classifies a restored session message', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-plugin-test-'));
  try {
    enableSession(directory, 'restored-session');
    const { tools, agentCreated } = harness({ dataDir: directory, defaultPerson: 'user' });
    const handlers = new Map();
    const agent = {
      id: 'restored-session',
      ctx: {
        on(name, listener) {
          handlers.set(name, listener);
          return () => {};
        },
      },
    };
    agentCreated(agent);
    const preStep = handlers.get('agent/pre-step');
    assert.equal(typeof preStep, 'function');
    let nextCalled = false;
    preStep(
      {
        messages: [
          {
            id: 'message-1',
            role: 'user',
            content: [{ type: 'text', text: '嗯' }],
            source: { kind: 'user' },
          },
        ],
      },
      () => {
        nextCalled = true;
        return Promise.resolve({ kind: 'allow' });
      },
    );
    assert.equal(nextCalled, true);
    const status = tools.get('affinity_status').execute({}, { agent: { id: 'restored-session' } });
    assert.equal(status.zeroStreak, 1);
    assert.equal(status.backgroundGainCap, 10);
    assert.ok(status.backgroundGainToday >= 0);
    assert.equal(status.build, '0.58.1');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('agent-scoped turn-stopping steers while a review is pending', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-plugin-test-'));
  try {
    enableSession(directory, 'restored-session');
    const { tools, agentCreated } = harness({
      dataDir: directory,
      defaultPerson: 'user',
      reviewAttempts: 2,
    });
    const handlers = new Map();
    const steers = [];
    const agent = {
      id: 'restored-session',
      steer(message) {
        steers.push(message);
      },
      ctx: {
        on(name, listener) {
          handlers.set(name, listener);
          return () => {};
        },
      },
    };
    agentCreated(agent);
    // 状态要从这个会话自己的引擎读：空 exec 没有会话身份，读到的是兜底库。
    const statusOf = () => tools.get('affinity_status').execute({}, { agent: { id: 'restored-session' } });
    const preStep = handlers.get('agent/pre-step');
    preStep(
      {
        messages: [
          {
            id: 'message-2',
            role: 'user',
            content: [{ type: 'text', text: '今天出门遇到一只猫' }],
            source: { kind: 'user' },
          },
        ],
      },
      () => Promise.resolve({ kind: 'allow' }),
    );
    assert.equal(statusOf().zeroStreak, 0);
    assert.equal(typeof handlers.get('agent/turn-stopping'), 'function');
    assert.ok(statusOf().pendingReview);
    handlers.get('agent/turn-stopping')();
    assert.equal(statusOf().zeroStreak, 0);
    assert.equal(steers.length, 1);
    handlers.get('agent/turn-stopping')();
    const status = statusOf();
    assert.equal(steers.length, 2);
    assert.equal(status.zeroStreak, 0);
    assert.ok(status.pendingReview);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('self tool stays unregistered unless the feature is enabled', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-plugin-test-'));
  try {
    const { tools } = harness({ dataDir: directory, defaultPerson: 'user' });
    assert.equal(tools.has('affinity_self'), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('relationship card uses the accepted self name', () => {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.match(source, /const SELF_NAME = '助手';/);
  assert.match(source, /`她叫我：\$\{SELF_NAME\}`/);
  assert.doesNotMatch(source, /等她明天取/);
});

test('injected context and non-user messages are ignored', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-plugin-test-'));
  try {
    const { tools, session } = harness({ dataDir: directory, defaultPerson: 'user' });
    session({
      type: 'user/message',
      seq: 1,
      data: { role: 'user', content: [{ type: 'text', text: '嗯' }], source: { kind: 'plugin' } },
    });
    const status = tools.get('affinity_status').execute({}, {});
    assert.equal(status.zeroStreak, 0);
    assert.equal(status.memories, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
