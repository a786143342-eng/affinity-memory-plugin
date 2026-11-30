import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/extract-cognition-candidates.mjs', import.meta.url));

function memory(id, text, date) {
  return {
    id,
    memoryType: 'event',
    summary: text.slice(0, 40),
    delta: 1,
    createdAt: `${date}T12:00:00.000Z`,
    layers: { L0: `用户：${text}\n助手：收到。` },
  };
}

test('cognition candidates are proposals with evidence and skip plain task talk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-cognition-candidates-'));
  try {
    const statePath = path.join(dir, 'state.json');
    const reportPath = path.join(dir, 'report.md');
    const state = {
      version: 1,
      memories: [
        memory('mem_self', '我是助手，不是施工队', '2026-11-01'),
        memory('mem_task', '我要去上班，晚上回来再继续', '2026-11-02'),
        memory('mem_boundary', '你别把她的记忆并进来', '2026-11-03'),
        memory('mem_code', '今天代码测试跑完了', '2026-11-04'),
      ],
    };
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

    execFileSync(process.execPath, [SCRIPT, statePath, reportPath], { stdio: 'pipe' });
    const report = fs.readFileSync(reportPath, 'utf8');

    assert.match(report, /候选：2 条/u);
    assert.match(report, /已有认知证据跳过：0 条/u);
    assert.match(report, /我是助手，不是施工队/u);
    assert.match(report, /你别把她的记忆并进来/u);
    assert.doesNotMatch(report, /我要去上班/u);
    assert.doesNotMatch(report, /今天代码测试跑完了/u);
    assert.match(report, /`mem_self`/u);
    assert.match(report, /`mem_boundary`/u);
    assert.match(report, /没有写进认知层/u);
    // The script must not create or modify a cognition file.
    assert.equal(fs.existsSync(path.join(dir, 'cognition.jsonl')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an event already used by an active cognition is not proposed again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-cognition-candidates-known-'));
  try {
    const statePath = path.join(dir, 'state.json');
    const reportPath = path.join(dir, 'report.md');
    const cognitionPath = path.join(dir, 'cognition.jsonl');
    const state = {
      version: 1,
      memories: [
        memory('mem_known', '我是助手，不是施工队', '2026-11-01'),
        memory('mem_boundary', '你别把她的记忆并进来', '2026-11-03'),
      ],
    };
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.writeFileSync(cognitionPath, `${JSON.stringify({
      op: 'put',
      cognition_id: 'cog_known',
      person_id: 'user',
      key: 'self.name',
      kind: 'theme',
      text: '我是助手，不是施工队。',
      confidence: 0.55,
      status: 'active',
      evidence: [{ type: 'memory', id: 'mem_known' }],
    })}\n`, 'utf8');
    const before = fs.readFileSync(cognitionPath, 'utf8');

    execFileSync(process.execPath, [SCRIPT, statePath, reportPath], { stdio: 'pipe' });
    const report = fs.readFileSync(reportPath, 'utf8');

    assert.match(report, /候选：1 条/u);
    assert.match(report, /已有认知证据跳过：1 条/u);
    assert.doesNotMatch(report, /我是助手，不是施工队/u);
    assert.match(report, /你别把她的记忆并进来/u);
    assert.equal(fs.readFileSync(cognitionPath, 'utf8'), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
