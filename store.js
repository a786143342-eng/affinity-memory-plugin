/**
 * Profile-local JSON persistence for the affinity-memory layer.
 *
 * Two files, both plain text and both local:
 *  - `state.json` holds persons, compressed memories, streaks, and de-dup hints.
 *  - `event_log.jsonl` is an append-only audit trail of every judgment,
 *    including delta=0, as required by the design log.
 *
 * No network code lives in this package.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const LOG_ROTATE_BYTES = 8 * 1024 * 1024;

export class JsonFileStore {
  constructor(directory) {
    if (!directory) throw new Error('JsonFileStore requires a directory');
    this.directory = directory;
    this.statePath = path.join(directory, 'state.json');
    this.logPath = path.join(directory, 'event_log.jsonl');
    this.conversationPath = path.join(directory, 'conversation_log.jsonl');
    this.knowledgePath = path.join(directory, 'knowledge_base.jsonl');
    this.sideMemoryPath = path.join(directory, 'side_memories.jsonl');
    this.cognitionPath = path.join(directory, 'cognition.jsonl');
    this.testimonyPath = path.join(directory, 'testimony.jsonl');
    this.manifestPath = path.join(directory, 'log_manifest.json');
    this._lastLogHash = undefined;
    fs.mkdirSync(directory, { recursive: true });
  }

  loadState() {
    let raw;
    try {
      raw = fs.readFileSync(this.statePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    try {
      return JSON.parse(raw);
    } catch {
      const backup = `${this.statePath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.statePath, backup);
      } catch {
        // A failed backup must not hide the original parse problem.
      }
      // Prefer the last known-good snapshot when the live state is corrupt.
      try {
        const previous = fs.readFileSync(`${this.statePath}.bak`, 'utf8');
        return JSON.parse(previous);
      } catch {
        return null;
      }
    }
  }

  saveState(state) {
    const body = JSON.stringify(state, null, 2);
    const temporary = `${this.statePath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, body, 'utf8');
    try {
      fs.copyFileSync(this.statePath, `${this.statePath}.bak`);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // A failed snapshot must not hide the primary write.
      }
    }
    try {
      fs.renameSync(temporary, this.statePath);
    } catch (error) {
      try {
        fs.rmSync(temporary, { force: true });
      } catch {
        // best effort
      }
      throw error;
    }
  }

  #readLastLogHash() {
    if (this._lastLogHash !== undefined) return this._lastLogHash;
    try {
      const raw = fs.readFileSync(this.logPath, 'utf8').trimEnd();
      if (!raw) {
        this._lastLogHash = null;
        return null;
      }
      const lines = raw.split(/\r?\n/);
      const last = JSON.parse(lines[lines.length - 1]);
      this._lastLogHash = typeof last?.hash === 'string' ? last.hash : null;
    } catch {
      this._lastLogHash = null;
    }
    return this._lastLogHash;
  }

  #hashLogEntry(entry, prevHash) {
    return createHash('sha256')
      .update(`${prevHash ?? ''}\n${JSON.stringify(entry)}`)
      .digest('hex');
  }

  #writeLogManifest(record) {
    try {
      fs.writeFileSync(this.manifestPath, JSON.stringify({
        updatedAt: new Date().toISOString(),
        logPath: path.basename(this.logPath),
        lastHash: record.hash,
        lastLogId: record.log_id ?? null,
      }, null, 2), 'utf8');
    } catch {
      // Manifest is a convenience index; the hash chain is the source of truth.
    }
  }

  appendLog(entry) {
    try {
      const stat = fs.statSync(this.logPath);
      if (stat.size > LOG_ROTATE_BYTES) {
        fs.renameSync(this.logPath, `${this.logPath}.1`);
        this._lastLogHash = null;
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const prevHash = this.#readLastLogHash();
    const body = { ...entry };
    delete body.hash;
    delete body.prev_hash;
    const record = {
      ...body,
      prev_hash: prevHash,
      hash: this.#hashLogEntry(body, prevHash),
    };
    fs.appendFileSync(this.logPath, `${JSON.stringify(record)}\n`, 'utf8');
    this._lastLogHash = record.hash;
    this.#writeLogManifest(record);
  }

  /**
   * Verify the append-only hash chain. Legacy lines without a hash are
   * reported separately instead of being treated as corruption.
   */
  verifyLog() {
    let raw;
    try {
      raw = fs.readFileSync(this.logPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, lines: 0, hashed: 0, legacy: 0, brokenAt: null };
      throw error;
    }
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    let prevHash = null;
    let hashed = 0;
    let legacy = 0;
    for (let index = 0; index < lines.length; index += 1) {
      let entry;
      try {
        entry = JSON.parse(lines[index]);
      } catch {
        return { ok: false, lines: lines.length, hashed, legacy, brokenAt: index + 1, reason: 'invalid-json' };
      }
      if (typeof entry?.hash !== 'string') {
        legacy += 1;
        prevHash = null;
        continue;
      }
      if ((entry.prev_hash ?? null) !== prevHash) {
        return { ok: false, lines: lines.length, hashed, legacy, brokenAt: index + 1, reason: 'prev-hash-mismatch' };
      }
      const body = { ...entry };
      delete body.hash;
      delete body.prev_hash;
      if (this.#hashLogEntry(body, prevHash) !== entry.hash) {
        return { ok: false, lines: lines.length, hashed, legacy, brokenAt: index + 1, reason: 'hash-mismatch' };
      }
      prevHash = entry.hash;
      hashed += 1;
    }
    return { ok: true, lines: lines.length, hashed, legacy, brokenAt: null };
  }

  /**
   * Append one knowledge snapshot to its own log. This file is deliberately
   * separate from the affinity event log: knowledge is derived evidence, and
   * every row keeps `source_event_id` so it can be traced back.
   */
  appendKnowledge(entry) {
    const record = {
      ...entry,
      logged_at: entry.logged_at ?? new Date().toISOString(),
    };
    fs.appendFileSync(this.knowledgePath, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  readKnowledge() {
    try {
      const raw = fs.readFileSync(this.knowledgePath, 'utf8').trim();
      if (!raw) return [];
      const rows = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          rows.push(JSON.parse(line));
        } catch {
          // A broken audit row must not hide the rest of the knowledge log.
        }
      }
      return rows;
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  /**
   * Side memories are another instance's recollections about a person. They
   * live in their own append-only file and never enter `state.memories`, so
   * they cannot affect affinity, priorities, or the main recall budget.
   */
  appendSideMemories(entries) {
    const rows = Array.isArray(entries) ? entries : [entries];
    if (rows.length === 0) return 0;
    const body = rows.map((entry) => JSON.stringify({
      ...entry,
      imported_at: entry.imported_at ?? new Date().toISOString(),
    })).join('\n');
    fs.appendFileSync(this.sideMemoryPath, `${body}\n`, 'utf8');
    return rows.length;
  }

  readSideMemories() {
    try {
      const raw = fs.readFileSync(this.sideMemoryPath, 'utf8').trim();
      if (!raw) return [];
      const rows = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          rows.push(JSON.parse(line));
        } catch {
          // A malformed side-memory row must not hide the rest of the file.
        }
      }
      return rows;
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  /**
   * Cognition is an interpretive layer: append-only snapshots plus explicit
   * archive/supersede rows. It is deliberately separate from knowledge so a
   * hypothesis can never be mistaken for an evidence-backed fact.
   */
  appendCognition(entry) {
    const record = {
      ...entry,
      logged_at: entry.logged_at ?? new Date().toISOString(),
    };
    fs.appendFileSync(this.cognitionPath, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  readCognitions() {
    try {
      const raw = fs.readFileSync(this.cognitionPath, 'utf8').trim();
      if (!raw) return [];
      const rows = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          rows.push(JSON.parse(line));
        } catch {
          // A malformed cognition snapshot must not hide the rest of the file.
        }
      }
      return rows;
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  /**
   * Testimony is hearsay about a target person. It is append-only and never
   * becomes a direct memory; its visible layer fades faster than direct events.
   */
  appendTestimony(entry) {
    const record = {
      ...entry,
      logged_at: entry.logged_at ?? new Date().toISOString(),
    };
    fs.appendFileSync(this.testimonyPath, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  readTestimonies() {
    try {
      const raw = fs.readFileSync(this.testimonyPath, 'utf8').trim();
      if (!raw) return [];
      const rows = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          rows.push(JSON.parse(line));
        } catch {
          // Keep the rest of the testimony log readable.
        }
      }
      return rows;
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  /** Append one original conversation entry to the durable local archive. */
  appendConversation(entry) {
    fs.appendFileSync(this.conversationPath, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  /** Read the complete local conversation archive (used as the L0 source). */
  readConversation() {
    try {
      const raw = fs.readFileSync(this.conversationPath, 'utf8').trim();
      if (!raw) return [];
      return raw.split(/\r?\n/).map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      }).filter(Boolean);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  /** Read the newest N parsed log entries; used only for diagnostics/tests. */
  tailLog(count = 20) {
    try {
      const lines = fs.readFileSync(this.logPath, 'utf8').trimEnd().split('\n');
      return lines.slice(-count).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  }

  describe() {
    return {
      directory: this.directory,
      statePath: this.statePath,
      logPath: this.logPath,
      conversationPath: this.conversationPath,
      sideMemoryPath: this.sideMemoryPath,
      cognitionPath: this.cognitionPath,
      testimonyPath: this.testimonyPath,
      manifestPath: this.manifestPath,
    };
  }
}
