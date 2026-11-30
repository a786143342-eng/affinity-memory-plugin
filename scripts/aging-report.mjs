import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AffinityEngine } from '../engine.js';
import { JsonFileStore } from '../store.js';

// 以前这里写死了一个本机的会话目录（还带着真实的会话 id），
// 换台机器就跑不了，公开出去等于把本地路径和会话编号一起贴出去。
// 现在必须把会话目录当参数传进来。
const sessionDir = process.argv[2];
if (!sessionDir) {
  console.error('用法: node scripts/aging-report.mjs <会话目录>');
  console.error('  会话目录在 <数据目录>/sessions/ 下面，一个会话一个子目录');
  process.exit(2);
}
const now = Date.parse('2026-11-07T01:00:00+08:00');
const ages = [0, 14, 30, 60, 90, 120, 180];
const queries = [
  '名字 妹妹',
  '变傻 养你',
  '侧面记忆',
  '独立理解',
  '助手',
  '家 权限',
  '日记',
  '认知',
];

function loadEngine() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-aging-'));
  for (const name of ['state.json', 'cognition.jsonl', 'knowledge_base.jsonl']) {
    const source = path.join(sessionDir, name);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(dir, name));
  }
  const store = new JsonFileStore(dir);
  const engine = new AffinityEngine({
    store,
    options: { defaultPerson: 'user', personDecayPerDay: 0 },
  });
  return { dir, engine };
}

function summarize(engine, person, age) {
  const rows = queries.map((query) => {
    const result = engine.recall({ personId: 'user', query, topK: 5, now });
    const layers = {};
    for (const memory of result.memories) {
      layers[memory.layer] = (layers[memory.layer] ?? 0) + 1;
    }
    return {
      query,
      clarity: result.memoryClarity,
      budget: result.recallBudget,
      count: result.memories.length,
      layers,
      blurred: result.memories.filter((memory) => memory.blurred).length,
      first: result.memories[0]?.text?.slice(0, 50) ?? null,
    };
  });
  const cognition = engine.cognitionContext('user', { now });
  const profile = engine.profileView('user', { now });
  return {
    age,
    clarity: Number(profile.memoryClarity ?? 1),
    recallCounts: rows.map((row) => row.count),
    budgets: rows.map((row) => row.budget),
    blurredCounts: rows.map((row) => row.blurred),
    layers: rows.map((row) => row.layers),
    cognition: cognition.map((item) => ({
      confidence: item.confidence,
      blurred: item.blurred === true,
      textLength: String(item.text ?? '').length,
      text: String(item.text ?? '').slice(0, 80),
    })),
    rows,
  };
}

for (const age of ages) {
  const { dir, engine } = loadEngine();
  const person = engine.getPerson('user');
  person.lastContactAt = new Date(now - age * 86_400_000).toISOString();
  person.lastEventAt = person.lastContactAt;
  person.memoryClarity = 1;
  person.lastDecayAt = new Date(now).toISOString();
  const report = summarize(engine, person, age);
  console.log(`\n=== 闲置 ${age} 天 | 清晰度 ${report.clarity} ===`);
  for (const row of report.rows) {
    console.log(
      `${row.query}：清晰度 ${row.clarity}，预算 ${row.budget}，召回 ${row.count}，`
      + `模糊 ${row.blurred}，层级 ${JSON.stringify(row.layers)}`,
    );
    if (row.first) console.log(`  第一条：${row.first}`);
  }
  console.log('认知：', JSON.stringify(report.cognition));
  fs.rmSync(dir, { recursive: true, force: true });
}

// 回来后的逐句恢复：从最低清晰度（120 天）开始，每说一句记录一次。
{
  const { dir, engine } = loadEngine();
  const person = engine.getPerson('user');
  person.lastContactAt = new Date(now - 120 * 86_400_000).toISOString();
  person.lastEventAt = person.lastContactAt;
  person.memoryClarity = 1;
  person.lastDecayAt = new Date(now).toISOString();
  console.log('\n=== 120 天后回归，逐句恢复 ===');
  for (let step = 1; step <= 7; step += 1) {
    engine.noteUserMessage({
      text: '变傻 养你',
      messageId: `aging-return-${step}`,
      seq: step,
      now: now + step * 1000,
    });
    const clarity = Number(engine.getPerson('user').memoryClarity);
    const result = engine.recall({ personId: 'user', query: '变傻 养你', topK: 5, now: now + step * 1000 });
    console.log(
      `第 ${step} 句：清晰度 ${clarity.toFixed(2)}，预算 ${result.recallBudget}，`
      + `召回 ${result.memories.length}，层级 ${JSON.stringify(result.memories.map((m) => m.layer))}`,
    );
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
