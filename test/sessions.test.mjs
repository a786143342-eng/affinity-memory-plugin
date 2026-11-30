import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SessionManager } from '../sessions.js';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-sessions-test-'));
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({
    version: 1,
    persons: { user: { personId: 'user', total: 7, name: 'user' } },
    memories: [],
  }), 'utf8');
  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('first enable replaces an empty session placeholder with legacy state', () => {
  const { root, cleanup } = fixture();
  try {
    const manager = new SessionManager({ root, options: { defaultPerson: 'user' }, logger: console });
    manager.enable('session-a');
    const statePath = path.join(root, 'sessions', fs.readdirSync(path.join(root, 'sessions'))[0], 'state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(state.persons.user.total, 7);
    assert.equal(manager.engineFor('session-a').status('user').totalAffinity, 7);
  } finally {
    cleanup();
  }
});

test('a later session starts empty after the first one adopted legacy data', () => {
  const { root, cleanup } = fixture();
  try {
    const manager = new SessionManager({ root, options: { defaultPerson: 'user' }, logger: console });
    manager.enable('session-a');
    manager.disable('session-a');
    manager.enable('session-b');
    assert.equal(manager.engineFor('session-b').status('user').known, false);
  } finally {
    cleanup();
  }
});

test('disable keeps the session files intact', () => {
  const { root, cleanup } = fixture();
  try {
    const manager = new SessionManager({ root, options: { defaultPerson: 'user' }, logger: console });
    manager.enable('session-a');
    const dir = path.join(root, 'sessions', fs.readdirSync(path.join(root, 'sessions'))[0]);
    const before = fs.statSync(path.join(dir, 'state.json')).size;
    manager.disable('session-a');
    assert.equal(fs.existsSync(path.join(dir, 'state.json')), true);
    assert.equal(fs.statSync(path.join(dir, 'state.json')).size, before);
    assert.equal(manager.isEnabled('session-a'), false);
  } finally {
    cleanup();
  }
});
