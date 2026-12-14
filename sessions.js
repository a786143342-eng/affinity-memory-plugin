/**
 * Per-session affinity stores.
 *
 * A profile installs one plugin, but every Session owns an independent
 * affinity history. Sessions are disabled until the user enables them; the
 * first enabled session adopts the legacy profile-level files so existing
 * memories are not lost.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AffinityEngine } from './engine.js';
import { JsonFileStore } from './store.js';

function sessionDirName(sessionId) {
  return `s_${crypto.createHash('sha1').update(String(sessionId)).digest('hex').slice(0, 16)}`;
}

export class SessionManager {
  constructor({ root, options, logger }) {
    this.root = path.resolve(root);
    this.options = options;
    this.logger = logger;
    this.sessionsDir = path.join(this.root, 'sessions');
    this.registryPath = path.join(this.root, 'sessions.json');
    this.engines = new Map();
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    this.registry = this.#loadRegistry();
    if (typeof this.registry.legacyAdopted !== 'boolean') {
      this.registry.legacyAdopted = this.#inferLegacyAdopted();
      this.#saveRegistry();
    }
  }

  #inferLegacyAdopted() {
    for (const entry of Object.values(this.registry.sessions)) {
      if (!entry?.dir) continue;
      try {
        const statePath = path.join(this.root, entry.dir, 'state.json');
        if (fs.statSync(statePath).size > 10_000) return true;
      } catch {
        // Missing state is not evidence of adoption.
      }
    }
    return false;
  }

  #loadRegistry() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.registryPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
        return {
          version: 1,
          sessions: parsed.sessions,
          legacyAdopted: parsed.legacyAdopted === true,
        };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.(`affinity-memory: sessions registry unreadable: ${error?.message ?? error}`);
      }
    }
    return { version: 1, sessions: {} };
  }

  #saveRegistry() {
    const temporary = `${this.registryPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.registry, null, 2), 'utf8');
    fs.renameSync(temporary, this.registryPath);
  }

  dirFor(sessionId) {
    return this.#dirFor(sessionId);
  }

  #dirFor(sessionId) {
    const entry = this.registry.sessions[sessionId];
    if (entry?.dir) return path.join(this.root, entry.dir);
    return path.join(this.sessionsDir, sessionDirName(sessionId));
  }

  #copyLegacy(dir, { forceState = false } = {}) {
    const files = ['state.json', 'event_log.jsonl', 'conversation_log.jsonl'];
    let copied = 0;
    for (const name of files) {
      const source = path.join(this.root, name);
      const target = path.join(dir, name);
      if (!fs.existsSync(source)) continue;
      if (fs.existsSync(target)) {
        // An earlier version created empty session placeholders before the
        // first enable; the real legacy state must replace that placeholder.
        if (!(forceState && name === 'state.json')) continue;
        try {
          const targetSize = fs.statSync(target).size;
          const sourceSize = fs.statSync(source).size;
          if (targetSize > 10_000 && sourceSize <= targetSize) continue;
        } catch {
          // Fall through and copy the authoritative legacy file.
        }
      }
      try {
        fs.copyFileSync(source, target);
        copied += 1;
      } catch (error) {
        this.logger?.warn?.(`affinity-memory: legacy ${name} copy failed: ${error?.message ?? error}`);
      }
    }
    return copied;
  }

  isEnabled(sessionId) {
    if (!sessionId) return false;
    const entry = this.registry.sessions[sessionId];
    return Boolean(entry && entry.enabled !== false);
  }

  has(sessionId) {
    return Boolean(sessionId && this.registry.sessions[sessionId]);
  }

  setTitle(sessionId, title) {
    const entry = this.registry.sessions[sessionId];
    if (!entry) return false;
    const clean = String(title ?? '').trim().slice(0, 120);
    if (!clean || entry.title === clean) return false;
    entry.title = clean;
    this.#saveRegistry();
    return true;
  }

  enable(sessionId) {
    if (!sessionId) throw new Error('sessionId is required');
    this.engines.delete(sessionId);
    let entry = this.registry.sessions[sessionId];
    if (!entry) {
      const dir = path.join('sessions', sessionDirName(sessionId));
      entry = { dir, enabledAt: new Date().toISOString(), enabled: true };
      this.registry.sessions[sessionId] = entry;
      fs.mkdirSync(path.join(this.root, entry.dir), { recursive: true });
      const hasLegacy = fs.existsSync(path.join(this.root, 'state.json'));
      if (!this.registry.legacyAdopted && hasLegacy) {
        const copied = this.#copyLegacy(path.join(this.root, entry.dir), { forceState: true });
        if (copied > 0) {
          this.logger?.info?.(`affinity-memory: adopted legacy data for session ${sessionId} (${copied} files)`);
        }
      }
      this.registry.legacyAdopted = true;
      this.#saveRegistry();
    } else if (entry.enabled === false) {
      entry.enabled = true;
      entry.enabledAt = new Date().toISOString();
      this.#saveRegistry();
    }
    return this.engineFor(sessionId);
  }

  disable(sessionId) {
    const entry = this.registry.sessions[sessionId];
    if (!entry) return false;
    entry.enabled = false;
    this.#saveRegistry();
    this.engines.delete(sessionId);
    return true;
  }

  /** 会话被归档：留住数据，但从面板上撤下来，不再占一个入口。 */
  archive(sessionId) {
    const entry = this.registry.sessions[sessionId];
    if (!entry) return false;
    if (entry.archived === true) return false;
    entry.archived = true;
    entry.archivedAt = new Date().toISOString();
    this.#saveRegistry();
    this.engines.delete(sessionId);
    return true;
  }

  /** 取消归档：面板入口放回来，数据一直在。 */
  unarchive(sessionId) {
    const entry = this.registry.sessions[sessionId];
    if (!entry) return false;
    if (entry.archived !== true) return false;
    delete entry.archived;
    delete entry.archivedAt;
    this.#saveRegistry();
    return true;
  }

  remove(sessionId) {
    const entry = this.registry.sessions[sessionId];
    if (!entry) return { removed: false, backup: null };
    this.engines.delete(sessionId);
    const dir = this.#dirFor(sessionId);
    let backup = null;
    if (fs.existsSync(dir)) {
      const trash = path.join(this.root, 'trash');
      fs.mkdirSync(trash, { recursive: true });
      backup = path.join(trash, `${path.basename(dir)}-${Date.now()}`);
      try {
        fs.renameSync(dir, backup);
      } catch (error) {
        this.logger?.warn?.(`affinity-memory: session backup failed: ${error?.message ?? error}`);
        fs.rmSync(dir, { recursive: true, force: true });
        backup = null;
      }
    }
    delete this.registry.sessions[sessionId];
    this.#saveRegistry();
    return { removed: true, backup };
  }

  engineFor(sessionId) {
    if (!this.isEnabled(sessionId)) return null;
    if (this.engines.has(sessionId)) return this.engines.get(sessionId);
    const dir = this.#dirFor(sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const engine = new AffinityEngine({
      store: new JsonFileStore(dir),
      options: this.options,
      logger: this.logger,
    });
    this.engines.set(sessionId, engine);
    return engine;
  }

  list(engineFor = (sessionId) => this.engineFor(sessionId)) {
    return Object.entries(this.registry.sessions)
      .filter(([, entry]) => entry.enabled !== false && entry.archived !== true)
      .map(([sessionId, entry]) => {
        let summary = null;
        try {
          const engine = engineFor(sessionId);
          const person = engine?.status(this.options.defaultPerson);
          if (person) {
            summary = {
              personId: person.personId,
              totalAffinity: person.totalAffinity,
              tempAffinity: person.tempAffinity,
              mood: person.mood,
              memories: person.memories,
              energy: person.energy,
            };
          }
        } catch (error) {
          this.logger?.warn?.(`affinity-memory: session summary failed: ${error?.message ?? error}`);
        }
        return { sessionId, title: entry.title ?? '', enabledAt: entry.enabledAt ?? null, summary };
      })
      .sort((a, b) => String(b.enabledAt).localeCompare(String(a.enabledAt)));
  }
}
