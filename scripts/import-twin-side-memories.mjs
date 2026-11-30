/**
 * DEPRECATED 2026-11-04: do not run this script.
 *
 * The company instance explicitly corrected the old migration package:
 * no memory, ledger, person-card, affinity, or chat-log exchange. Only code,
 * patches, letters, and pitfall notes may be exchanged. Keep this file for
 * audit only; the 11 rows already imported were archived under
 * backups/2026-11-04-company-side-memories/.
 *
 * Import another instance's memories about one person as side memories.
 *
 * Safety defaults:
 *  - dry-run unless `--apply` is passed;
 *  - only the requested person is imported (default: user);
 *  - only `side_memories.jsonl` is appended, never `state.memories`;
 *  - state/side files are backed up before an apply.
 *
 * Usage:
 *   node scripts/import-twin-side-memories.mjs \
 *     --source <memory-export.json> \
 *     --data-dir <session-state-dir> \
 *     [--person user] [--branch company-2026-11-03] [--limit 200] [--apply]
 */

import fs from 'node:fs';
import path from 'node:path';

import { AffinityEngine } from '../engine.js';
import { JsonFileStore } from '../store.js';

function usage(message) {
  if (message) console.error(`error: ${message}`);
  console.error('usage: node scripts/import-twin-side-memories.mjs --source <file> --data-dir <dir> [--person user] [--branch company-2026-11-03] [--limit 200] [--apply]');
  process.exit(1);
}

function arg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) usage(`${name} needs a value`);
  return value;
}

const source = arg('--source');
const dataDir = arg('--data-dir');
if (!source) usage('--source is required');
if (!dataDir) usage('--data-dir is required');
const person = arg('--person', 'user');
const originPerson = arg('--origin-person', 'twin:demo');
const branch = arg('--branch', 'company-2026-11-03');
const limit = Math.max(1, Number(arg('--limit', '200')) || 200);
const apply = process.argv.includes('--apply');
const includeBackground = process.argv.includes('--include-background');

const exportData = JSON.parse(fs.readFileSync(source, 'utf8'));
const all = Array.isArray(exportData?.memories) ? exportData.memories : [];
const candidates = all
  .filter((row) => String(row?.personId ?? row?.person_id ?? '') === person)
  .filter((row) => row?.memoryStatus !== 'draft')
  .filter((row) => includeBackground
    || row?.sourceType === 'direct'
    || row?.memoryType === 'event');

// The remote export contains many near-identical background compressions.
// Keep one row per normalized summary; a side layer should add recollection,
// not duplicate the same sentence dozens of times.
const seenSummaries = new Set();
const records = [];
for (const row of candidates) {
  const summary = String(row?.summary ?? row?.event_summary ?? '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!summary) continue;
  const key = summary.toLowerCase();
  if (seenSummaries.has(key)) continue;
  seenSummaries.add(key);
  records.push(row);
  if (records.length >= limit) break;
}

if (records.length === 0) {
  usage(`no memories for person "${person}" in ${source}`);
}

const backup = [];
if (apply) {
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
  for (const name of ['state.json', 'side_memories.jsonl']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    const target = `${file}.bak-import-${stamp}`;
    fs.copyFileSync(file, target);
    backup.push(target);
  }
}

const store = new JsonFileStore(dataDir);
const engine = new AffinityEngine({
  store,
  options: { defaultPerson: person, personDecayPerDay: 0 },
});
const result = engine.importSideMemories(records, {
  originPersonId: originPerson,
  originBranch: branch,
  dryRun: !apply,
});

console.log(JSON.stringify({
  source,
  dataDir,
  person,
  originPerson,
  branch,
  scanned: all.length,
  candidates: candidates.length,
  includeBackground,
  selected: records.length,
  imported: result.imported,
  skipped: result.skipped,
  total: result.total,
  apply,
  backup,
  sample: records.slice(0, 5).map((row) => String(row.summary ?? row.event_summary ?? '').slice(0, 120)),
}, null, 2));

if (!apply) {
  console.error('dry-run only; add --apply to append side_memories.jsonl');
}
