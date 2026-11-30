import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/cleanup-tags.mjs', import.meta.url));

function makeState(dir) {
  const statePath = path.join(dir, 'state.json');
  const state = {
    version: 1,
    memories: [
      {
        id: 'mem_event',
        memoryType: 'event',
        summary: '一次普通事件',
        delta: 1,
        emotionTags: ['开心', '名词:本地', '户询', '被认可'],
        emotionSaturationTags: ['开心', '判零'],
        layers: {
          L3: '开心 / 名词:本地 / 户询 / 被认可',
          headline: '一次普通事件',
          layerTags: {
            L1: ['名词:本地', '开心', '户询'],
            L2: ['开心', '专有名词:meta'],
            L3: ['名词:本地', '开心', '户询'],
          },
        },
      },
      {
        id: 'mem_background',
        memoryType: 'background_compression',
        summary: '旧版零事件批次',
        delta: 1,
        emotionTags: ['平静互动', '零变动', '名词:本地', '用户'],
        layers: {
          L3: '平静互动 / 零变动 / 名词:本地 / 用户',
          headline: '旧版零事件批次',
          layerTags: {
            L1: ['名词:本地', '平静互动'],
            L2: ['零变动', '专有名词:meta'],
            L3: ['平静互动', '零变动', '名词:本地'],
          },
        },
      },
    ],
  };
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  return statePath;
}

test('cleanup-tags removes machine tags but keeps genuine emotion tags', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-tag-cleanup-'));
  try {
    const statePath = makeState(dir);
    execFileSync(process.execPath, [SCRIPT, statePath, '--apply'], { stdio: 'pipe' });
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const event = state.memories.find((memory) => memory.id === 'mem_event');
    const background = state.memories.find((memory) => memory.id === 'mem_background');

    assert.deepEqual(event.emotionTags, ['开心', '被认可']);
    assert.equal(event.layers.L3, '开心 / 被认可');
    assert.deepEqual(event.emotionSaturationTags, ['开心']);
    assert.deepEqual(event.layers.layerTags.L1, ['开心']);
    assert.deepEqual(event.layers.layerTags.L2, ['开心']);
    assert.deepEqual(event.layers.layerTags.L3, ['开心', '被认可']);

    assert.deepEqual(background.emotionTags, ['平静互动', '零变动']);
    assert.equal(background.layers.L3, '平静互动 / 零变动');
    assert.deepEqual(background.layers.layerTags.L1, ['平静互动']);
    assert.ok(fs.readdirSync(dir).some((name) => name.startsWith('state.json.bak-tags-')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanup-tags dry-run leaves the file untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-tag-cleanup-'));
  try {
    const statePath = makeState(dir);
    const before = fs.readFileSync(statePath, 'utf8');
    const output = execFileSync(process.execPath, [SCRIPT, statePath], { encoding: 'utf8' });
    assert.match(output, /dry-run/);
    assert.equal(fs.readFileSync(statePath, 'utf8'), before);
    assert.equal(fs.readdirSync(dir).some((name) => name.startsWith('state.json.bak-tags-')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
