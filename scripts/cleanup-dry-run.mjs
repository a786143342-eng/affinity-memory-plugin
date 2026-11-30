#!/usr/bin/env node
/**
 * Read-only cleanup dry-run.
 *
 * Usage:
 *   node scripts/cleanup-dry-run.mjs <state.json> [report.md]
 *
 * This script never writes state.json or event_log.jsonl. It only reads the
 * state and writes a Markdown report (default: alongside the state file).
 */
import fs from 'node:fs';
import path from 'node:path';

const statePath = process.argv[2];
if (!statePath) {
  console.error('usage: node scripts/cleanup-dry-run.mjs <state.json> [report.md]');
  process.exit(2);
}
const reportPath = process.argv[3] ?? path.join(path.dirname(statePath), 'cleanup-dry-run.md');
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const memories = Array.isArray(state.memories) ? state.memories : [];
const byId = new Map(memories.map((memory) => [memory.id, memory]));

const RECALL_WEIGHT = { positive: 1, negative: 1, zero: 0.3 };
const MACHINE_TAG = /^(?:名词|动词|形容词|副词|介词|专有名词|数词|量词|代词|助词|连词|叹词|拟声词):/u;
const SUSPICIOUS_TAGS = new Set(['户询', '户问', '判零', '地判', '零这', '户问']);

function zeroLike(memory) {
  if (!memory) return true;
  return Boolean(memory.zeroEvent
    || memory.maxUnlockLayer === 'L2'
    || memory.memoryType === 'period_day'
    || memory.memoryType === 'background_compression'
    || Number(memory.delta ?? 0) === 0);
}

function kindOf(sourceId) {
  const source = byId.get(sourceId);
  if (zeroLike(source)) return 'zero';
  const delta = Number(source?.delta ?? 0);
  return delta < 0 ? 'negative' : 'positive';
}

function fmt(value) {
  return value == null ? '—' : String(value);
}

function dayOf(value) {
  const text = String(value ?? '');
  const match = text.match(/\d{4}-\d{2}-\d{2}/u);
  return match ? match[0] : 'unknown';
}

const recallRows = memories.filter((memory) => memory.memoryType === 'period_recall');
const groups = new Map();
for (const row of recallRows) {
  const day = row.periodKey ?? dayOf(row.createdAt);
  const personId = row.personId ?? 'user';
  const groupKey = `${day}\u0000${personId}`;
  if (!groups.has(groupKey)) {
    groups.set(groupKey, { day, personId, oldRows: [], members: new Map() });
  }
  const group = groups.get(groupKey);
  group.oldRows.push(row);

  const rawMembers = Array.isArray(row.members) && row.members.length > 0
    ? row.members
    : [{
      sourceMemoryId: row.recallRef ?? `row:${row.id}`,
      summary: row.summary,
      count: row.interactionCount ?? 1,
      firstAt: row.timeSpanStart ?? row.createdAt,
      lastAt: row.timeSpanEnd ?? row.createdAt,
    }];
  for (const raw of rawMembers) {
    const sourceId = String(raw.sourceMemoryId ?? raw.id ?? `row:${row.id}`);
    const previous = group.members.get(sourceId) ?? {
      sourceId,
      summary: '',
      count: 0,
      firstAt: null,
      lastAt: null,
      oldRowIds: new Set(),
    };
    const source = byId.get(sourceId);
    previous.count += Math.max(1, Number(raw.count ?? 1) || 1);
    previous.summary = previous.summary
      || String(source?.summary ?? '').trim()
      || String(raw.summary ?? '').trim()
      || '（无摘要）';
    previous.firstAt = previous.firstAt ?? raw.firstAt ?? row.createdAt ?? null;
    previous.lastAt = raw.lastAt ?? row.lastAt ?? previous.lastAt ?? null;
    previous.oldRowIds.add(row.id);
    group.members.set(sourceId, previous);
  }
}

function groupSummary(group) {
  const members = [...group.members.values()];
  const counts = { positive: 0, negative: 0, zero: 0 };
  for (const member of members) counts[kindOf(member.sourceId)] += 1;
  const totalCount = members.reduce((sum, member) => sum + member.count, 0);
  const weighted = counts.positive * RECALL_WEIGHT.positive
    + counts.negative * RECALL_WEIGHT.negative
    + counts.zero * RECALL_WEIGHT.zero;
  const quality = members.length > 0 ? Number((weighted / members.length).toFixed(3)) : 0;
  return { members, counts, totalCount, quality };
}

const lines = [];
lines.push('# 旧数据清理 dry-run');
lines.push('');
lines.push(`- 读取：\`${statePath}\``);
lines.push(`- 生成：${new Date().toISOString()}`);
lines.push('- 写入：无。此报告是只读推演，没有改 `state.json` 或 `event_log.jsonl`。');
lines.push('');

lines.push('## A. 旧回忆：26 条 → 按天合并');
lines.push('');
lines.push('| 逻辑日 | 旧条数 | 合并后来源数 | 总回忆次数 | 正 | 负 | 0事件 | 预计质量 |');
lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
const groupList = [...groups.values()].sort((a, b) => a.day.localeCompare(b.day));
for (const group of groupList) {
  const result = groupSummary(group);
  lines.push(`| ${group.day} | ${group.oldRows.length} | ${result.members.length} | ${result.totalCount} | ${result.counts.positive} | ${result.counts.negative} | ${result.counts.zero} | ${result.quality.toFixed(2)} |`);
}
lines.push('');
lines.push(`合计：**${recallRows.length} 条旧记录 → ${groupList.length} 条日记录**。`);
lines.push('');

lines.push('### 逐日明细');
lines.push('');
for (const group of groupList) {
  const result = groupSummary(group);
  const composition = `正 ${result.counts.positive} / 负 ${result.counts.negative} / 0事件 ${result.counts.zero}，质量 ${result.quality.toFixed(2)}`;
  lines.push(`#### ${group.day}`);
  lines.push('');
  lines.push(`预计摘要：\`${group.day}：回忆了 ${result.members.length} 条记忆，共 ${result.totalCount} 次（${composition}）\``);
  lines.push('');
  lines.push('| 来源记忆 | 类型 | 内容分类 | 次数 | 摘要 |');
  lines.push('|---|---|---|---:|---|');
  for (const member of result.members) {
    const source = byId.get(member.sourceId);
    lines.push(`| \`${member.sourceId}\` | ${fmt(source?.memoryType ?? 'missing')} | ${kindOf(member.sourceId)} | ${member.count} | ${String(member.summary).replace(/\|/gu, '\\|').slice(0, 100)} |`);
  }
  lines.push('');
}

const backgrounds = memories.filter((memory) => memory.memoryType === 'background_compression');
const periodDays = memories.filter((memory) => memory.memoryType === 'period_day');
const backgroundBuckets = {
  legacyBatch: [],
  dayKeyed: [],
  crossDayBatch: [],
  missingKey: [],
};
for (const memory of backgrounds) {
  if (memory.periodKey) {
    backgroundBuckets.dayKeyed.push(memory);
    continue;
  }
  const start = dayOf(memory.timeSpanStart);
  const end = dayOf(memory.timeSpanEnd);
  if (start === 'unknown' || end === 'unknown') backgroundBuckets.missingKey.push(memory);
  else if (start !== end) backgroundBuckets.crossDayBatch.push(memory);
  else backgroundBuckets.legacyBatch.push(memory);
}

lines.push('## B. 旧背景');
lines.push('');
lines.push('| 类别 | 条数 | 说明 |');
lines.push('|---|---:|---|');
lines.push(`| \`background_compression\` 单日旧批次 | ${backgroundBuckets.legacyBatch.length} | 有日期跨度，但无 \`periodKey\`；旧“10 次一批” |`);
lines.push(`| \`background_compression\` 跨日批次 | ${backgroundBuckets.crossDayBatch.length} | 起止跨天；不能无损归到单日 |`);
lines.push(`| \`background_compression\` 已有日键 | ${backgroundBuckets.dayKeyed.length} | 已有 \`periodKey\`，但字段可能不全 |`);
lines.push(`| \`background_compression\` 缺日期 | ${backgroundBuckets.missingKey.length} | 无法定位到日 |`);
lines.push(`| \`period_day\` | ${periodDays.length} | 已是日记录；老字段可能缺 \`qualityScore/coverage/sourceCount\` |`);
lines.push('');
lines.push('结论：旧 `background_compression` 不硬造日记录；建议标 `legacy`，保留时间跨度和原始成员数。`period_day` 只补缺失元数据，不重算历史质量。');
lines.push('');

const machineTags = new Map();
const suspiciousTags = new Map();
const touchedByMachine = new Set();
const touchedBySuspicious = new Set();
const allEmotionTags = new Map();
for (const memory of memories) {
  const tags = new Set([
    ...(Array.isArray(memory.emotionTags) ? memory.emotionTags : []),
    ...String(memory.layers?.L3 ?? '').split(' / '),
  ].map((tag) => String(tag).trim()).filter(Boolean));
  for (const tag of tags) {
    allEmotionTags.set(tag, (allEmotionTags.get(tag) ?? 0) + 1);
    if (MACHINE_TAG.test(tag)) {
      machineTags.set(tag, (machineTags.get(tag) ?? 0) + 1);
      touchedByMachine.add(memory.id);
    }
    if (SUSPICIOUS_TAGS.has(tag)) {
      suspiciousTags.set(tag, (suspiciousTags.get(tag) ?? 0) + 1);
      touchedBySuspicious.add(memory.id);
    }
  }
}

lines.push('## C. 旧标签');
lines.push('');
lines.push(`- 词性标签：**${machineTags.size} 种，影响 ${touchedByMachine.size} 条记忆**；`);
lines.push(`- 截断/可疑标签：**${suspiciousTags.size} 种，影响 ${touchedBySuspicious.size} 条记忆**；`);
lines.push('');
lines.push('### 词性标签 Top');
lines.push('');
lines.push('| 标签 | 次数 |');
lines.push('|---|---:|');
for (const [tag, count] of [...machineTags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
  lines.push(`| \`${tag}\` | ${count} |`);
}
if (suspiciousTags.size > 0) {
  lines.push('');
  lines.push('### 截断/可疑标签');
  lines.push('');
  lines.push('| 标签 | 次数 |');
  lines.push('|---|---:|');
  for (const [tag, count] of [...suspiciousTags.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`| \`${tag}\` | ${count} |`);
  }
}
lines.push('');
lines.push('清洗建议：先只过滤显示和召回标签，保留真实情绪标签（开心/感动/信任/被认可/期待/0事件/回忆）；不直接改历史 state。');
lines.push('');

lines.push('## D. 建议的写入方案（等你确认）');
lines.push('');
lines.push('1. 备份 `state.json` 与 `event_log.jsonl`；');
lines.push('2. 生成 5 条新的 `period_recall` 合并记录，旧 26 条只加 `legacyOf` 标记，不删除；');
lines.push('3. 旧背景只加 `legacy` 标记，不按天重算；');
lines.push('4. 标签清洗先做显示过滤，确认效果后再决定是否改 state；');
lines.push('5. 写完后重跑完整性检查和 122 个测试。');
lines.push('');

fs.mkdirSync(path.dirname(reportPath), { recursive: true });
fs.writeFileSync(reportPath, `${lines.join('\n')}\n`, 'utf8');
console.log(`dry-run report: ${reportPath}`);
console.log(`recall rows: ${recallRows.length}; day groups: ${groupList.length}; backgrounds: ${backgrounds.length}; period_days: ${periodDays.length}; machine tags: ${machineTags.size}; suspicious tags: ${suspiciousTags.size}`);
