#!/usr/bin/env node
/**
 * B1: consolidate legacy per-streak background rows into one substantive row
 * per person/day. Always dry-run first; --apply makes a timestamped backup of
 * state.json before writing. Originals are marked migrated, never deleted.
 *
 * Usage:
 *   node scripts/migrate-legacy-background.mjs --state-dir <dir>
 *   node scripts/migrate-legacy-background.mjs --state-dir <dir> --apply
 */
import fs from 'node:fs';
import path from 'node:path';

import { AffinityEngine } from '../engine.js';
import { JsonFileStore } from '../store.js';

const args = process.argv.slice(2);
const stateDirIndex = args.indexOf('--state-dir');
const stateDir = stateDirIndex >= 0 ? args[stateDirIndex + 1] : null;
const apply = args.includes('--apply');

if (!stateDir) {
  console.error('usage: node scripts/migrate-legacy-background.mjs --state-dir <dir> [--apply]');
  process.exit(2);
}

const store = new JsonFileStore(stateDir);
const engine = new AffinityEngine({
  store,
  options: { defaultPerson: 'user', personDecayPerDay: 0 },
});

const before = engine.state.memories.filter((memory) => memory.sourceType === 'background'
  && memory.memoryType === 'background_compression'
  && memory.memoryStatus !== 'migrated').length;

if (apply) {
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
  const backup = path.join(stateDir, `state.json.pre-b1-${stamp}`);
  fs.copyFileSync(store.statePath, backup);
  console.log(`backup: ${backup}`);
}

const result = engine.migrateLegacyBackground({ dryRun: !apply });
const after = engine.state.memories.filter((memory) => memory.sourceType === 'background'
  && memory.memoryType === 'background_compression'
  && memory.memoryStatus !== 'migrated').length;

console.log(JSON.stringify({
  mode: apply ? 'apply' : 'dry-run',
  beforeActiveBackgrounds: before,
  afterActiveBackgrounds: after,
  groups: result.groups,
  sourceRows: result.sourceRows,
  plans: result.plans,
}, null, 2));
