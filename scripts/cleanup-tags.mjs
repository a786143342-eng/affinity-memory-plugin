#!/usr/bin/env node
/**
 * Remove machine-generated part-of-speech tags from stored memories.
 *
 * Dry-run (default):
 *   node scripts/cleanup-tags.mjs <state.json>
 * Apply (writes a backup first):
 *   node scripts/cleanup-tags.mjs <state.json> --apply
 *
 * Only tag fields are touched: emotionTags, emotionSaturationTags,
 * layers.L3 and layers.layerTags. Summaries, deltas, counts and the event log
 * are never changed.
 */
import fs from 'node:fs';

const statePath = process.argv[2];
if (!statePath) {
  console.error('usage: node scripts/cleanup-tags.mjs <state.json> [--apply]');
  process.exit(2);
}
const apply = process.argv.includes('--apply');
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const memories = Array.isArray(state.memories) ? state.memories : [];

const MACHINE_TAG = /^(?:名词|动词|形容词|副词|介词|专有名词|数词|量词|代词|助词|连词|叹词|拟声词):/u;
const SUSPICIOUS = new Set(['户询', '户问', '判零', '地判', '零这']);
const CANONICAL_EMOTIONS = [
  '开心', '感动', '喜欢', '安心', '期待', '满足', '骄傲',
  '生气', '难过', '失望', '委屈', '吃醋', '焦虑', '害怕',
  '尴尬', '疲惫', '讨厌', '受伤', '平静',
];
const STRUCTURAL_TAGS = ['平静互动', '零变动', '0事件', '回忆'];
const GENUINE_TAGS = [
  '被认可', '信任', '被信任', '认真', '寒暄', '亲近', '启发',
  '打趣', '被逗乐', 'neutral', '困惑', '关心', '幽默', '支持',
  '认可', '被尊重', '被看见', '温暖',
];
const ALLOWED_EMOTION_TAGS = new Set([
  ...CANONICAL_EMOTIONS,
  ...STRUCTURAL_TAGS,
  ...GENUINE_TAGS,
]);
const isMachineOrSuspicious = (tag) => MACHINE_TAG.test(tag) || SUSPICIOUS.has(tag);
const isJunkEmotionTag = (tag) => isMachineOrSuspicious(tag) || !ALLOWED_EMOTION_TAGS.has(tag);

function cleanTagList(list, predicate) {
  if (!Array.isArray(list)) return { list, removed: 0 };
  const seen = new Set();
  const kept = [];
  let removed = 0;
  for (const raw of list) {
    const tag = String(raw).trim();
    if (!tag) continue;
    if (predicate(tag)) {
      removed += 1;
      continue;
    }
    if (seen.has(tag)) continue;
    seen.add(tag);
    kept.push(tag);
  }
  return { list: kept, removed };
}

const report = {
  memories: memories.length,
  affectedMemories: 0,
  removedEmotionTags: 0,
  removedSaturationTags: 0,
  removedLayerTags: 0,
  removedL3Tokens: 0,
  samples: [],
};

for (const memory of memories) {
  let changed = false;
  const hadEmotionTags = Array.isArray(memory.emotionTags) && memory.emotionTags.length > 0;
  const oldL3 = memory.layers?.L3;

  const emotion = cleanTagList(memory.emotionTags, isJunkEmotionTag);
  if (emotion.removed > 0) {
    memory.emotionTags = emotion.list;
    report.removedEmotionTags += emotion.removed;
    report.removedL3Tokens += String(oldL3 ?? '').split(' / ').filter((part) => isJunkEmotionTag(part.trim())).length;
    changed = true;
  }

  const saturation = cleanTagList(memory.emotionSaturationTags, isJunkEmotionTag);
  if (saturation.removed > 0) {
    memory.emotionSaturationTags = saturation.list;
    report.removedSaturationTags += saturation.removed;
    changed = true;
  }

  const layers = memory.layers;
  if (layers && typeof layers === 'object') {
    if (hadEmotionTags && emotion.removed > 0) {
      const tagLine = (memory.emotionTags ?? []).join(' / ')
        || String(layers.headline ?? memory.summary ?? '');
      layers.L3 = tagLine;
      if (layers.layerTags && typeof layers.layerTags === 'object') {
        const oldL3Tags = Array.isArray(layers.layerTags.L3) ? layers.layerTags.L3 : [];
        layers.layerTags.L3 = (memory.emotionTags ?? []).slice(0, 8);
        report.removedLayerTags += oldL3Tags.filter((tag) => isJunkEmotionTag(String(tag))).length;
        changed = true;
      }
    }
    if (layers.layerTags && typeof layers.layerTags === 'object') {
      for (const key of ['L1', 'L2']) {
        const cleaned = cleanTagList(layers.layerTags[key], isMachineOrSuspicious);
        if (cleaned.removed > 0) {
          layers.layerTags[key] = cleaned.list;
          report.removedLayerTags += cleaned.removed;
          changed = true;
        }
      }
      if (!hadEmotionTags) {
        const cleaned = cleanTagList(layers.layerTags.L3, isMachineOrSuspicious);
        if (cleaned.removed > 0) {
          layers.layerTags.L3 = cleaned.list;
          report.removedLayerTags += cleaned.removed;
          changed = true;
        }
      }
    }
  }

  if (changed) {
    report.affectedMemories += 1;
    if (report.samples.length < 8) {
      report.samples.push({
        id: memory.id,
        type: memory.memoryType ?? null,
        emotionTags: memory.emotionTags ?? [],
        l3: layers?.L3 ?? null,
      });
    }
  }
}

console.log(JSON.stringify(report, null, 2));
if (!apply) {
  console.log('dry-run: no file written; pass --apply to write after backup');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
const backupPath = `${statePath}.bak-tags-${stamp}`;
fs.copyFileSync(statePath, backupPath);
fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
JSON.parse(fs.readFileSync(statePath, 'utf8'));
console.log(`applied: ${statePath}`);
console.log(`backup: ${backupPath}`);
