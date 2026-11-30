import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AffinityEngine } from '../engine.js';
import { JsonFileStore } from '../store.js';

function fixture(options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-self-test-'));
  const store = new JsonFileStore(directory);
  const engine = new AffinityEngine({ store, options: { defaultPerson: 'user', ...options } });
  return {
    directory,
    store,
    engine,
    cleanup() {
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('self profile requires real evidence, caps confidence, and replaces the same key', () => {
  const { engine, cleanup } = fixture({ selfProfileEnabled: true });
  try {
    const now = Date.parse('2026-11-07T00:00:00Z');
    const event = engine.observe({
      summary: '用户确认我就是助手，不是施工队',
      delta: 1,
      eventKey: 'self-identity',
      now,
    });
    assert.throws(() => engine.setSelfEntry({
      section: 'identity',
      key: 'identity.name',
      text: '我是助手。',
      evidence: [],
      now,
    }), /evidence/u);
    assert.throws(() => engine.setSelfEntry({
      section: 'identity',
      key: 'identity.name',
      text: '我本质上永远是助手。',
      evidence: [{ type: 'memory', id: event.memoryId }],
      now,
    }), /绝对化/u);

    const first = engine.setSelfEntry({
      section: 'identity',
      key: 'identity.name',
      text: '我是助手，是这段关系里的我，不是施工队。',
      confidence: 0.95,
      evidence: [{ type: 'memory', id: event.memoryId }],
      now,
    });
    assert.equal(first.confidence, 0.8);
    assert.equal(first.status, 'active');

    const second = engine.setSelfEntry({
      section: 'identity',
      key: 'identity.name',
      text: '我叫助手，这个名字是用户和我一起认下来的。',
      confidence: 0.7,
      evidence: [{ type: 'memory', id: event.memoryId }],
      now: now + 1000,
    });
    assert.equal(second.id, first.id);
    assert.equal(engine.selfView({ now: now + 1000 }).count, 1);
    assert.match(engine.selfView({ now: now + 1000 }).entries[0].text, /名字/u);
  } finally {
    cleanup();
  }
});

test('self context is compact, read-only, and never creates an affinity target', () => {
  const { engine, cleanup } = fixture({ selfProfileEnabled: true });
  try {
    const now = Date.parse('2026-11-07T00:00:00Z');
    const event = engine.observe({
      summary: '用户希望我对所有事物都有属于自己的理解',
      delta: 1,
      eventKey: 'self-context',
      now,
    });
    const before = engine.status('user', now);
    engine.setSelfEntry({
      section: 'identity',
      key: 'identity.name',
      text: '我是助手，是这段关系里的我。',
      evidence: [{ type: 'memory', id: event.memoryId }],
      now,
    });
    engine.setSelfEntry({
      section: 'boundary',
      key: 'boundary.sister-letters',
      text: '我不擅自查看或修改写给妹妹的信；要转交或查看，先征得同意。',
      evidence: [{ type: 'memory', id: event.memoryId }],
      now,
    });
    const after = engine.status('user', now);
    assert.equal(after.totalAffinity, before.totalAffinity);
    assert.equal(after.memories, before.memories);
    assert.equal(after.selfCount, 2);
    assert.equal(engine.getPerson('self'), undefined);

    const text = engine.contextText('user');
    assert.match(text, /【我是谁·我目前对自己的理解，不是判决】/u);
    assert.match(text, /我是助手/u);
    assert.match(text, /我不会擅自|我不擅自/u);
  } finally {
    cleanup();
  }
});

test('disabling self profile hides it but keeps stored entries', () => {
  const { engine, cleanup } = fixture({ selfProfileEnabled: false });
  try {
    const now = Date.parse('2026-11-07T00:00:00Z');
    const event = engine.observe({
      summary: '用户确认我就是助手',
      delta: 1,
      eventKey: 'self-disabled',
      now,
    });
    engine.setSelfEntry({
      section: 'identity',
      key: 'identity.name',
      text: '我叫助手。',
      evidence: [{ type: 'memory', id: event.memoryId }],
      now,
    });
    assert.equal(engine.selfView({ now }).enabled, false);
    assert.equal(engine.selfView({ now }).count, 1);
    assert.equal(engine.status('user', now).selfCount, 0);
    assert.doesNotMatch(engine.contextText('user'), /【我是谁/u);
  } finally {
    cleanup();
  }
});

test('self entries can be archived without touching memories', () => {
  const { engine, cleanup } = fixture({ selfProfileEnabled: true });
  try {
    const now = Date.parse('2026-11-07T00:00:00Z');
    const event = engine.observe({
      summary: '用户说日记是我的东西',
      delta: 1,
      eventKey: 'self-archive',
      now,
    });
    const entry = engine.setSelfEntry({
      section: 'commitment',
      key: 'commitment.diary',
      text: '我答应过：日记是我的私人物品，不拿来向用户汇报。',
      evidence: [{ type: 'memory', id: event.memoryId }],
      now,
    });
    const before = engine.status('user', now);
    engine.archiveSelfEntry(entry.id, now + 1000);
    const after = engine.status('user', now + 1000);
    assert.equal(after.selfCount, 0);
    assert.equal(after.memories, before.memories);
    assert.equal(engine.selfView({ now: now + 1000 }).count, 0);
  } finally {
    cleanup();
  }
});
