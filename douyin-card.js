/**
 * 抖音卡：一条会话一张，记我在这条会话里看过什么、看够了没有、对哪些主题有倾向。
 *
 * 三条规矩（学来的）：
 * 1. 只看行为：真播放、进度连续、重叠不重复计；封面和标题只是提案，不算证据。
 * 2. 猜测与结论分开存：proposalSignal 是当时的猜测，signal 是按行为核出来的结论。
 * 3. 只写自己那一页：本文件只碰 sessions/<会话>/douyin-card.json，
 *    记忆库、日记、人设一概不碰；卡片坏了就是坏一张，删了重来即可。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DOUYIN_CARD_FILE = 'douyin-card.json';
export const THRESHOLDS = Object.freeze({
  sustainedSeconds: 8,
  shortVideoSeconds: 2,
  completionRatio: 0.6,
  quickSkipSeconds: 3,
});

const SIGNALS = new Set(['like', 'dislike', 'neutral']);

function emptyCard() {
  return {
    version: 1,
    enabled: false,
    updatedAt: null,
    observations: [],
    topics: [],
  };
}

function normalizeSignal(value, fallback = 'neutral') {
  return SIGNALS.has(value) ? value : fallback;
}

function digest(text) {
  return crypto.createHash('sha1').update(String(text).normalize('NFKC').toLowerCase()).digest('hex').slice(0, 16);
}

function judge({ watchedSeconds, watchRatio, action }) {
  const seconds = Number(watchedSeconds) || 0;
  const ratio = Number(watchRatio) || 0;
  if (action === 'share') return { signal: 'like', basis: '确认转发过；这是代理的互动倾向，不算我本人的偏好。' };
  if (action === 'stay' && (seconds >= THRESHOLDS.sustainedSeconds || (seconds >= THRESHOLDS.shortVideoSeconds && ratio >= THRESHOLDS.completionRatio))) {
    return { signal: 'like', basis: `核过实际观看 ${Math.round(seconds)} 秒（${Math.round(ratio * 100)}%），并确认继续停留。` };
  }
  if (action === 'skip' && seconds > 0 && seconds <= THRESHOLDS.quickSkipSeconds && ratio < THRESHOLDS.completionRatio) {
    return { signal: 'dislike', basis: `核过观看 ${Math.round(seconds)} 秒后确认跳过，远没看完。` };
  }
  return { signal: 'neutral', basis: `核过观看 ${Math.round(seconds)} 秒（${Math.round(ratio * 100)}%），行为不够判断，待观察。` };
}

export class DouyinCards {
  constructor({ sessionManager, logger }) {
    this.sessionManager = sessionManager;
    this.logger = logger;
  }

  fileFor(sessionId) {
    const dir = this.sessionManager.dirFor(sessionId);
    return path.join(dir, DOUYIN_CARD_FILE);
  }

  read(sessionId) {
    const card = emptyCard();
    if (!sessionId) return card;
    let raw;
    try {
      raw = fs.readFileSync(this.fileFor(sessionId), 'utf8');
    } catch {
      return card;
    }
    try {
      const parsed = JSON.parse(raw);
      return {
        version: 1,
        enabled: parsed.enabled === true,
        updatedAt: parsed.updatedAt ?? null,
        observations: Array.isArray(parsed.observations) ? parsed.observations.slice(-300) : [],
        topics: Array.isArray(parsed.topics) ? parsed.topics : [],
      };
    } catch (error) {
      // 坏卡不覆盖、不清理，先留证据再给空卡，等复盘时人工看一眼。
      this.logger?.warn?.(`affinity-memory: 抖音卡损坏，暂用空卡: ${error?.message ?? error}`);
      return card;
    }
  }

  #write(sessionId, card) {
    const file = this.fileFor(sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    card.version = 1;
    card.updatedAt = new Date().toISOString();
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(card, null, 2), 'utf8');
    fs.renameSync(temporary, file);
    return card;
  }

  setEnabled(sessionId, on) {
    const card = this.read(sessionId);
    card.enabled = Boolean(on);
    this.#write(sessionId, card);
    return this.summary(sessionId);
  }

  /** 记一条作品观察。关着的时候拒收，不写盘。 */
  record(sessionId, { videoId, title = '', action = 'watch', watchedSeconds = 0, watchRatio = 0, url = '' } = {}) {
    const card = this.read(sessionId);
    if (!card.enabled) return { accepted: false, reason: '这张卡关着，不记。' };
    const id = String(videoId ?? '').trim();
    if (!id) return { accepted: false, reason: '缺作品编号。' };
    const verdict = judge({ watchedSeconds, watchRatio, action });
    const observation = {
      id: `dv_${digest(`${id}:${Date.now()}`)}`,
      videoId: id,
      title: String(title).slice(0, 200),
      url: String(url).slice(0, 300),
      action,
      watchedSeconds: Math.max(0, Math.round(Number(watchedSeconds) || 0)),
      watchRatio: Math.min(1, Math.max(0, Number(watchRatio) || 0)),
      signal: verdict.signal,
      basis: verdict.basis,
      at: new Date().toISOString(),
    };
    card.observations.push(observation);
    if (card.observations.length > 300) card.observations = card.observations.slice(-300);
    this.#write(sessionId, card);
    return { accepted: true, observation, card: this.summary(sessionId) };
  }

  /**
   * 把刚看过的一条挂到主题上。一次最多五个主题；同一作品对同一主题只算一票。
   * 传进来的 signal 只是提案，真正记账用行为核出来的结论。
   */
  setTopics(sessionId, topics = [], { observationId = null, reflection = '' } = {}) {
    const card = this.read(sessionId);
    if (!card.enabled) return { accepted: false, reason: '这张卡关着，不记。' };
    const list = Array.isArray(topics) ? topics.slice(0, 5) : [];
    if (!list.length) return { accepted: false, reason: '至少给一个主题。' };
    const observation = observationId
      ? card.observations.find((item) => item.id === observationId)
      : card.observations.at(-1);
    if (!observation) return { accepted: false, reason: '没有可引用的作品观察，先记一条再看这个。' };
    const touched = [];
    for (const input of list) {
      const text = String(input?.topic ?? '').trim().slice(0, 80);
      if (!text) continue;
      const key = digest(text);
      let item = card.topics.find((topic) => topic.key === key);
      if (!item) {
        item = { topic: text, key, signal: 'neutral', evidence: [], updatedAt: null };
        card.topics.push(item);
      }
      const prior = item.evidence.find((ref) => ref.videoId === observation.videoId);
      if (prior) continue;
      item.evidence.push({
        observationId: observation.id,
        videoId: observation.videoId,
        signal: observation.signal,
        proposalSignal: normalizeSignal(input?.signal),
        reflection: String(reflection).slice(0, 500),
        at: new Date().toISOString(),
      });
      const counts = { like: 0, dislike: 0, neutral: 0 };
      for (const ref of item.evidence) counts[ref.signal] = (counts[ref.signal] ?? 0) + 1;
      item.signal = counts.like > counts.dislike ? 'like' : counts.dislike > counts.like ? 'dislike' : 'neutral';
      item.counts = counts;
      item.updatedAt = new Date().toISOString();
      touched.push(item.topic);
    }
    if (!touched.length) return { accepted: false, reason: '主题都是空的，没写。' };
    this.#write(sessionId, card);
    return { accepted: true, touched, card: this.summary(sessionId) };
  }

  summary(sessionId) {
    const card = this.read(sessionId);
    const recent = card.observations.slice(-5).reverse();
    return {
      sessionId: sessionId ?? null,
      enabled: card.enabled,
      updatedAt: card.updatedAt,
      topics: card.topics
        .slice()
        .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
        .slice(0, 20)
        .map((item) => ({
          topic: item.topic,
          signal: item.signal,
          counts: item.counts ?? { like: 0, dislike: 0, neutral: 0 },
          evidenceCount: item.evidence?.length ?? 0,
        })),
      recent: recent.map((item) => ({
        title: item.title,
        videoId: item.videoId,
        signal: item.signal,
        watchedSeconds: item.watchedSeconds,
        watchRatio: item.watchRatio,
        basis: item.basis,
        at: item.at,
      })),
      observationCount: card.observations.length,
      file: this.fileFor(sessionId),
    };
  }
}
