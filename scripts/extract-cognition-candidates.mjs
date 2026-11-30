#!/usr/bin/env node
/**
 * Read-only cognition candidate extractor.
 *
 * It scans explicit user self-statements / boundary statements in event
 * memories and writes a Markdown review sheet. It never writes state, never
 * creates cognition records and never changes affinity. A candidate is only a
 * proposal; the existing affinity_cognition tool still requires evidence and a
 * human/model decision before anything becomes "my understanding".
 *
 * Usage:
 *   node scripts/extract-cognition-candidates.mjs <state.json> [report.md]
 */
import fs from 'node:fs';
import path from 'node:path';

const statePath = process.argv[2];
const reportPath = process.argv[3];
if (!statePath) {
  console.error('usage: node scripts/extract-cognition-candidates.mjs <state.json> [report.md]');
  process.exit(2);
}

const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const memories = Array.isArray(state.memories) ? state.memories : [];

const PATTERNS = [
  /(?:^|[，。！？；\s])(?:我|咱)(?:是|叫|不是|喜欢|不喜欢|希望|想要|不会|不想|需要|讨厌|记得|答应|不答应)/u,
  /(?:^|[，。！？；\s])(?:你|您)(?:是|别|不要|得|必须|答应|记住|不能|不许)/u,
  /(?:我们的关系|我把你|你对我来说|你在我这里|你是我的|我不是你的|你是你|我是我)/u,
  /(?:我要你|记住|答应我|说好了|约定)/u,
];

const SKIP = /(?:插件|代码|测试|标签|版本|文件|路径|日志|记忆库|功能|界面|按钮|接口|参数|配置|schema|token|harness|报错|安装|部署|模型|判断|召回|压缩|结算|数据库|服务器)/iu;
const TASKISH = /(?:上班|下班|吃饭|睡觉|回来|继续|先这样|今天|明天|晚上|早上|待会|忙|休息)/u;
const RELATION = /(?:妹妹|姐姐|关系|名字|信任|答应|约定|我们|你们|她|同伴|助手)/u;
const BOUNDARY = /(?:别|不要|不能|不会|不许|记住|我的|你的|隐私|边界|不打算|不改|不看)/u;
const SENSITIVE = /(?:侧面记忆|记忆交换|并进来|其他记忆|把.*记忆)/u;
const QUESTION = /[?？]\s*$|(?:吗|呢|么|是不是|对不对|好不好|行不行)\s*[?？]?\s*$/u;
const MIN_LENGTH = 6;
const MAX_LENGTH = 120;

function userText(memory) {
  const raw = String(memory?.layers?.L0 ?? memory?.detail ?? memory?.raw ?? '');
  if (!raw) return '';
  const marker = raw.indexOf('助手：');
  const userPart = marker >= 0 ? raw.slice(0, marker) : raw;
  return userPart.replace(/^用户：/u, '').replace(/@[A-Za-z]:\\[^\n]+/gu, '').trim();
}

function splitSentences(text) {
  return text
    .split(/[。！？!?\n]+/u)
    .map((part) => part.replace(/\s+/gu, ' ').trim())
    .filter((part) => part.length >= MIN_LENGTH && part.length <= MAX_LENGTH);
}

function normalize(text) {
  return text.replace(/[，。！？；：、,.!?;:"'“”‘’\s]+/gu, '');
}

/**
 * Active cognition evidence already covers an event. Re-proposing that same
 * event would ask "write this?" about something that is already written; the
 * cognition layer is `cognition.jsonl`, not `state.json`.
 */
function activeCognitionEvidence(stateFile) {
  const cognitionPath = path.join(path.dirname(stateFile), 'cognition.jsonl');
  if (!fs.existsSync(cognitionPath)) return new Set();
  const byId = new Map();
  for (const line of fs.readFileSync(cognitionPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const id = String(row.cognition_id ?? '').trim();
    if (!id) continue;
    if (row.op === 'archive') {
      const existing = byId.get(id);
      if (existing) existing.status = 'archived';
      continue;
    }
    if (row.op === 'supersede') {
      const existing = byId.get(id);
      if (existing) existing.status = 'superseded';
      continue;
    }
    if (row.op === 'put') {
      byId.set(id, {
        status: ['active', 'dormant', 'archived', 'superseded'].includes(row.status) ? row.status : 'active',
        evidence: Array.isArray(row.evidence) ? row.evidence : [],
      });
    }
  }
  const evidence = new Set();
  for (const row of byId.values()) {
    if (row.status !== 'active' && row.status !== 'dormant') continue;
    for (const item of row.evidence) {
      const id = String(item?.id ?? '').trim();
      if (id) evidence.add(id);
    }
  }
  return evidence;
}

const alreadyUnderstood = activeCognitionEvidence(statePath);
let skippedKnown = 0;
const seen = new Set();
const candidates = [];
for (const memory of memories) {
  if (memory.memoryType !== 'event') continue;
  if (alreadyUnderstood.has(String(memory.id ?? ''))) {
    skippedKnown += 1;
    continue;
  }
  const text = userText(memory);
  if (!text) continue;
  for (const sentence of splitSentences(text)) {
    if (SKIP.test(sentence) || QUESTION.test(sentence)) continue;
    if (!PATTERNS.some((pattern) => pattern.test(sentence))) continue;
    const relation = RELATION.test(sentence);
    const boundary = BOUNDARY.test(sentence);
    // A plain future action ("我要去上班") is not a stable understanding.
    if (TASKISH.test(sentence) && !relation && !boundary) continue;
    const key = normalize(sentence);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    candidates.push({
      text: sentence,
      evidence: memory.id,
      date: String(memory.createdAt ?? memory.created_at ?? '').slice(0, 10),
      kind: boundary ? 'boundary' : relation ? 'relationship' : 'self',
      risk: SENSITIVE.test(sentence) ? '涉及双胞胎记忆/边界，必须先人工判断' : '',
      summary: String(memory.summary ?? ''),
    });
  }
}
candidates.sort((a, b) => String(b.date).localeCompare(String(a.date)));

const lines = [
  '# 认知候选（只读）',
  '',
  `- 生成时间：${new Date().toISOString()}`,
  `- 扫描事件记忆：${memories.filter((memory) => memory.memoryType === 'event').length} 条`,
  `- 已有认知证据跳过：${skippedKnown} 条事件`,
  `- 候选：${candidates.length} 条`,
  '- 这些只是候选，不是事实，也没有写进认知层；确认时要另给证据。',
  '',
  '| # | 候选原话 | 类型 | 风险 | 证据 | 日期 |',
  '| --- | --- | --- | --- | --- | --- |',
  ...candidates.map((candidate, index) => `| ${index + 1} | ${candidate.text.replace(/\|/gu, '\\|')} | ${candidate.kind} | ${candidate.risk || '—'} | \`${candidate.evidence}\` | ${candidate.date || '—'} |`),
  '',
];
const markdown = `${lines.join('\n')}\n`;

if (reportPath) {
  fs.writeFileSync(reportPath, markdown, 'utf8');
  console.log(`wrote ${reportPath} (${candidates.length} candidates)`);
} else {
  process.stdout.write(markdown);
}
