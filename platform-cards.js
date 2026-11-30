/**
 * 平台卡：抖音和 B 站各一张，跟会话走。
 *
 * 只做三件事：
 *   1. 记这一轮能用多少（抖音 30 分钟、B 站 30 分钟，按逻辑日算）
 *   2. 开关在哪一条会话上打开
 *   3. 把「今天看了多少、还剩多少、最后看的是哪条」摊给界面看
 *
 * 真正的看和发由我自己的浏览器干，这里只管账。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const PLATFORMS = Object.freeze({
  douyin: Object.freeze({ label: '抖音', limitSeconds: 30 * 60 }),
  bilibili: Object.freeze({ label: 'B站', limitSeconds: 30 * 60 }),
});

// 新会话默认都关着：一条会话一张卡，谁要开谁自己开。
const DEFAULT_GATES = Object.freeze({ douyin: false, bilibili: false });
const DEFAULT_LIMITS = Object.freeze({ douyin: 30, bilibili: 30 });

export class PlatformCards {
  #sessions;
  #logger;
  #watchLog;

  constructor({ sessionManager, logger, watchLog = 'D:\\dsh-output\\watch-log.jsonl' } = {}) {
    this.#sessions = sessionManager;
    this.#logger = logger;
    this.#watchLog = watchLog;
  }

  #file(sessionId) {
    let dir = this.#sessions.dirFor(sessionId);
    // 传进来的是记账那套名字（s_ 开头）时，直接落到同名目录，别再让会话管理器翻译一遍。
    if (String(sessionId).startsWith('s_') && path.basename(dir) !== sessionId) {
      dir = path.join(path.dirname(dir), sessionId);
    }
    return path.join(dir, 'platform-gates.json');
  }

  #gates(sessionId) {
    const file = this.#file(sessionId);
    if (!existsSync(file)) return { ...DEFAULT_GATES };
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      const out = { ...DEFAULT_GATES };
      for (const key of Object.keys(DEFAULT_GATES)) out[key] = Boolean(raw?.[key]);
      return out;
    } catch {
      this.#logger?.warn?.('platform cards: 开关文件读不出来，按默认算');
      return { ...DEFAULT_GATES };
    }
  }

  #limits(sessionId) {
    const file = this.#file(sessionId);
    const out = { ...DEFAULT_LIMITS };
    if (!existsSync(file)) return out;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      for (const key of Object.keys(DEFAULT_LIMITS)) {
        const minutes = Number(raw?.[`${key}Minutes`]);
        if (Number.isFinite(minutes) && minutes > 0 && minutes <= 240) out[key] = minutes;
      }
    } catch {
      // 读不出来就按 30 分钟算
    }
    return out;
  }

  setLimitMinutes(sessionId, platform, minutes) {
    if (!(platform in PLATFORMS)) throw new Error(`不认识的平台：${platform}`);
    const value = Number(minutes);
    if (!Number.isFinite(value) || value <= 0 || value > 240) throw new Error('上限只能是 1 到 240 分钟');
    const file = this.#file(sessionId);
    let raw = {};
    if (existsSync(file)) {
      try { raw = JSON.parse(readFileSync(file, 'utf8')) ?? {}; } catch { raw = {}; }
    }
    raw[`${platform}Minutes`] = Math.round(value);
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
    return this.#limits(sessionId);
  }

  #writeGates(sessionId, gates) {
    const file = this.#file(sessionId);
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(gates, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
  }

  setEnabled(sessionId, platform, enabled) {
    if (!(platform in PLATFORMS)) throw new Error(`不认识的平台：${platform}`);
    const gates = this.#gates(sessionId);
    gates[platform] = Boolean(enabled);
    this.#writeGates(sessionId, gates);
    return gates;
  }

  #usage(day, sessionId = '') {
    const used = { douyin: 0, bilibili: 0 };
    if (!existsSync(this.#watchLog)) return used;
    try {
      for (const line of readFileSync(this.#watchLog, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if (row?.day !== day || !(row?.platform in used)) continue;
        if ((row?.session ?? '') !== sessionId) continue;
        used[row.platform] += Number(row.seconds) || 0;
      }
    } catch {
      this.#logger?.warn?.('platform cards: 额度账本读不出来');
    }
    return used;
  }

  /** 这条会话最近看过什么：标题、看了多久、几点看的 */
  recent(sessionId, limit = 12) {
    const rows = [];
    if (!existsSync(this.#watchLog)) return rows;
    try {
      for (const line of readFileSync(this.#watchLog, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if ((row?.session ?? '') !== sessionId) continue;
        rows.push({
          platform: row.platform,
          title: row.title || '',
          url: row.url || '',
          seconds: Number(row.seconds) || 0,
          note: row.note || '',
          mood: row.mood || '',
          at: row.at || '',
        });
      }
    } catch {
      this.#logger?.warn?.('platform cards: 观看记录读不出来');
    }
    return rows.slice(-limit).reverse();
  }

  /** day 由调用方按逻辑日给（跟好感度日结同一条线） */
  view(sessionId, { day } = {}) {
    const gates = this.#gates(sessionId);
    const limits = this.#limits(sessionId);
    const today = String(day ?? '').slice(0, 10);
    const used = this.#usage(today, sessionId);
    const out = { day: today, platforms: {} };
    for (const [key, meta] of Object.entries(PLATFORMS)) {
      const spent = used[key] ?? 0;
      const limitSeconds = (limits[key] ?? 30) * 60;
      out.platforms[key] = {
        label: meta.label,
        enabled: Boolean(gates[key]),
        limitMinutes: limits[key] ?? 30,
        limitSeconds,
        usedSeconds: spent,
        leftSeconds: Math.max(0, limitSeconds - spent),
        exhausted: spent >= limitSeconds,
      };
    }
    return out;
  }
}
