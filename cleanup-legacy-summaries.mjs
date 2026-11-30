#!/usr/bin/env node
// One-shot cleanup for pre-v0.36 summaries that embedded "主要是日常闲聊".
// The conversation log is never touched; only the derived memory summary is
// rewritten, and the old text is kept in `legacySummary` for audit.
import fs from 'node:fs';
import path from 'node:path';
import { buildMemoryLayers } from './engine.js';

const statePath = process.argv[2];
const apply = process.argv.includes('--apply');
if (!statePath) {
  console.error('usage: node cleanup-legacy-summaries.mjs <state.json> [--apply]');
  process.exit(2);
}

const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const phrase = '主要是日常闲聊';
const changes = [];

for (const memory of state.memories ?? []) {
  const old = String(memory.summary ?? '');
  if (!old.includes(phrase)) continue;
  let next;
  if (memory.memoryType === 'period_recall') {
    next = old.replace(/回忆了「[\s\S]*」\s*(\d+)\s*次/g, '回忆旧背景 $1 次');
    if (next === old) next = old.replaceAll(phrase, '历史零事件');
  } else {
    const colon = old.indexOf('：');
    const prefix = colon >= 0 ? old.slice(0, colon + 1) : '';
    const count = Number(memory.interactionCount)
      || Number((old.match(/(\d+)\s*次/) ?? [])[1])
      || 0;
    next = count > 0
      ? `${prefix}连续 ${count} 次零事件（历史数据，类别未记录）`
      : `${prefix}零事件（历史数据，类别未记录）`;
  }
  if (next === old) continue;
  changes.push({ id: memory.id, type: memory.memoryType, old, next });
  if (!apply) continue;
  memory.legacySummary = old;
  memory.summary = next;
  memory.layers = buildMemoryLayers(next, next, memory.emotionTags ?? []);
}

console.log(JSON.stringify({ statePath, apply, changed: changes.length, changes }, null, 2));
if (!apply || changes.length === 0) process.exit(0);

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backup = `${statePath}.before-summary-clean-${stamp}`;
fs.copyFileSync(statePath, backup);
const temporary = `${statePath}.${process.pid}.tmp`;
fs.writeFileSync(temporary, JSON.stringify(state, null, 2), 'utf8');
fs.renameSync(temporary, statePath);
console.log(JSON.stringify({ backup, wrote: statePath }));
