/**
 * Deterministic core of the affinity-memory layer.
 *
 * This module deliberately imports nothing from the Harness and calls no
 * model. It owns the parts of the design log that must be cheap and stable:
 * local zero-delta classification, discrete deltas, event fingerprints,
 * saturation, priority, decay, background compression, and retrieval.
 *
 * The model is the judge for significant events (it calls `affinity_observe`);
 * everything below is arithmetic and local rules, so it costs no tokens.
 */

import {
  clusterMemories,
  contaminationGuard,
  cyberDeathState,
  idfWeight,
  stabilityDaysFor,
  tempImportanceValue,
} from './dynamics.js';
import {
  MEMO_KINDS,
  memoDueLabel,
  memoIdFor,
  memoKindLabel,
  memoScopeOfKnowledge,
  memoScore,
  memoStatusLabel,
  normalizeMemoText,
} from './memo.js';
import {
  SELF_SECTIONS,
  assertSelfText,
  clampSelfConfidence,
  selfEntryScore,
  selfIdFor,
  selfSectionLabel,
} from './self.js';

/** The only allowed affinity deltas. */
export const DELTA_STEPS = Object.freeze([-5, -3, -1, 0, 1, 3, 5]);

/** Knowledge kinds are for grouping, never for points. */
export const KNOWLEDGE_KINDS = Object.freeze(['rule', 'preference', 'fact', 'decision', 'lesson', 'other']);

/** Cognition is an interpretation layer, never a personality diagnosis. */
export const COGNITION_KINDS = Object.freeze(['communication', 'sensitivity', 'theme', 'relationship']);
export const COGNITION_CONFIDENCE_CAP = 0.75;
const COGNITION_ABSOLUTE_WORDS = /(本质|永远|就是这种人|人格|诊断|心理病|有病)/u;

/** Testimony fades in layers: source → claim → name. */
export const TESTIMONY_STAGES = Object.freeze(['full', 'claim_only', 'name_only', 'name_vague', 'faded']);
export const TESTIMONY_SOURCE_DECAY_FACTOR = 3;
export const TESTIMONY_CLAIM_DECAY_FACTOR = 1.55;
export const TESTIMONY_RETAIN_THRESHOLD = 0.45;
export const TESTIMONY_NAME_ONLY_THRESHOLD = 0.5;
export const TESTIMONY_NAME_VAGUE_THRESHOLD = 0.25;

/**
 * Base half-life in days. Rules and decisions do not decay by time; they only
 * change when explicitly superseded. Preferences and facts fade slowly and go
 * dormant instead of being deleted.
 */
export const KNOWLEDGE_STABILITY_DAYS = Object.freeze({
  rule: 3650,
  decision: 3650,
  preference: 180,
  fact: 365,
  lesson: 730,
  other: 180,
});

/** Defaults mirror the "待调参数表" of DESIGN.md v1.0. */
export const DEFAULTS = Object.freeze({
  defaultPerson: 'user',
  affinityMin: -200,
  affinityMax: 300,
  thirdPartyDiscount: 0.5,
  thirdPartyDecayMultiplier: 2,
  personTTLDays: 60,
  personHeardTTLDays: 14,
  personArchiveAffinity: 3,
  personArchivePriority: 5,
  personDecayPerDay: 0.02,
  personBackgroundDecayMultiplier: 2,
  maxPersons: 50,
  priorityCapThresholds: Object.freeze([0, 20, 50, 100, 150]),
  priorityCapTiers: Object.freeze([20, 40, 60, 80, 100]),
  baseWeight: 1,
  deltaWeight: 1,
  positiveBias: 0.05,
  saturationStep: 0.1,
  saturationCap: 0.5,
  // Cross-type emotional adaptation: different tags of the same direction
  // still satiate, but more gently than an exact repeat. Opt out with 0.
  emotionAdaptationStep: 0.05,
  emotionAdaptationCap: 0.7,
  continuousWindowMinutes: 30,
  // Deprecated: compression/day settlement no longer add affinity directly.
  backgroundBonus: 1,
  // Weekly background settlement discount: gain = quality × coverage × scale.
  // Scale 0 means "record only, never add"; 1 means full quality.
  backgroundScale: 0.5,
  greetingBonus: 0.5,
  moodEnabled: false,
  moodPeak: 100,
  // Mood should be an episode, not a permanent high: gain more slowly and
  // decay from the top band faster, so a good day does not sit at 100.
  moodPerDelta: 1.2,
  moodZeroStep: 1,
  moodStepMax: 8,
  moodThresholds: [30, 60, 100],
  moodFixRatios: [0.3, 0.4, 0.5],
  moodDecayPerHour: 15,
  moodDecayLowMultiplier: 2,
  moodDecayMidMultiplier: 1,
  moodDecayHighMultiplier: 0.8,
  moodMemoryMinPeak: 5,
  moodNonParticipantFactor: 0.6,
  emotionV2Enabled: false,
  emotionWindowHours: 2,
  emotionFormThreshold: 20,
  emotionHalfLifeHours: 2,
  emotionDecayAcceleration: 0.15,
  mixedMinShare: 0.4,
  emotionAccelerationHours: 3,
  emotionAccelerationStep: 0.1,
  logicalDayIdleHours: 8,
  maxLogicalDayHours: 20,
  dailyMinEvents: 3,
  recallNeutralBonus: 0.1,
  recallMoodBonusScale: 0.2,
  recallEmotionBonusScale: 0.1,
  energyMax: 100,
  energyRecoverPerHour: 10,
  energyCostPerMessage: 5,
  energyCostMin: 1,
  energyCostMax: 5,
  energyCostCharsPerPoint: 15,
  energyJudgeExtraPercent: 0.1,
  energyImageExtraPercent: 0.1,
  energyVideoExtraPercent: 0.1,
  energyLinkExtraPercent: 0.05,
  energyStickerExtraPercent: 0.01,
  energyLowThreshold: 30,
  energyLowPositiveMultiplier: 0.5,
  moodHighThreshold: 30,
  moodHighMultiplier: 1.2,
  moodLowMultiplier: 0.8,
  criticalHitTagCount: 3,
  criticalHitBoost: 3,
  tempIdleDecayHours: 2,
  tempIdleDecayRate: 0.8,
  tempThresholds: [30, 60, 100],
  tempFixRatios: [0.3, 0.4, 0.5],
  importanceWeight: 0.2,
  expiredPenalty: 0.15,
  detailPriorityThreshold: 8,
  headlinePriorityThreshold: 3,
  autoRecallThreshold: 0.22,
  autoRecallRelevance: 0.12,
  autoRecallTopK: 8,
  autoRecallMaxLines: 8,
  autoRecallSimpleLines: 5,
  autoRecallMaxChars: 1200,
  autoRecallSummaryChars: 180,
  // Memo layer: force a small memo-only recall on every user message. It never
  // enters the ordinary memory top-k and never changes affinity.
  memoRecallMin: 3,
  memoRecallMax: 4,
  memoContextEnabled: true,
  profileContextEnabled: true,
  dailyGreetingQuota: 3,
  // No daily count limit: the background-gain cap already prevents farming.
  dailyZeroQuota: -1,
  // Hard cap on affinity gained from all background memories in one logical
  // day. Compression/recall still happen after the cap; they just add 0.
  dailyBackgroundGainCap: 10,
  zeroCooldownMinutes: 5,
  greetingCooldownHours: 6,
  greetingBlockHours: 8,
  backgroundFloor: 0.5,
  baseDecayPerDay: 0.03,
  // C: memory dynamics. Spacing and IDF are on by default because they only
  // redistribute attention inside the existing top-k; they never add affinity.
  memorySpacingEnabled: true,
  memoryStabilityStep: 0.25,
  idfEnabled: true,
  tempImportanceClearHours: 24,
  eventClusterEnabled: true,
  eventClusterWindowHours: 72,
  eventClusterMinShared: 2,
  // Self-profile is disabled by the user's request until its design is
  // reworked. The stored entries stay intact; only the tool and injection are
  // gated, so disabling never deletes data.
  selfProfileEnabled: false,
  selfContextEnabled: true,
  // Idle blur: the longer the silence, the shallower the recalled layer and
  // the smaller the recall budget; a return raises clarity one step at a time.
  idleBlurEnabled: true,
  idleBlurStartDays: 14,
  idleBlurDeepDays: 120,
  idleBlurMinClarity: 0.3,
  idleBlurRecoveryStep: 0.12,
  // Contamination guard is opt-in for now: relationship-level cognitions with
  // a single evidence row are capped instead of promoted to a full picture.
  cognitionGuardEnabled: false,
  // Cyber death is also opt-in. Relations cool by a vitality curve, not a
  // fixed day count: half-life grows with contact count and positive weight.
  cyberDeathEnabled: false,
  cyberDeathDays: 0,
  cyberHalfLifeDays: 75,
  cyberFadingThreshold: 0.35,
  cyberMemorialThreshold: 0.12,
  cyberMemorialDays: 30,
  // Catchphrase dual window: short current habit vs long-running phrase.
  catchphraseShortHours: 6,
  catchphraseLongDays: 14,
  catchphraseMinShort: 2,
  catchphraseMinLong: 3,
  sideDecayMultiplier: 6,
  sideMemoryDecayMultiplier: 2,
  sideAttentionAffinityBias: 0.2,
  sourceCredibilityAffinityBias: 0.15,
  negativeAcceleration: 1.5,
  lowNegativePriority: 2,
  candidateCap: 20,
  minPerClass: 3,
  injectTopK: 5,
  relevanceThreshold: 0.08,
  emotionRecallBoost: 1.3,
  localZeroMaxChars: 24,
  metaMaxChars: 300,
  fallbackMaxChars: 200,
  fallbackDailyQuota: 20,
  learnedZeroThreshold: 0.72,
  reviewAttempts: 2,
  reviewQueueMax: 5,
  maxLearnedZero: 200,
  maxMemories: 5000,
  maxRecent: 500,
  maxSeenMessages: 800,
  maxStreakLogIds: 200,
});

const ACK_RE = /^(?:嗯+|哦+|噢+|啊+|哈+|呵+|嘿+|嘻+|好|好的|好滴|好嘞|好哒|行|行吧|可以|可|收到|了解|明白|懂了|知道了|对|是的|是|没错|确实|有道理|谢谢|谢了|多谢|辛苦了|没事|没关系|不客气|在吗|在|早|早安|晚安|拜拜|再见|嗨|hi|hello|hey|ok|okay|k|yes|yep|no|nope|赞|牛|厉害|厉害啊|笑死|草|1|6+)$/iu;

/** Options the settings page may change at runtime. */
export const TUNABLE_KEYS = Object.freeze([
  'dailyGreetingQuota',
  'dailyZeroQuota',
  'dailyBackgroundGainCap',
  'zeroCooldownMinutes',
  'greetingCooldownHours',
  'greetingBlockHours',
  'backgroundBonus',
  'backgroundScale',
  'greetingBonus',
  'moodEnabled',
  'moodPeak',
  'moodPerDelta',
  'moodZeroStep',
  'moodStepMax',
  'moodDecayPerHour',
  'moodDecayLowMultiplier',
  'moodDecayMidMultiplier',
  'moodDecayHighMultiplier',
  'moodMemoryMinPeak',
  'moodNonParticipantFactor',
  'emotionV2Enabled',
  'emotionWindowHours',
  'emotionFormThreshold',
  'emotionHalfLifeHours',
  'emotionDecayAcceleration',
  'mixedMinShare',
  'emotionAccelerationHours',
  'emotionAccelerationStep',
  'logicalDayIdleHours',
  'maxLogicalDayHours',
  'dailyMinEvents',
  'recallNeutralBonus',
  'recallMoodBonusScale',
  'recallEmotionBonusScale',
  'energyMax',
  'energyRecoverPerHour',
  'energyCostPerMessage',
  'energyCostMin',
  'energyCostMax',
  'energyCostCharsPerPoint',
  'energyJudgeExtraPercent',
  'energyImageExtraPercent',
  'energyVideoExtraPercent',
  'energyLinkExtraPercent',
  'energyStickerExtraPercent',
  'energyLowThreshold',
  'energyLowPositiveMultiplier',
  'moodHighThreshold',
  'moodHighMultiplier',
  'moodLowMultiplier',
  'criticalHitTagCount',
  'criticalHitBoost',
  'tempIdleDecayHours',
  'tempIdleDecayRate',
  'importanceWeight',
  'expiredPenalty',
  'detailPriorityThreshold',
  'headlinePriorityThreshold',
  'autoRecallThreshold',
  'autoRecallRelevance',
  'autoRecallTopK',
  'autoRecallMaxLines',
  'autoRecallSimpleLines',
  'autoRecallMaxChars',
  'autoRecallSummaryChars',
  'affinityMax',
  'affinityMin',
  'injectTopK',
  'candidateCap',
  'minPerClass',
  'relevanceThreshold',
  'emotionRecallBoost',
  'baseDecayPerDay',
  'sideDecayMultiplier',
  'sideMemoryDecayMultiplier',
  'sideAttentionAffinityBias',
  'sourceCredibilityAffinityBias',
  'negativeAcceleration',
  'backgroundFloor',
  'continuousWindowMinutes',
  'saturationStep',
  'saturationCap',
  'emotionAdaptationStep',
  'emotionAdaptationCap',
  'positiveBias',
  'localZeroMaxChars',
  'fallbackMaxChars',
  'fallbackDailyQuota',
  'learnedZeroThreshold',
  'reviewAttempts',
  'reviewQueueMax',
  'maxLearnedZero',
  'baseWeight',
  'deltaWeight',
  'thirdPartyDiscount',
  'thirdPartyDecayMultiplier',
  'personTTLDays',
  'personHeardTTLDays',
  'personArchiveAffinity',
  'personArchivePriority',
  'personDecayPerDay',
  'personBackgroundDecayMultiplier',
  'maxPersons',
]);

/** Validate one runtime setting; returns undefined for an unknown value. */
function clampOption(key, raw) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return undefined;
  switch (key) {
    case 'affinityMax': return Math.max(1, value);
    case 'affinityMin': return Math.min(-1, value);
    case 'dailyGreetingQuota':
    case 'dailyZeroQuota': return Math.max(-1, Math.trunc(value));
    case 'dailyBackgroundGainCap': return Math.max(0, Math.min(200, value));
    case 'backgroundBonus': return [0, 1, 3, 5].includes(value) ? value : 1;
    case 'backgroundScale': return Math.max(0, Math.min(1, value));
    case 'greetingBonus': return Math.max(0, Math.min(5, Math.round(value * 2) / 2));
    case 'moodEnabled': return Boolean(value);
    case 'moodPeak': return Math.max(10, Math.min(1000, value));
    case 'moodPerDelta': return Math.max(0, Math.min(10, value));
    case 'moodZeroStep': return Math.max(0, Math.min(20, value));
    case 'moodStepMax': return Math.max(1, Math.min(50, value));
    case 'moodDecayPerHour': return Math.max(0, Math.min(200, value));
    case 'moodDecayLowMultiplier': return Math.max(0.1, Math.min(10, value));
    case 'moodDecayMidMultiplier': return Math.max(0.1, Math.min(10, value));
    case 'moodDecayHighMultiplier': return Math.max(0.1, Math.min(10, value));
    case 'moodMemoryMinPeak': return Math.max(0, Math.min(1000, value));
    case 'moodNonParticipantFactor': return Math.max(0, Math.min(1, value));
    case 'emotionV2Enabled': return Boolean(value);
    case 'emotionWindowHours': return Math.max(0.1, value);
    case 'emotionFormThreshold': return Math.max(1, value);
    case 'emotionHalfLifeHours': return Math.max(0.1, value);
    case 'emotionDecayAcceleration': return Math.max(0, value);
    case 'mixedMinShare': return Math.max(0, Math.min(0.5, value));
    case 'emotionAccelerationHours': return Math.max(0.1, value);
    case 'emotionAccelerationStep': return Math.max(0, Math.min(0.5, value));
    case 'logicalDayIdleHours': return Math.max(0.1, value);
    case 'maxLogicalDayHours': return Math.max(1, value);
    case 'dailyMinEvents': return Math.max(1, Math.trunc(value));
    case 'recallNeutralBonus': return Math.max(0, Math.min(5, value));
    case 'recallMoodBonusScale': return Math.max(0, Math.min(2, value));
    case 'recallEmotionBonusScale': return Math.max(0, Math.min(2, value));
    case 'energyMax': return Math.max(10, Math.min(500, value));
    case 'energyRecoverPerHour': return Math.max(0, Math.min(100, value));
    case 'energyCostPerMessage': return Math.max(0, Math.min(100, value));
    case 'energyCostMin': return Math.max(0, Math.min(20, value));
    case 'energyCostMax': return Math.max(1, Math.min(20, value));
    case 'energyCostCharsPerPoint': return Math.max(1, Math.min(500, value));
    case 'energyJudgeExtraPercent': return Math.max(0, Math.min(0.5, value));
    case 'energyImageExtraPercent': return Math.max(0, Math.min(0.1, value));
    case 'energyVideoExtraPercent': return Math.max(0, Math.min(0.1, value));
    case 'energyLinkExtraPercent': return Math.max(0, Math.min(0.1, value));
    case 'energyStickerExtraPercent': return Math.max(0, Math.min(0.1, value));
    case 'energyLowThreshold': return Math.max(0, Math.min(100, value));
    case 'energyLowPositiveMultiplier': return Math.max(0, Math.min(1, value));
    case 'moodHighThreshold': return Math.max(1, Math.min(100, value));
    case 'moodHighMultiplier': return Math.max(0.5, Math.min(3, value));
    case 'moodLowMultiplier': return Math.max(0.1, Math.min(1, value));
    case 'criticalHitTagCount': return Math.max(1, Math.trunc(value));
    case 'criticalHitBoost': return Math.max(0, Math.min(20, value));
    case 'tempIdleDecayHours': return Math.max(0.1, value);
    case 'tempIdleDecayRate': return Math.max(0, Math.min(1, value));
    case 'importanceWeight': return Math.max(0, Math.min(1, value));
    case 'expiredPenalty': return Math.max(0, Math.min(1, value));
    case 'detailPriorityThreshold': return Math.max(0, value);
    case 'headlinePriorityThreshold': return Math.max(0, value);
    case 'autoRecallThreshold': return Math.max(0, Math.min(1, value));
    case 'autoRecallRelevance': return Math.max(0, Math.min(1, value));
    case 'autoRecallTopK': return Math.max(1, Math.min(20, Math.trunc(value)));
    case 'autoRecallMaxLines': return Math.max(1, Math.min(20, Math.trunc(value)));
    case 'autoRecallSimpleLines': return Math.max(1, Math.min(20, Math.trunc(value)));
    case 'autoRecallMaxChars': return Math.max(100, Math.min(5000, Math.trunc(value)));
    case 'autoRecallSummaryChars': return Math.max(30, Math.min(1000, Math.trunc(value)));
    case 'injectTopK': return Math.max(1, Math.min(12, Math.trunc(value)));
    case 'candidateCap': return Math.max(1, Math.min(100, Math.trunc(value)));
    case 'minPerClass': return Math.max(1, Math.min(100, Math.trunc(value)));
    case 'relevanceThreshold': return Math.max(0, Math.min(1, value));
    case 'emotionRecallBoost': return Math.max(1, Math.min(3, value));
    case 'localZeroMaxChars': return Math.max(1, Math.trunc(value));
    case 'fallbackMaxChars': return Math.max(1, Math.trunc(value));
    case 'fallbackDailyQuota': return Math.max(-1, Math.trunc(value));
    case 'learnedZeroThreshold': return Math.max(0, Math.min(1, value));
    case 'reviewAttempts': return Math.max(1, Math.trunc(value));
    case 'reviewQueueMax': return Math.max(1, Math.min(50, Math.trunc(value)));
    case 'maxLearnedZero': return Math.max(1, Math.min(1000, Math.trunc(value)));
    case 'thirdPartyDiscount': return Math.max(0, Math.min(1, value));
    case 'thirdPartyDecayMultiplier':
    case 'personBackgroundDecayMultiplier':
    case 'sideDecayMultiplier':
    case 'sideMemoryDecayMultiplier': return Math.max(1, Math.min(20, value));
    case 'sideAttentionAffinityBias':
    case 'sourceCredibilityAffinityBias': return Math.max(0, Math.min(1, value));
    case 'personTTLDays':
    case 'personHeardTTLDays': return Math.max(1, Math.trunc(value));
    case 'personArchiveAffinity':
    case 'personArchivePriority':
    case 'personDecayPerDay': return Math.max(0, value);
    case 'maxPersons': return Math.max(1, Math.min(500, Math.trunc(value)));
    case 'baseWeight':
    case 'deltaWeight':
    case 'negativeAcceleration':
    case 'zeroCooldownMinutes':
    case 'greetingCooldownHours':
    case 'greetingBlockHours':
    case 'baseDecayPerDay':
    case 'backgroundFloor':
    case 'continuousWindowMinutes':
    case 'saturationStep':
    case 'positiveBias': return Math.max(0, value);
    case 'saturationCap': return Math.max(0.1, Math.min(1, value));
    case 'emotionAdaptationStep': return Math.max(0, Math.min(0.5, value));
    case 'emotionAdaptationCap': return Math.max(0.1, Math.min(1, value));
    default: return undefined;
  }
}

// Task/administrative replies are still zero-affinity: they answer a request
// ("don't move it", "leave it for now") without carrying a feeling about the
// other person. Keep this list narrow: "不用管我", "别管我", "算了", "随便"
// and "不行" are deliberately absent because they can be emotionally loaded.
const TASK_RE = /^(?:不用|不需要|不必|无需)(?:了|啦|吧|呢|的|搬|改|动|换|写|加|删|弄|发|查|看|说|做|处理|麻烦|谢|客气|回复|回)*(?:了|啦|吧|呢|的)*$/u;
const TASK_PHRASE_RE = /^(?:先这样|就这样|先这么着|暂时这样|暂时不用|先不用|先不|先不弄|先不改|先不动|先放着|没问题|可以的|收到收到)(?:吧|啦|了|呢)?$/u;

// Messages about the plugin/system itself are task talk, not a feeling about
// the other person. The emotional-word exclusion keeps lines such as
// "你对我好感度下降了，我很难过" out of this rule.
const META_RE = /(?:插件|token|日志|规则|判断顺序|本地判断|模型判断|代码|测试|安装|配置|参数|接口|schema|harness|任务事项|0变动|零变动|好感度变动|好感度系统|记忆库|压缩|检索)/iu;
const EMOTION_RE = /(?:喜欢|讨厌|生气|难过|开心|失望|感动|想你|爱你|恨|烦|滚|恶心|对不起|道歉|吵架|伤害|背叛|谢谢|辛苦|抱抱|亲亲|烂|垃圾|笨|蠢)/u;
// Work/UI chatter is task talk: it changes code or wording, not the
// relationship. The emotion exclusion keeps insults such as "你代码真烂"
// out of this local rule.
const WORK_RE = /(?:界面|按钮|菜单|颜色|字体|图标|置顶|截图|链接|网址|文件|路径|报错|改成|修改|修复|添加|删除|移动|选中|鼠标|像素|标签|配置|日志|版本|功能|页面|窗口|布局|样式|接口|参数|设置|代码|插件|harness|token)/iu;
const URL_RE = /(?:https?:\/\/|www\.)/iu;
// Besides the obvious emotion words, these relational verbs are the usual
// signals that a message might be an affinity event rather than task chatter.
const RELATION_RE = /(?:陪我|想你|爱你|恨你|信任|骗我|瞒我|离开|回来|答应|约定|承诺|夸我|骂我|凶我|委屈|吃醋|心疼|温暖|冷漠|敷衍)/u;
const IMMEDIATE_POSITIVE_RE = /(?:好耶|牛逼|太棒了|厉害厉害|太强了|爱死你|你真好|绝了)/u;
// "讨厌你" is deliberately absent: it is often quoted, negated, or discussed
// ("你是觉得我讨厌你"), so a substring fast path misreads meta-talk as a
// direct insult. Those messages go through model review with context instead.
const IMMEDIATE_NEGATIVE_RE = /(?:傻逼|滚开|去死|恶心|垃圾)/u;
// Canonical emotion labels. Model-provided synonyms are folded into these so
// recall can filter by a stable tag instead of arbitrary strings.
const EMOTION_GROUPS = [
  { tag: '开心', valence: 'positive', words: ['开心', '高兴', '快乐', '愉快', '兴奋', '乐呵', '哈哈'] },
  { tag: '感动', valence: 'positive', words: ['感动', '暖心', '温暖', '贴心'] },
  { tag: '喜欢', valence: 'positive', words: ['喜欢', '心动', '好感', '爱你'] },
  { tag: '安心', valence: 'positive', words: ['安心', '放心', '踏实', '安全'] },
  { tag: '期待', valence: 'positive', words: ['期待', '盼望', '憧憬'] },
  { tag: '满足', valence: 'positive', words: ['满足', '舒服', '惬意'] },
  { tag: '骄傲', valence: 'positive', words: ['骄傲', '自豪', '得意'] },
  { tag: '生气', valence: 'negative', words: ['生气', '愤怒', '火大', '气死', '恼火', '不爽'] },
  { tag: '难过', valence: 'negative', words: ['难过', '伤心', '悲伤', '低落', '想哭', '哭'] },
  { tag: '失望', valence: 'negative', words: ['失望', '寒心', '心凉'] },
  { tag: '委屈', valence: 'negative', words: ['委屈', '冤枉'] },
  { tag: '吃醋', valence: 'negative', words: ['吃醋', '嫉妒', '酸了'] },
  { tag: '焦虑', valence: 'negative', words: ['焦虑', '担心', '紧张', '压力', '不安'] },
  { tag: '害怕', valence: 'negative', words: ['害怕', '恐惧', '吓到'] },
  { tag: '尴尬', valence: 'negative', words: ['尴尬', '社死', '丢脸'] },
  { tag: '疲惫', valence: 'negative', words: ['疲惫', '好累', '很累', '累了', '累死', '辛苦', '好困', '困了', '很困'] },
  { tag: '讨厌', valence: 'negative', words: ['讨厌', '烦', '恶心', '反感'] },
  { tag: '受伤', valence: 'negative', words: ['受伤', '刺痛', '被伤'] },
  { tag: '平静', valence: 'neutral', words: ['平静', '淡然', '冷静'] },
];

/** Three levels of the same memory: headline, compact summary, full detail. */
export function buildMemoryLayers(summary, detail = '', tags = [], raw = '') {
  const clean = String(summary ?? '').trim();
  const rawText = String(raw ?? '').trim();
  const full = rawText || String(detail ?? '').trim() || clean;
  const headline = clean.length > 24 ? `${clean.slice(0, 24)}…` : clean;
  const half = full.length > 32 ? `${full.slice(0, Math.ceil(full.length * 0.7))}…` : full;
  const tagList = Array.isArray(tags) ? tags : [];
  const tagLine = tagList.join(' / ') || headline;
  return {
    L0: full.slice(0, 4000),
    L1: half.slice(0, 1200),
    L2: clean.slice(0, 400),
    L3: tagLine,
    headline,
    summary: clean,
    detail: full.slice(0, 4000),
    layerTags: {
      L1: absoluteTags(full, 8),
      L2: absoluteTags(clean, 5),
      L3: tagList.slice(0, 8),
    },
  };
}

/** Extract only words that literally occur in the text; never synonyms. */
const TAG_LEXICON = Object.freeze({
  人物: new Set(['我', '你', '您', '他', '她', '它', '我们', '你们', '他们', '自己', '用户', '朋友', '老师', '同学', '同事', '成员', '管理员', '孩子', '父母', '妈妈', '爸爸']),
  物件: new Set(['按钮', '文件', '图片', '卡片', '窗口', '链接', '消息', '日志', '记忆', '标签', '功能', '界面', '面板', '输入框', '引用条', '状态', '数据', '记录', '对话', '模型', '插件', '系统', '设备', '手机', '电脑']),
  动词: new Set(['看', '说', '做', '改', '开', '关', '发', '收', '想', '要', '给', '拿', '走', '来', '去', '用', '加', '删', '查', '写', '读', '听', '问', '答', '选', '点', '拖', '放', '修', '装', '卸', '恢复', '保存', '切换', '压缩', '提取', '合并', '触发', '判断', '调用', '显示', '隐藏', '记得', '忘记', '喜欢', '讨厌']),
  形容词: new Set(['好', '坏', '快', '慢', '大', '小', '新', '旧', '难', '易', '高', '低', '长', '短', '多', '少', '对', '错', '真', '假', '正', '负', '开心', '难过', '平静', '漂亮', '糟糕', '重要']),
  副词: new Set(['很', '都', '也', '就', '才', '还', '再', '又', '已经', '马上', '正在', '一直', '只', '太', '更', '最', '不', '没', '一起', '刚刚', '仍然']),
  介词: new Set(['在', '从', '对', '把', '被', '给', '跟', '向', '于', '为', '关于', '按照', '通过']),
});

const ASCII_TAG_STOP = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'these', 'those', 'from', 'your', 'you',
  'are', 'was', 'were', 'not', 'but', 'have', 'has', 'had', 'will', 'would', 'can',
  'could', 'should', 'about', 'into', 'than', 'then', 'there', 'here', 'what', 'when',
  'where', 'which', 'who', 'how', 'why', 'all', 'any', 'some', 'just', 'very', 'also',
]);

function cleanDiaryLine(text) {
  return String(text ?? '')
    .replace(/^（[^）]*）\s*/u, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A day reads like a diary, not a statistics row. Hard cap 150 chars. */
function buildDayDiary(dayKey, members, limit = 150) {
  const seen = new Set();
  const lines = [];
  for (const member of members) {
    const line = cleanDiaryLine(member?.summary);
    if (!line || line.length < 6 || seen.has(line)) continue;
    if (/^(零事件|0事件|无|没有)/u.test(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  const picked = [];
  if (lines.length > 0) {
    const wanted = Math.min(6, lines.length);
    const step = Math.max(1, Math.floor(lines.length / wanted));
    for (let index = 0; index < lines.length && picked.length < wanted; index += step) {
      picked.push(lines[index]);
    }
  }
  const date = /^\d{4}-(\d{2})-(\d{2})$/u.exec(String(dayKey));
  const prefix = date ? `${Number(date[1])}月${Number(date[2])}日：` : `${dayKey}：`;
  const body = picked.length > 0 ? picked.join('；') : '这一天没有留下可读的零事件。';
  const text = `${prefix}${body}`;
  return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text;
}

/** Entity-only index: names, products, paths. Never raw sentences. */
function buildDayEntities(members, limit = 30) {
  const out = [];
  const seen = new Set();
  const generic = new Set(['用户', '我', '你', '您', '他', '她', '它', '我们', '你们', '他们', '自己', '有人', '别人']);
  const push = (value) => {
    const text = String(value ?? '').trim();
    if (!text || seen.has(text) || out.length >= limit) return;
    if (generic.has(text) || ASCII_TAG_STOP.has(text.toLowerCase())) return;
    if (/^[0-9a-f]{12,}$/iu.test(text) || text.includes('_')) return;
    seen.add(text);
    out.push(text);
  };
  for (const member of members) {
    for (const tag of member?.eventTags ?? []) {
      const raw = String(tag ?? '');
      if (!/^(?:专有名词|名称|人物):/u.test(raw)) continue;
      push(raw.slice(raw.indexOf(':') + 1));
    }
    const text = `${member?.summary ?? ''} ${member?.raw ?? ''}`;
    for (const token of text.match(/[A-Za-z][A-Za-z0-9.+ -]{1,24}|[A-Za-z]:\\[^\s，。；]+/gu) ?? []) {
      push(token);
    }
  }
  return out;
}

function categorizeWord(word) {
  if (/^[A-Za-z][A-Za-z0-9_.-]*$|^\d+$/u.test(word)) return '专有名词';
  for (const [category, words] of Object.entries(TAG_LEXICON)) {
    if (words.has(word)) return category;
  }
  if (/(?:公司|大学|城市|先生|女士)$/u.test(word)) return '名称';
  return '名词';
}

export function absoluteTags(text, limit = 8) {
  const raw = String(text ?? '');
  const stop = new Set(['我们', '你们', '他们', '这个', '那个', '就是', '然后', '现在', '可以', '一个', '什么', '怎么', '因为', '所以', '但是', '如果', '已经', '还是', '不是', '没有', '自己', '这样', '那样', '时候', '今天', '昨天', '明天', '晚上', '早上', '中午', '还要', '之后', '的', '了', '着', '过', '吗', '呢', '吧', '啊', '呀', '和', '与', '或']);
  const seen = new Set();
  const tags = [];
  const push = (word, category) => {
    const clean = String(word ?? '').trim();
    if (!clean || stop.has(clean) || seen.has(clean)) return;
    seen.add(clean);
    tags.push(`${category}:${/^[A-Za-z0-9]/.test(clean) ? clean.toLowerCase() : clean}`);
  };
  const quoted = raw.match(/[「“"]([^」”"]{2,12})[」”"]/gu) ?? [];
  for (const value of quoted) push(value.slice(1, -1), '名称');
  let segmenter = null;
  try {
    segmenter = typeof Intl !== 'undefined' && Intl.Segmenter
      ? new Intl.Segmenter('zh', { granularity: 'word' })
      : null;
  } catch {
    segmenter = null;
  }
  if (segmenter) {
    for (const part of segmenter.segment(raw)) {
      if (!part.isWordLike) continue;
      if (tags.length >= limit) return tags;
      const category = categorizeWord(part.segment);
      if (['副词', '介词'].includes(category) && part.segment.length < 2) continue;
      push(part.segment, category);
    }
    return tags;
  }
  // Conservative fallback when Intl.Segmenter is unavailable.
  const cjk = raw.replace(/[^\u3400-\u9fff]/gu, '');
  for (let index = 0; index < cjk.length - 1; index += 1) {
    push(cjk.slice(index, index + 2), '名词');
    if (tags.length >= limit) return tags;
  }
  for (const word of raw.match(/[A-Za-z][A-Za-z0-9_]{1,30}|\d{1,8}/gu) ?? []) {
    push(word, '专有名词');
    if (tags.length >= limit) return tags;
  }
  return tags;
}

const RECALL_INTENT_RE = /(?:你(?:还)?记得|还记得|记不记得|记得吗|忘了|忘记|上次|之前(?:说过|那个|那件|的事|提到)|以前(?:说过|那个|那件|的事)|说过|提过|回忆一下|回忆回忆|帮我回忆|那个事|那件事)/u;

export function detectRecallIntent(text = '') {
  return RECALL_INTENT_RE.test(String(text ?? ''));
}

/** Fold arbitrary model tags / summary wording into canonical emotion labels. */
export function normalizeEmotionTags(tags = [], summary = '') {
  const found = [];
  const add = (tag) => {
    if (tag && !found.includes(tag)) found.push(tag);
  };
  for (const raw of Array.isArray(tags) ? tags : []) {
    const text = String(raw ?? '').trim();
    if (!text) continue;
    const group = EMOTION_GROUPS.find((entry) => entry.tag === text
      || entry.words.some((word) => text.includes(word)));
    if (group) add(group.tag);
    else add(text.slice(0, 12));
  }
  if (found.length === 0) {
    for (const group of EMOTION_GROUPS) {
      if (group.words.some((word) => String(summary ?? '').includes(word))) add(group.tag);
    }
  }
  const valence = emotionValenceOf(found);
  const intensity = /(?:极度|非常|强烈|超级|特别|太)/u.test(`${(tags ?? []).join(' ')} ${summary ?? ''}`) ? 2 : 1;
  return { tags: found.slice(0, 6), valence, intensity };
}

const TAG_OPPOSITES = Object.freeze([
  ['开心', '难过'],
  ['喜欢', '讨厌'],
  ['信任', '怀疑'],
  ['轻松', '焦虑'],
  ['期待', '失望'],
  ['骄傲', '羞愧'],
  ['感动', '冷漠'],
]);

/** Keep one side of a direct emotional contradiction; cap and dedupe tags. */
export function resolveTagConflicts(tags = [], delta = 0) {
  const result = [...new Set((Array.isArray(tags) ? tags : [])
    .map((tag) => String(tag ?? '').trim())
    .filter(Boolean))].slice(0, 6);
  for (const [positive, negative] of TAG_OPPOSITES) {
    const hasPositive = result.includes(positive);
    const hasNegative = result.includes(negative);
    if (!hasPositive || !hasNegative) continue;
    const sign = Math.sign(Number(delta) || 0);
    const drop = sign > 0 ? negative : sign < 0 ? positive : null;
    if (drop) {
      const index = result.indexOf(drop);
      if (index >= 0) result.splice(index, 1);
    } else {
      // Neutral event: preserve the first expressed orientation.
      const keep = result.indexOf(positive) < result.indexOf(negative) ? negative : positive;
      const index = result.indexOf(keep);
      if (index >= 0) result.splice(index, 1);
    }
  }
  return result;
}

/** positive / negative / mixed / neutral from canonical tags. */
export function emotionValenceOf(tags = []) {  let positive = 0;
  let negative = 0;
  for (const tag of Array.isArray(tags) ? tags : []) {
    const group = EMOTION_GROUPS.find((entry) => entry.tag === tag);
    if (group?.valence === 'positive') positive += 1;
    if (group?.valence === 'negative') negative += 1;
  }
  if (positive > 0 && negative > 0) return 'mixed';
  if (positive > 0) return 'positive';
  if (negative > 0) return 'negative';
  return 'neutral';
}

const REPEATED_RE = /^([\u3400-\u9fff])\1+$/u;

// Real greetings are their own category: "早上好 / 中午好 / 晚安" are social
// openers, not bare acknowledgements, and get the tighter daily quota.
const GREETING_RE = /^(?:早上好|早安|中午好|下午好|晚上好|晚安|早|在吗|嗨|hi|hello|hey|你好|您好|哈喽)(?:呀|啊|鸭|啦|哦|喽|咯)?$/iu;
const GREETING_PREFIX_RE = /^(?:你好|您好|嗨|哈喽|hello|hi)[，,！!。\s]*(?:今天|天气|吃饭|吃了吗|在干嘛|忙吗|早上|中午|晚上|周末|最近|好久不见|睡了吗|下雨|晴天|太阳)/iu;
const MEAL_GREETING_RE = /(?:吃(?:早|午|晚)?饭了吗|吃(?:早|午|晚)饭了没|(?:早|午|晚)饭吃了吗|吃过了吗)/iu;
const CHAT_RE = /(?:今天天气|天气不错|吃(?:早|午|晚)?饭了吗|吃(?:早|午|晚)饭了没|(?:早|午|晚)饭吃了吗|吃过了吗|你呢|睡了吗|在干嘛|忙吗|周末|下雨|晴天|太阳|好久不见|最近怎么样|最近好吗)/iu;
const LIFE_EVENT_RE = /(?:升职|加薪|考试|生病|住院|去世|结婚|离婚|生日|搬家|旅行|面试|辞职|怀孕|生娃|分手|受伤)/u;

const ZERO_CATEGORY = Object.freeze({
  empty: 'filler',
  'punctuation-only': 'filler',
  'repeated-char': 'filler',
  'repeated-digit': 'filler',
  acknowledgement: 'ack',
  'bare-reply': 'ack',
  greeting: 'greeting',
  'task-reply': 'task',
  'meta-task': 'meta',
  'work-task': 'task',
  chat: 'chat',
  'learned-zero': 'chat',
});

/** Categories that share a short per-category cooldown; task/meta only have a daily cap. */
const COOLDOWN_CATEGORIES = new Set(['ack', 'greeting', 'filler']);

function categoryOfZero(reason) {
  return ZERO_CATEGORY[reason] ?? 'meta';
}

/**
 * P0 weights: filler/ack/greeting are relationship noise and must not farm
 * affinity. Only substantive zero-delta interaction (chat/task/meta) scores.
 */
const ZERO_WEIGHT = Object.freeze({
  filler: 0,
  ack: 0,
  greeting: 0,
  chat: 1,
  task: 1,
  // System/design discussion is real interaction but not relationship
  // substance; it counts at a reduced weight instead of a full point.
  meta: 0.3,
});

/** Content weights for a day's recall quality; 0-event material is cheaper. */
const RECALL_CONTENT_WEIGHT = Object.freeze({ positive: 1, negative: 1, zero: 0.3 });

/** Number of substantive zero events that makes a full day/streak. */
const ZERO_FULL_N = 10;
/** Incompleteness penalty: an unfinished window scores less than a full one. */
const ZERO_PARTIAL_PENALTY = 0.3;

function zeroScoreOfCounts(counts = {}) {
  let weighted = 0;
  let effective = 0;
  for (const [category, raw] of Object.entries(counts)) {
    const count = Number(raw) || 0;
    if (count <= 0) continue;
    const weight = ZERO_WEIGHT[category] ?? 0;
    weighted += count * weight;
    if (weight > 0) effective += count;
  }
  const completeness = Math.min(1, effective / ZERO_FULL_N);
  let score = weighted / ZERO_FULL_N - (1 - completeness) * ZERO_PARTIAL_PENALTY;
  if (weighted >= 1) score = Math.max(0.1, score);
  return {
    weighted: Number(weighted.toFixed(3)),
    effective,
    score: Number(Math.max(0, Math.min(1, score)).toFixed(3)),
  };
}

function zeroCountsFromEvents(events = []) {
  const counts = {};
  for (const event of events) {
    const category = categoryOfZero(event?.zeroReason ?? 'chat');
    counts[category] = (counts[category] ?? 0) + 1;
  }
  return counts;
}

function addZeroCounts(target = {}, counts = {}) {
  for (const [category, raw] of Object.entries(counts)) {
    const count = Number(raw) || 0;
    if (count > 0) target[category] = (Number(target[category]) || 0) + count;
  }
  return target;
}

function subtractZeroCounts(total = {}, used = {}) {
  const result = {};
  for (const [category, raw] of Object.entries(total)) {
    const left = (Number(raw) || 0) - (Number(used[category]) || 0);
    if (left > 0) result[category] = left;
  }
  return result;
}

const ZERO_CATEGORY_LABEL = Object.freeze({
  filler: '填充',
  ack: '应答',
  greeting: '寒暄',
  chat: '闲聊',
  task: '任务',
  meta: '系统讨论',
});

function zeroCategoryText(counts = {}) {
  const parts = Object.entries(counts)
    .filter(([, count]) => Number(count) > 0)
    .map(([category, count]) => `${ZERO_CATEGORY_LABEL[category] ?? category} ${count}`);
  return parts.length > 0 ? parts.join(' / ') : '无实质互动';
}

/** Result of a local zero-delta check. */
export function isLocalZero(rawText, options = {}) {
  const maxChars = options.localZeroMaxChars ?? DEFAULTS.localZeroMaxChars;
  const metaMaxChars = options.metaMaxChars ?? DEFAULTS.metaMaxChars;
  const text = String(rawText ?? '').trim();
  if (text.length === 0) return { zero: true, reason: 'empty' };

  const compact = text.replace(/[\s\p{P}\p{S}]/gu, '');
  if (compact.length === 0) return { zero: true, reason: 'punctuation-only' };
  if (REPEATED_RE.test(compact)) return { zero: true, reason: 'repeated-char' };
  if (/^6+$/u.test(compact)) return { zero: true, reason: 'repeated-digit' };
  if (GREETING_RE.test(compact)) return { zero: true, reason: 'greeting' };
  if (text.length <= 40 && MEAL_GREETING_RE.test(compact) && !EMOTION_RE.test(compact)) {
    return { zero: true, reason: 'greeting' };
  }
  if (text.length <= 40 && GREETING_PREFIX_RE.test(compact) && !EMOTION_RE.test(compact)) {
    return { zero: true, reason: 'greeting' };
  }
  if (ACK_RE.test(compact)) return { zero: true, reason: 'acknowledgement' };
  if (TASK_RE.test(compact) || TASK_PHRASE_RE.test(compact)) return { zero: true, reason: 'task-reply' };

  // Conservative catch for two- or three-character bare replies such as
  // "在的", "好呀", "行的". Anything carrying new content is left to the model.
  if (compact.length <= maxChars && /^(?:好|行|对|是|在|嗯|哦|哈|可以)(?:的|呀|啊|吧|呢|了)?$/u.test(compact)) {
    return { zero: true, reason: 'bare-reply' };
  }

  // A long message can still be task talk, but only an explicit system/meta
  // vocabulary and the absence of emotion words lets it pass; general long
  // prose always goes to the model.
  if (text.length <= metaMaxChars && META_RE.test(compact) && !EMOTION_RE.test(compact)) {
    return { zero: true, reason: 'meta-task' };
  }
  if (text.length <= metaMaxChars && URL_RE.test(text) && !EMOTION_RE.test(compact)) {
    return { zero: true, reason: 'work-task' };
  }
  if (text.length <= metaMaxChars && WORK_RE.test(compact) && !EMOTION_RE.test(compact)) {
    return { zero: true, reason: 'work-task' };
  }
  if (compact.length <= 40 && CHAT_RE.test(compact)
    && !LIFE_EVENT_RE.test(compact) && !EMOTION_RE.test(compact)) {
    return { zero: true, reason: 'chat' };
  }

  return { zero: false, reason: 'candidate' };
}

/** Punctuation intensity: one "!" may be learned, stacked symbols always go to the model. */
export function punctuationProfile(rawText) {
  const text = String(rawText ?? '');
  const exclaim = (text.match(/[!！]/gu) ?? []).length;
  const question = (text.match(/[?？]/gu) ?? []).length;
  const ellipsis = /(?:\.{3,}|。{2,}|…{2,})/u.test(text);
  const stacked = exclaim >= 2 || question >= 2 || ellipsis || (exclaim > 0 && question > 0);
  const single = exclaim === 1 && question === 0 && !ellipsis;
  return {
    exclaim,
    question,
    ellipsis,
    stacked,
    single,
    category: stacked ? 'stacked' : single ? 'single-exclaim' : 'none',
  };
}

/** Whether a non-local message carries enough emotional/relational signal to
 * deserve a model judgment instead of being silently fallback-zeroed. */
export function looksLikeAffinityCandidate(rawText) {
  const text = String(rawText ?? '').trim();
  if (text.length === 0) return false;
  if (isLocalZero(text).zero) return false;
  return EMOTION_RE.test(text) || RELATION_RE.test(text);
}

/** Strip whitespace and punctuation so fingerprints ignore formatting noise. */
export function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

/** Stable 32-bit FNV-1a fingerprint; not cryptographic, only for de-duplication. */
export function fingerprintOf(text) {
  const normalized = normalizeText(text);
  let hash = 0x811c9dc5;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(16).padStart(8, '0')}:${normalized.length}`;
}

/** Clamp a finite number into a range. */
export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Round a saturated delta down at exact .5, preserving a non-zero sign. */
export function roundDelta(value) {
  if (!Number.isFinite(value) || value === 0) return 0;
  const rounded = Math.floor(Math.abs(value) + 0.5 - 1e-9);
  return Math.sign(value) * Math.max(1, rounded);
}

/** Positive/neutral and negative relationships are two independent ladders. */
export function prioritySideOf(total) {
  return Number(total) < 0 ? 'negative' : 'positive';
}

/**
 * Person-priority ceiling unlocked by the affinity total *on its own side*.
 * A positive person is ranked only against other positive people, and a
 * negative person only against other negative people; the two ladders never
 * compete for the same slots.
 */
export function priorityTierOf(total, options = {}) {
  const thresholds = options.priorityCapThresholds ?? DEFAULTS.priorityCapThresholds;
  const tiers = options.priorityCapTiers ?? DEFAULTS.priorityCapTiers;
  const value = Number(total) || 0;
  const side = prioritySideOf(value);
  const magnitude = side === 'negative' ? -value : value;
  let cap = tiers[0] ?? 20;
  for (let index = 0; index < thresholds.length && index < tiers.length; index += 1) {
    if (magnitude >= thresholds[index]) cap = tiers[index];
  }
  return { side, cap, magnitude };
}

export function priorityCapOf(total, options = {}) {
  return priorityTierOf(total, options).cap;
}

/**
 * One human-readable attitude tier derived only from the affinity total.
 * Thresholds scale with the configured ceiling, so raising the cap to 200
 * keeps the same seven bands instead of compressing everything above 80.
 */
export function attitudeOf(total, maxAffinity = DEFAULTS.affinityMax) {
  const span = Number.isFinite(maxAffinity) && maxAffinity > 0 ? maxAffinity : 100;
  const ratio = total / span;
  if (ratio >= 0.95) return { tier: 'spouse', label: '夫妻', hint: '老公老婆那样，黏、护、管' };
  if (ratio >= 0.55) return { tier: 'lover', label: '恋人', hint: '恋人语气，会撒娇、会说想他' };
  if (ratio >= 0.40) return { tier: 'crush', label: '心动', hint: '话变软，会试探、会吃味' };
  if (ratio >= 0.25) return { tier: 'close', label: '亲近', hint: '语气自然亲近，会更主动' };
  if (ratio >= 0.12) return { tier: 'friend', label: '朋友', hint: '朋友语气，熟但留分寸' };
  if (ratio >= 0.04) return { tier: 'familiar', label: '熟人', hint: '点头之交，客气里有点熟' };
  if (ratio >= 0) return { tier: 'acquaintance', label: '认识', hint: '客气、保持距离' };
  if (ratio >= -0.15) return { tier: 'distant', label: '疏远', hint: '话少，不主动' };
  if (ratio >= -0.45) return { tier: 'cold', label: '冷淡', hint: '明显疏离，回应更短' };
  return { tier: 'wary', label: '戒备', hint: '防备，不轻易接受示好' };
}

/** Build the base priority before decay. */
export function basePriorityOf(delta, saturationFactor = 1, options = {}) {
  const baseWeight = options.baseWeight ?? DEFAULTS.baseWeight;
  const deltaWeight = options.deltaWeight ?? DEFAULTS.deltaWeight;
  const positiveBias = options.positiveBias ?? DEFAULTS.positiveBias;
  const magnitude = Math.abs(delta);
  let priority = baseWeight + magnitude * deltaWeight;
  if (delta > 0) priority *= 1 + positiveBias;
  return priority * clamp(saturationFactor, 0.5, 1);
}

/** Token set used by the local relevance scorer (CJK bigrams + Latin words). */
export function tokenSet(text) {
  const normalized = String(text ?? '').toLowerCase();
  const tokens = new Set();
  const latin = normalized.match(/[a-z0-9_]{2,}/g) ?? [];
  for (const word of latin) tokens.add(word);
  const cjk = normalized.replace(/[^\u3400-\u9fff]/gu, '');
  for (let index = 0; index < cjk.length - 1; index += 1) tokens.add(cjk.slice(index, index + 2));
  if (cjk.length === 1) tokens.add(cjk);
  for (const stop of ['的', '了', '是', '我', '你', '他', '她', '在', '有', '和', '就', '不', '也', '很', '吗', '呢', '啊', '吧']) {
    tokens.delete(stop);
  }
  return tokens;
}

/** Share of the query's tokens that appear in the text; catches short-but-specific matches. */
export function queryCoverageOf(query, summary) {
  const q = tokenSet(query);
  const s = tokenSet(summary);
  if (q.size === 0) return 1;
  if (s.size === 0) return 0;
  let intersection = 0;
  for (const token of q) if (s.has(token)) intersection += 1;
  return clamp(intersection / q.size, 0, 1);
}

/** Local cosine-ish relevance in [0, 1], cheap enough for every recall. */
export function relevanceOf(query, summary) {
  const q = tokenSet(query);
  const s = tokenSet(summary);
  if (q.size === 0) return 1;
  if (s.size === 0) return 0;
  let intersection = 0;
  for (const token of q) if (s.has(token)) intersection += 1;
  let score = intersection / Math.sqrt(q.size * s.size);
  if (normalizeText(summary).includes(normalizeText(query))) score = Math.max(score, 0.9);
  return clamp(score, 0, 1);
}

/** Infer a knowledge kind from its wording when the model did not pass one. */
export function inferKnowledgeKind(text, scope = 'person') {
  const value = String(text ?? '');
  if (/(?:必须|不要|禁止|规则|默认|上限|优先|只能|统一|不能|务必)/u.test(value)) return 'rule';
  if (/(?:决定|定了|采用|改成|确定用|选择)/u.test(value)) return 'decision';
  if (/(?:喜欢|讨厌|不喜欢|偏好|习惯|爱吃|爱看|受不了)/u.test(value)) return 'preference';
  if (/(?:教训|学到|下次要|经验)/u.test(value)) return 'lesson';
  return scope === 'project' ? 'rule' : 'fact';
}

/** Stable topic slug used to group same-kind knowledge. */
export function inferKnowledgeTopic({ scope = 'person', project = null, key = null, tags = [], text = '' } = {}) {
  const firstTag = (Array.isArray(tags) ? tags : [])
    .map((tag) => String(tag).trim())
    .find((tag) => tag && !['项目', '规则', '偏好', '事实', '人物', '通用'].includes(tag));
  if (firstTag) return firstTag.slice(0, 24);
  const parts = String(key ?? '').split('.').filter(Boolean);
  if (parts.length >= 3 && parts[0] === 'project') return parts[2].slice(0, 24);
  const value = String(text ?? '');
  const known = [
    ['好感度', /好感|affinity|分数/u],
    ['记忆', /记忆|召回|压缩/u],
    ['日志', /日志|完整性|哈希/u],
    ['知识', /知识|knowledge/u],
    ['界面', /界面|按钮|页面|UI/ui],
    ['配置', /配置|参数|设置/u],
  ];
  for (const [topic, pattern] of known) if (pattern.test(value)) return topic;
  return project ? String(project).slice(0, 24) : '未分类';
}

/** Stability in days grows with repeated evidence, not with a single loud event. */
export function knowledgeStabilityDays(record = {}) {
  const kind = KNOWLEDGE_KINDS.includes(record.kind) ? record.kind : 'fact';
  const base = KNOWLEDGE_STABILITY_DAYS[kind] ?? KNOWLEDGE_STABILITY_DAYS.other;
  const evidence = Array.isArray(record.evidence) ? record.evidence : [];
  const strong = evidence.filter((item) => Number(item?.weight ?? 0) >= 1).length;
  const weakScale = strong === 0 ? 0.5 : 1;
  const useCount = Math.max(0, Number(record.useCount ?? 0));
  const reinforcement = 1
    + Math.min(6, Math.max(0, strong - 1)) * 0.15
    + Math.min(10, useCount) * 0.03;
  return Math.max(14, Math.round(base * weakScale * reinforcement));
}

/** Confidence at read time; the stored confidence is the freshly reinforced one. */
export function effectiveKnowledgeConfidence(record = {}, now = Date.now()) {
  const stored = clamp(Number(record.confidence ?? 0), 0, 1);
  if (record.decayPolicy === 'none') return Number(stored.toFixed(3));
  const last = Date.parse(record.lastSeenAt ?? record.firstSeenAt ?? '');
  if (!Number.isFinite(last)) return Number(stored.toFixed(3));
  const ageDays = Math.max(0, (now - last) / 86_400_000);
  const stability = Math.max(1, Number(record.stabilityDays ?? knowledgeStabilityDays(record)));
  const factor = 0.5 ** (ageDays / stability);
  return Number((0.08 + (stored - 0.08) * factor).toFixed(3));
}

/** True when two rows describe the same conclusion closely enough to merge. */
export function similarKnowledgeText(a, b) {
  const left = normalizeText(a);
  const right = normalizeText(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const leftNegated = /(?:不|没|无|别|勿)/u.test(left);
  const rightNegated = /(?:不|没|无|别|勿)/u.test(right);
  if (leftNegated !== rightNegated) return false;
  const leftTokens = tokenSet(left);
  const rightTokens = tokenSet(right);
  if (leftTokens.size === 0 || rightTokens.size === 0) return false;
  let intersection = 0;
  for (const token of leftTokens) if (rightTokens.has(token)) intersection += 1;
  const union = leftTokens.size + rightTokens.size - intersection;
  return union > 0 && intersection / union >= 0.72;
}

/** Parse a relative time window from a recall query. */
export function parseTimeRange(query, now = Date.now()) {
  const text = String(query ?? '');
  const dayStart = (offsetDays = 0) => {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() + offsetDays);
    return date.getTime();
  };
  const cnNumber = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const numberFrom = (raw) => {
    if (/^\d+$/.test(String(raw))) return Number(raw);
    const chars = [...String(raw)];
    if (chars.length === 1) return cnNumber[chars[0]] ?? 1;
    if (chars[0] === '十') return 10 + (cnNumber[chars[1]] ?? 0);
    if (chars[1] === '十') return (cnNumber[chars[0]] ?? 1) * 10 + (cnNumber[chars[2]] ?? 0);
    return 1;
  };
  let match;
  if ((match = text.match(/(?:昨天|昨日)(?:晚上|夜里|晚)/u))) {
    return { start: dayStart(-1) + 18 * 3_600_000, end: dayStart(0), label: '昨晚' };
  }
  if ((match = text.match(/昨天|昨日/u))) {
    return { start: dayStart(-1), end: dayStart(0), label: '昨天' };
  }
  if ((match = text.match(/(?:今天|今日)(?:晚上|夜里|晚)/u))) {
    return { start: dayStart(0) + 18 * 3_600_000, end: Math.min(now, dayStart(1)), label: '今晚' };
  }
  if ((match = text.match(/今天|今日/u))) {
    return { start: dayStart(0), end: now, label: '今天' };
  }
  if ((match = text.match(/上周|上个星期/u))) {
    return { start: dayStart(-7), end: dayStart(0), label: '上周' };
  }
  if ((match = text.match(/上个月|上月/u))) {
    const date = new Date(now);
    date.setDate(1);
    date.setHours(0, 0, 0, 0);
    const end = date.getTime();
    date.setMonth(date.getMonth() - 1);
    return { start: date.getTime(), end, label: '上个月' };
  }
  if ((match = text.match(/(\d+|[一两二三四五六七八九十]+)\s*个?\s*(?:小时|钟头)前/u))) {
    const hours = numberFrom(match[1]);
    return { start: now - hours * 3_600_000, end: now, label: `${hours} 小时前` };
  }
  if ((match = text.match(/(\d+|[一两二三四五六七八九十]+)\s*分钟前/u))) {
    const minutes = numberFrom(match[1]);
    return { start: now - minutes * 60_000, end: now, label: `${minutes} 分钟前` };
  }
  if (/刚才|刚刚/u.test(text)) {
    return { start: now - 15 * 60_000, end: now, label: '刚才' };
  }
  return null;
}

/** Expand a memory into the text that recall is allowed to match. */
export function searchableMemoryText(memory) {
  return [
    memory?.summary,
    memory?.layers?.L0,
    memory?.layers?.L2,
    memory?.layers?.L3,
    ...(Array.isArray(memory?.eventTags) ? memory.eventTags : []),
    ...(Array.isArray(memory?.entityTags) ? memory.entityTags : []),
    ...(Array.isArray(memory?.layers?.layerTags?.L1) ? memory.layers.layerTags.L1 : []),
    ...(Array.isArray(memory?.layers?.layerTags?.L2) ? memory.layers.layerTags.L2 : []),
    ...(Array.isArray(memory?.members)
      ? memory.members.map((member) => `${member.at ?? ''} ${member.tag ?? ''} ${member.summary ?? ''} ${(member.eventTags ?? []).join(' ')}`)
      : []),
  ].filter(Boolean).join(' ');
}

/** Empty durable state; every field is plain JSON. */
export function emptyState() {
  return {
    version: 1,
    persons: {},
    memories: [],
    // Same-day zero events waiting for the day settlement. They are a staging
    // layer, not affinity memories: recallable before settlement, rolled into
    // one period_day row afterwards. No count cap: settlement is the drain.
    pendingZero: {},
    // Derived knowledge; each row points at the event/memory that supports it.
    knowledge: [],
    // Memo layer: actionable reminders, separate from knowledge and memories.
    // Scope is either "global" (not tied to one person) or "person".
    memos: [],
    // Self-profile: my understanding of myself, never an affinity target.
    self: { entries: [] },
    streaks: {},
    daily: {},
    greetings: {},
    mood: { offset: 0, episode: null, lastAt: null },
    energy: { value: 100, lastAt: null },
    moodEma: 0,
    moodEmaAt: null,
    emotionV2: {
      particles: [], constituents: [], stacks: 0, startedAt: null, lastAt: null,
      tempAffinity: 0, tempLastDelta: 0, tempPeak: 0, tempTags: [],
      tempStartedAt: null, tempLastAt: null, tempSign: 0, tempFixed: 0, tempFixLevel: 0,
    },
    time: { logicalDayStart: null, lastInteractionAt: null, lastSettledDay: null, dailyZero: {} },
    calendar: {},
    recallBuffer: {},
    reviewQueue: [],
    rawTurns: [],
    conversationLog: [],
    lastAssistantAt: 0,
    recent: [],
    settings: {},
    learnedZero: [],
    seenMessages: {},
    seenOrder: [],
    // B: cross-session links are metadata only; they never merge memory rows.
    sessionLinks: {},
    // B: per-person short/long catchphrase counters.
    catchphrases: {},
  };
}

function iso(now) {
  return new Date(now).toISOString();
}

function shortSpan(start, end) {
  const from = String(start ?? '').slice(0, 10);
  const to = String(end ?? '').slice(0, 10);
  if (!from) return null;
  return from === to ? from : `${from} ~ ${to}`;
}

function readTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * The state machine behind the plugin. Storage is injected so tests can use a
 * temporary directory and the Host can use the profile-local one.
 */
export class AffinityEngine {
  /** True once the first wide memo recall of this runtime has been served. */
  #memoWideDone = false;

  constructor({ store, options = {}, logger } = {}) {
    if (!store) throw new Error('AffinityEngine requires a store');
    this.store = store;
    this.baseOptions = { ...DEFAULTS, ...options };
    this.options = { ...this.baseOptions };
    this.logger = logger;
    this.state = this.#loadState();
    this.conversationEntries = this.store.readConversation?.() ?? [];
    this.sideMemories = this.store.readSideMemories?.() ?? [];
    this.cognitions = [];
    this.testimonies = [];
    if (this.conversationEntries.length === 0 && Array.isArray(this.state.conversationLog) && this.state.conversationLog.length > 0) {
      for (const entry of this.state.conversationLog) {
        this.store.appendConversation?.(entry);
        this.conversationEntries.push(entry);
      }
    }
    this.state.conversationLog = [];
    // Old installs persisted the previous default (20) in state.settings.
    // The cap is now carried by dailyBackgroundGainCap, so migrate that
    // inherited value once instead of letting it silently re-enable the
    // event-count limit.
    if (this.state.settings && Number(this.state.settings.dailyZeroQuota) === 20) {
      this.state.settings.dailyZeroQuota = -1;
    }
    const saved = {};
    for (const key of TUNABLE_KEYS) {
      const value = clampOption(key, this.state.settings?.[key]);
      if (value !== undefined) saved[key] = value;
    }
    this.options = { ...this.baseOptions, ...saved };
    this.state.settings = saved;
    if (this.options.emotionV2Enabled) {
      this.state.mood = { offset: 0, episode: null, lastAt: null };
    }
    /** Per-session messages awaiting a model judgment; cleared at turn end. */
    this.pending = new Map();
    /** In-memory category/text cooldown for locally-zero messages. */
    this.recentZeros = [];
    /** Unjudged messages waiting for the model; capped at 3. */
    this.reviews = Array.isArray(this.state.reviewQueue) ? this.state.reviewQueue : [];
    this.currentRawTurn = null;
    this.pendingRecall = null;
    this.pendingMemos = [];
    /** Set once the first (wide) memo recall of this runtime has run. */
    this.#memoWideDone = false;
    // Older installs have memories but no calendar; backfill active days from
    // real interaction memories before any catch-up rollup runs.
    this.#backfillCalendarFromMemories();
    // Catch-up settlement: if the app was closed across a logical-day
    // boundary, settle the pending day before the first new message.
    this.#catchUpSettlement(Date.now());
    // Knowledge lives in its own append-only log; replay it before the first
    // save so a crash between state.json and knowledge_base.jsonl is recoverable.
    this.#loadKnowledgeLog();
    this.#loadCognitions();
    this.#loadTestimonies();
    this.#refreshKnowledgeStatus();
    // Persist load-time migrations (old summaries, background bonus bookkeeping).
    this.save();
    // P0: integrity is checked once when the engine opens, not on every
    // status call (verifyLog streams the whole append-only log).
    this.integrity = this.verifyIntegrity();
    this.integrityCheckedAt = iso(Date.now());
    if (!this.integrity.ok || !this.integrity.pointersOk) {
      this.logger?.warn?.(
        `affinity-memory: 完整性校验失败（log ${this.integrity.ok ? 'ok' : 'broken'}`
        + `, pointers ${this.integrity.pointersOk ? 'ok' : 'missing'}`
        + `, brokenAt ${this.integrity.brokenAt ?? '-'}）`,
      );
    } else if (Number(this.integrity.legacyPointerGaps ?? 0) > 0) {
      this.logger?.info?.(
        `affinity-memory: ${this.integrity.legacyPointerGaps} 个旧背景指针早于哈希链，保留审计但不阻塞`,
      );
    }
  }

  #loadState() {
    const loaded = this.store.loadState();
    if (!loaded || typeof loaded !== 'object' || loaded.version !== 1) return emptyState();
    const logByFingerprint = new Map();
    for (const entry of this.store?.tailLog?.(5_000) ?? []) {
      if (entry?.event_fingerprint) logByFingerprint.set(entry.event_fingerprint, entry);
    }
    const persons = loaded.persons && typeof loaded.persons === 'object' ? loaded.persons : {};
    for (const person of Object.values(persons)) {
      if (!person || typeof person !== 'object') continue;
      if (!Number.isFinite(person.affinityEvent)) {
        person.affinityEvent = Number(person.total ?? 0);
      }
      if (!Number.isFinite(person.affinityBackground)) {
        person.affinityBackground = 0;
      }
      if (person.state === undefined) person.state = 'active';
      if (person.origin === undefined) person.origin = 'direct';
      if (person.hasDirect === undefined) person.hasDirect = person.origin !== 'third_party';
      if (person.lastEventAt === undefined) person.lastEventAt = person.updatedAt ?? null;
      if (person.lastDecayAt === undefined) person.lastDecayAt = person.updatedAt ?? iso(Date.now());
      person.priority = Number(person.priority ?? 0);
      person.priorityCap = priorityCapOf(person.total, this.options);
      person.judgeCounts = {
        local: Number(person.judgeCounts?.local ?? 0),
        fallback: Number(person.judgeCounts?.fallback ?? 0),
        model: Number(person.judgeCounts?.model ?? 0),
      };
      person.tempAffinity = Number(person.tempAffinity ?? 0);
      person.tempPeak = Number(person.tempPeak ?? 0);
      person.tempFixed = Number(person.tempFixed ?? 0);
      person.tempFixLevel = Number(person.tempFixLevel ?? 0);
      person.tempSign = Number(person.tempSign ?? 0);
      person.tempTags = Array.isArray(person.tempTags) ? person.tempTags : [];
      person.tempStartedAt = person.tempStartedAt ?? null;
      person.tempLastAt = person.tempLastAt ?? person.updatedAt ?? iso(Date.now());
    }
    const rawMemories = Array.isArray(loaded.memories)
      ? loaded.memories.filter((memory) => memory && typeof memory === 'object')
      : [];
    const daily = {};
    for (const [id, record] of Object.entries(
      loaded.daily && typeof loaded.daily === 'object' ? loaded.daily : {},
    )) {
      if (!record || typeof record !== 'object') continue;
      if (record.counts && typeof record.counts === 'object') {
        daily[id] = {
          date: record.date,
          counts: {
            greeting: Number(record.counts.greeting ?? 0),
            zero: Number(record.counts.zero ?? 0),
            fallback: Number(record.counts.fallback ?? 0),
          },
        };
      } else {
        // v0.1.11 stored only { date, greetings }.
        daily[id] = {
          date: record.date,
          counts: { greeting: Number(record.greetings ?? 0), zero: 0, fallback: 0 },
        };
      }
    }
    // Migrate older stores that created one row per saturated repeat: keep the
    // strongest row for each event fingerprint.
    const deduped = [];
    const indexByKey = new Map();
    for (const memory of rawMemories) {
      if (!memory.memoryType) {
        memory.memoryType = memory.sourceType === 'background' ? 'background_compression' : 'event';
      }
      if (memory.backgroundId === undefined) {
        memory.backgroundId = memory.sourceType === 'background'
          ? `bg_${String(memory.id ?? memory.createdAt ?? 'legacy').replace(/^mem_/, '')}`
          : null;
      }
      if (memory.sourceType === 'background'
        && memory.compressionSource === 'zero_delta_streak'
        && memory.interactionCount) {
        const oneLine = `与「${memory.personId}」连续 ${memory.interactionCount} 次零事件（历史数据，类别未记录）`;
        memory.summary = oneLine;
        memory.zeroEvent = true;
        memory.maxUnlockLayer = 'L2';
        if (!Array.isArray(memory.members) && Array.isArray(memory.compressedLogIds)) {
          memory.members = memory.compressedLogIds
            .map((fingerprint) => {
              const entry = logByFingerprint.get(fingerprint);
              const summary = entry?.event_summary ?? '';
              return {
                id: fingerprint,
                fingerprint,
                at: entry?.timestamp ?? null,
                tag: '0事件',
                summary,
                layers: buildMemoryLayers(summary, summary, ['0事件']),
              };
            })
            .filter((member) => member.summary);
        }
        memory.memberCount = Array.isArray(memory.members) ? memory.members.length : 0;
        memory.emotionTags = Array.isArray(memory.emotionTags) && memory.emotionTags.length > 0
          ? memory.emotionTags
          : ['平静互动', '零变动', '0事件'];
        const migratedMembers = memory.members ?? [];
        const migratedLayers = buildMemoryLayers(
          oneLine,
          migratedMembers
            .map((member, index) => `${index + 1}. ${member.at ? `[${String(member.at).slice(0, 16).replace('T', ' ')}] ` : ''}${member.tag ?? '0事件'}：${member.summary}`)
            .join('\n') || oneLine,
          memory.emotionTags,
        );
        if (migratedMembers.length > 0) {
          migratedLayers.L1 = migratedMembers
            .slice(0, Math.ceil(migratedMembers.length / 2))
            .map((member, index) => `${index + 1}. ${member.summary}`)
            .join(' / ');
        }
        memory.layers = migratedLayers;
        if (memory.bonusApplied !== true) {
          // Legacy rows predate category tracking. Do not invent a flat bonus:
          // keep them neutral until they can be rescored from real evidence.
          memory.delta = 0;
          memory.effectiveDelta = 0;
          memory.valence = 'neutral';
          memory.bonusApplied = true;
        }
      }
      const key = memory.fingerprint ?? memory.id;
      const existingIndex = indexByKey.get(key);
      if (existingIndex === undefined) {
        indexByKey.set(key, deduped.length);
        deduped.push(memory);
      } else if ((memory.basePriority ?? 0) > (deduped[existingIndex].basePriority ?? 0)) {
        deduped[existingIndex] = memory;
      }
    }
    // 自愈：主人这张卡早期 id 叫 user，后来有些入口按 owner 叫，撞出两张并存的卡。
    // 读到就并回 user，好感和记录都不丢；master 并完消失，下次不再触发。
    if (persons?.master && persons?.user) {
      try {
        const keep = persons.user;
        const drop = persons.master;
        const mergedPersonId = (value) => (value === 'master' ? 'user' : value);
        for (const memory of deduped) memory.personId = mergedPersonId(memory.personId);
        if (Array.isArray(loaded.knowledge)) {
          for (const row of loaded.knowledge) row.personId = mergedPersonId(row.personId);
        }
        const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : Number(value) || 0);
        keep.total = num(keep.total) + num(drop.total);
        keep.affinityEvent = num(keep.affinityEvent) + num(drop.affinityEvent);
        keep.affinityBackground = num(keep.affinityBackground) + num(drop.affinityBackground);
        keep.eventCount = num(keep.eventCount) + num(drop.eventCount);
        for (const bucketName of ['pendingZero', 'streaks', 'calendar', 'daily', 'greetings', 'catchphrases']) {
          const bucket = loaded[bucketName];
          if (!bucket || typeof bucket !== 'object' || !bucket.master) continue;
          const dropped = bucket.master;
          delete bucket.master;
          if (bucket.user === undefined) bucket.user = dropped;
          else if (Array.isArray(bucket.user) && Array.isArray(dropped)) bucket.user.push(...dropped);
        }
        delete persons.master;
      } catch {
        // 自愈失败就当没发生，不能让读盘整个挂掉。
      }
    }
    return {
      ...emptyState(),
      ...loaded,
      persons,
      memories: deduped,
      self: {
        entries: (Array.isArray(loaded.self?.entries) ? loaded.self.entries : [])
          .filter((entry) => entry && typeof entry === 'object'
            && typeof entry.id === 'string'
            && SELF_SECTIONS.includes(entry.section)
            && typeof entry.text === 'string')
          .map((entry) => ({
            ...entry,
            status: ['active', 'archived'].includes(entry.status) ? entry.status : 'active',
            confidence: clampSelfConfidence(entry.confidence),
            evidence: Array.isArray(entry.evidence) ? entry.evidence : [],
          })),
      },
      memos: Array.isArray(loaded.memos)
        ? loaded.memos.filter((memo) => memo && typeof memo === 'object' && typeof memo.id === 'string')
        : [],
      pendingZero: loaded.pendingZero && typeof loaded.pendingZero === 'object'
        ? loaded.pendingZero
        : {},
      streaks: loaded.streaks && typeof loaded.streaks === 'object' ? loaded.streaks : {},
      daily,
      greetings: loaded.greetings && typeof loaded.greetings === 'object' ? loaded.greetings : {},
      mood: loaded.mood && typeof loaded.mood === 'object'
        ? {
          offset: Number(loaded.mood.offset ?? 0),
          episode: loaded.mood.episode ?? null,
          lastAt: loaded.mood.lastAt ?? null,
        }
        : { offset: 0, episode: null, lastAt: null },
      energy: loaded.energy && typeof loaded.energy === 'object'
        ? { value: Number(loaded.energy.value ?? 100), lastAt: loaded.energy.lastAt ?? null }
        : { value: 100, lastAt: null },
      moodEma: Number(loaded.moodEma ?? 0),
      moodEmaAt: loaded.moodEmaAt ?? null,
      emotionV2: loaded.emotionV2 && typeof loaded.emotionV2 === 'object'
        ? {
          particles: Array.isArray(loaded.emotionV2.particles) ? loaded.emotionV2.particles : [],
          constituents: Array.isArray(loaded.emotionV2.constituents) ? loaded.emotionV2.constituents : [],
          stacks: Number(loaded.emotionV2.stacks ?? 0),
          startedAt: loaded.emotionV2.startedAt ?? null,
          lastAt: loaded.emotionV2.lastAt ?? null,
          tempAffinity: Number(loaded.emotionV2.tempAffinity ?? 0),
          tempLastDelta: Number(loaded.emotionV2.tempLastDelta ?? 0),
          tempPeak: Number(loaded.emotionV2.tempPeak ?? 0),
          tempTags: Array.isArray(loaded.emotionV2.tempTags) ? loaded.emotionV2.tempTags : [],
          tempStartedAt: loaded.emotionV2.tempStartedAt ?? null,
          tempLastAt: loaded.emotionV2.tempLastAt ?? null,
          tempSign: Number(loaded.emotionV2.tempSign ?? 0),
          tempFixed: Number(loaded.emotionV2.tempFixed ?? 0),
          tempFixLevel: Number(loaded.emotionV2.tempFixLevel ?? 0),
        }
        : {
          particles: [], constituents: [], stacks: 0, startedAt: null, lastAt: null,
          tempAffinity: 0, tempLastDelta: 0, tempPeak: 0, tempTags: [],
          tempStartedAt: null, tempLastAt: null, tempSign: 0, tempFixed: 0, tempFixLevel: 0,
        },
      time: loaded.time && typeof loaded.time === 'object'
        ? {
          logicalDayStart: loaded.time.logicalDayStart ?? null,
          lastInteractionAt: loaded.time.lastInteractionAt ?? null,
          lastSettledDay: loaded.time.lastSettledDay ?? null,
          dailyZero: loaded.time.dailyZero && typeof loaded.time.dailyZero === 'object' ? loaded.time.dailyZero : {},
          dailyZeroDetail: loaded.time.dailyZeroDetail && typeof loaded.time.dailyZeroDetail === 'object'
            ? loaded.time.dailyZeroDetail
            : {},
          dailyZeroScored: loaded.time.dailyZeroScored && typeof loaded.time.dailyZeroScored === 'object'
            ? loaded.time.dailyZeroScored
            : {},
          dailyZeroScoredDetail: loaded.time.dailyZeroScoredDetail && typeof loaded.time.dailyZeroScoredDetail === 'object'
            ? loaded.time.dailyZeroScoredDetail
            : {},
          dailyZeroGain: loaded.time.dailyZeroGain && typeof loaded.time.dailyZeroGain === 'object'
            ? loaded.time.dailyZeroGain
            : {},
        }
        : { logicalDayStart: null, lastInteractionAt: null, lastSettledDay: null, dailyZero: {} },
      calendar: loaded.calendar && typeof loaded.calendar === 'object' ? loaded.calendar : {},
      recallBuffer: loaded.recallBuffer && typeof loaded.recallBuffer === 'object' ? loaded.recallBuffer : {},
      reviewQueue: Array.isArray(loaded.reviewQueue) ? loaded.reviewQueue : [],
      rawTurns: Array.isArray(loaded.rawTurns) ? loaded.rawTurns : [],
      conversationLog: Array.isArray(loaded.conversationLog) ? loaded.conversationLog : [],
      lastAssistantAt: Number(loaded.lastAssistantAt ?? 0),
      recent: Array.isArray(loaded.recent) ? loaded.recent : [],
      learnedZero: Array.isArray(loaded.learnedZero) ? loaded.learnedZero : [],
      seenMessages: loaded.seenMessages && typeof loaded.seenMessages === 'object' ? loaded.seenMessages : {},
      seenOrder: Array.isArray(loaded.seenOrder) ? loaded.seenOrder : [],
      sessionLinks: loaded.sessionLinks && typeof loaded.sessionLinks === 'object' ? loaded.sessionLinks : {},
      catchphrases: loaded.catchphrases && typeof loaded.catchphrases === 'object' ? loaded.catchphrases : {},
    };
  }

  save() {
    try {
      this.store.saveState(this.state);
    } catch (error) {
      this.logger?.warn?.(`affinity-memory: failed to persist state: ${error?.message ?? error}`);
    }
  }

  /** Current values of every runtime-tunable option. */
  settingsView() {
    const settings = {};
    for (const key of TUNABLE_KEYS) settings[key] = this.options[key];
    return settings;
  }

  /** Composition defaults, for the settings page's "restore" action. */
  defaultSettings() {
    const settings = {};
    for (const key of TUNABLE_KEYS) settings[key] = this.baseOptions[key];
    return settings;
  }

  /** Apply validated runtime overrides and persist them with the state. */
  setOptions(patch = {}) {
    const applied = {};
    for (const key of TUNABLE_KEYS) {
      if (!Object.hasOwn(patch, key)) continue;
      const value = clampOption(key, patch[key]);
      if (value === undefined) continue;
      this.options[key] = value;
      this.state.settings[key] = value;
      applied[key] = value;
    }
    this.save();
    return { applied, settings: this.settingsView() };
  }

  /** Drop runtime overrides and return to the profile's configured values. */
  resetOptions() {
    this.state.settings = {};
    this.options = { ...this.baseOptions };
    this.save();
    return this.settingsView();
  }

  /** Raw memory rows for the settings page (newest first, not relevance-ranked). */
  listMemories(personId, limit = 200) {
    const person = this.getPerson(personId);
    if (!person) return [];
    return this.state.memories
      .filter((memory) => memory.personId === person.id
        && memory.memoryStatus !== 'draft'
        && memory.memoryStatus !== 'migrated')
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, Math.max(1, Math.min(500, limit)))
      .map((memory) => ({
        id: memory.id,
        memory_type: memory.memoryType
          ?? (memory.sourceType === 'background' ? 'background_compression' : 'event'),
        zero_event: Boolean(memory.zeroEvent),
        zero_locked: Boolean(memory.zeroEvent || memory.maxUnlockLayer === 'L2'),
        period_type: memory.periodType ?? null,
        period_key: memory.periodKey ?? null,
        period_residual: Boolean(memory.periodResidual),
        recall_ref: memory.recallRef ?? null,
        background_id: memory.backgroundId ?? null,
        summary: memory.summary,
        delta: memory.delta,
        effective_delta: memory.effectiveDelta ?? memory.delta,
        saturation_applied: Boolean(memory.saturationApplied),
        emotion_saturation_applied: Boolean(memory.emotionSaturationApplied),
        emotion_saturation_factor: Number(memory.emotionSaturationFactor ?? 1),
        emotion_saturation_tags: memory.emotionSaturationTags ?? [],
        emotion_adaptation_applied: Boolean(memory.emotionAdaptationApplied),
        emotion_adaptation_count: Number(memory.emotionAdaptationCount ?? 0),
        emotion_adaptation_valence: memory.emotionAdaptationValence ?? null,
        emotion_adaptation_factor: Number(memory.emotionAdaptationFactor ?? 1),
        emotion_combined_factor: Number(memory.emotionCombinedFactor ?? 1),
        source_type: memory.sourceType,
        judge_source: memory.judgeSource ?? null,
        decay_policy: memory.decayPolicy,
        affinity_discount: memory.affinityDiscount ?? 1,
        emotion_tags: memory.emotionTags ?? [],
        event_tags: memory.eventTags ?? [],
        member_count: memory.memberCount ?? (memory.members?.length ?? 0),
        source_count: memory.sourceCount ?? null,
        recall_content: memory.recallContent ?? null,
        member_summaries: (memory.members ?? []).map((member) => member.summary),
        layers: memory.layers ?? null,
        emotion_valence: memory.emotionValence ?? null,
        emotion_intensity: memory.emotionIntensity ?? null,
        importance: Number(memory.importance ?? 0),
        deadline: memory.deadline ?? null,
        event_kind: memory.eventKind ?? 'normal',
        expired: Boolean(memory.deadline && Date.now() > Date.parse(memory.deadline)),
        headline: memory.layers?.headline ?? buildMemoryLayers(memory.summary).headline,
        detail: memory.layers?.detail ?? memory.detail ?? memory.summary,
        valence: memory.valence,
        created_at: memory.createdAt,
        base_priority: memory.basePriority,
        peak_abs_delta: memory.peakAbsDelta,
        interaction_count: memory.interactionCount,
        active_days: memory.activeDays ?? null,
        empty_days: memory.emptyDays ?? null,
        coverage: memory.coverage ?? null,
        quality_score: memory.qualityScore ?? null,
        background_weight: memory.backgroundWeight ?? null,
        background_scale: memory.backgroundScale ?? null,
        weekly_eligible: memory.weeklyEligible === true,
        category_counts: memory.categoryCounts ?? null,
        repeat_count: memory.repeatCount ?? 0,
        retrieved_count: memory.retrievedCount ?? 0,
        time_span: shortSpan(memory.timeSpanStart, memory.timeSpanEnd),
      }));
  }

  /**
   * Side memories are another instance's recollections about a person. They
   * are read-only evidence for recall: they never enter `state.memories`, add
   * affinity, change priority, or count as this instance's own memories.
   */
  listSideMemories(personId, limit = 100) {
    const person = this.getPerson(personId);
    if (!person) return [];
    return [...this.sideMemories]
      .filter((row) => row?.person_id === person.id && row.status !== 'archived')
      .sort((a, b) => Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? ''))
      .slice(0, Math.max(1, Math.min(500, Number(limit) || 100)))
      .map((row) => this.#sideMemoryView(row));
  }

  sideMemoryCount(personId) {
    const person = this.getPerson(personId);
    if (!person) return 0;
    return this.sideMemories.filter((row) => row?.person_id === person.id && row.status !== 'archived').length;
  }

  /**
   * Import records from another instance as side memories. The import is
   * idempotent and deliberately strips log pointers (`compressedLogIds`,
   * `members`, etc.) because those point at the other instance's logs and
   * must not be mistaken for local evidence.
   */
  importSideMemories(records, {
    originPersonId = 'twin:demo',
    originBranch = null,
    dryRun = true,
    now = Date.now(),
  } = {}) {
    const rows = Array.isArray(records) ? records : [];
    const known = new Set(this.sideMemories.map((row) => this.#sideMemoryKey(row)));
    const accepted = [];
    let skipped = 0;
    for (const record of rows) {
      if (!record || typeof record !== 'object') {
        skipped += 1;
        continue;
      }
      const personId = String(
        record.person_id ?? record.personId ?? this.options.defaultPerson ?? 'user',
      ).trim() || 'user';
      if (!this.getPerson(personId)) {
        skipped += 1;
        continue;
      }
      const summary = String(
        record.summary ?? record.event_summary ?? record.headline ?? record.text ?? '',
      ).replace(/\s+/gu, ' ').trim().slice(0, 320);
      if (!summary) {
        skipped += 1;
        continue;
      }
      const sourceMemoryId = String(
        record.source_memory_id ?? record.id ?? record.memory_id ?? '',
      ).trim() || fingerprintOf(`${originPersonId}:${summary}:${record.created_at ?? record.createdAt ?? ''}`);
      const normalized = {
        side_memory_id: `side_${fingerprintOf(`${originPersonId}|${originBranch ?? ''}|${sourceMemoryId}`).slice(0, 12)}`,
        person_id: personId,
        origin_person_id: String(originPersonId).trim() || 'twin:demo',
        origin_branch: originBranch ?? record.origin_branch ?? record.branch ?? null,
        source_memory_id: sourceMemoryId,
        summary,
        headline: record.headline ? String(record.headline).slice(0, 240) : null,
        detail: record.detail ? String(record.detail).slice(0, 1200) : null,
        tags: Array.isArray(record.tags) ? record.tags.map(String).slice(0, 8) : [],
        emotion_tags: Array.isArray(record.emotionTags ?? record.emotion_tags)
          ? (record.emotionTags ?? record.emotion_tags).map(String).slice(0, 8)
          : [],
        created_at: record.created_at ?? record.createdAt ?? iso(now),
        confidence: clamp(Number(record.confidence ?? 0.55), 0, 1),
        source_type: 'sister',
        read_only: true,
        status: 'active',
        imported_at: iso(now),
      };
      const key = this.#sideMemoryKey(normalized);
      if (known.has(key)) {
        skipped += 1;
        continue;
      }
      known.add(key);
      accepted.push(normalized);
    }
    if (!dryRun && accepted.length > 0) {
      this.store.appendSideMemories(accepted);
      this.sideMemories.push(...accepted);
    }
    return {
      imported: accepted.length,
      skipped,
      dryRun: Boolean(dryRun),
      total: this.sideMemories.length,
    };
  }

  #sideMemoryKey(row) {
    return `${row?.origin_person_id ?? ''}|${row?.origin_branch ?? ''}|${row?.source_memory_id ?? ''}`;
  }

  #sideMemoryView(row, now = Date.now()) {
    const created = Date.parse(row.created_at ?? row.imported_at ?? '');
    const ageDays = Number.isFinite(created) ? Math.max(0, (now - created) / 86400000) : 0;
    const rate = Number(this.options.baseDecayPerDay) * Number(this.options.sideMemoryDecayMultiplier);
    const freshness = Number(Math.exp(-rate * ageDays).toFixed(3));
    return {
      id: row.side_memory_id,
      summary: row.summary,
      headline: row.headline ?? null,
      detail: row.detail ?? null,
      origin_person_id: row.origin_person_id ?? null,
      origin_branch: row.origin_branch ?? null,
      source_memory_id: row.source_memory_id ?? null,
      created_at: row.created_at ?? null,
      imported_at: row.imported_at ?? null,
      tags: row.tags ?? [],
      emotion_tags: row.emotion_tags ?? [],
      confidence: Number(row.confidence ?? 0.55),
      freshness,
      faded: freshness < TESTIMONY_NAME_VAGUE_THRESHOLD,
      provenance: 'side_memory',
    };
  }

  /**
   * Relevance-only side recall. No priority, no emotion boost, no mutation:
   * a sister's memory can inform the answer, but cannot act like a local
   * event or inflate any count.
   */
  sideRecall({ personId, query = '', topK = 5, now = Date.now() } = {}) {
    const person = this.getPerson(personId);
    if (!person) return [];
    const text = String(query ?? '').trim();
    const limit = Math.max(1, Math.min(20, Number(topK) || 5));
    const rows = this.sideMemories.filter((row) => row?.person_id === person.id && row.status !== 'archived');
    const attention = this.#targetAttentionWeight(person.id);
    const scored = rows.map((row) => {
      const haystack = `${row.summary ?? ''} ${row.headline ?? ''} ${(row.tags ?? []).join(' ')} ${(row.emotion_tags ?? []).join(' ')}`;
      const baseRelevance = text
        ? Math.max(relevanceOf(text, haystack), queryCoverageOf(text, haystack))
        : 0;
      const relevance = clamp(baseRelevance * attention, 0, 1);
      const view = this.#sideMemoryView(row, now);
      return { row, relevance, view };
    });
    return scored
      .filter(({ relevance, view }) => !view.faded && (!text || relevance >= 0.05))
      .sort((a, b) => b.relevance - a.relevance
        || Date.parse(b.row.created_at ?? '') - Date.parse(a.row.created_at ?? ''))
      .slice(0, limit)
      .map(({ row, relevance, view }) => ({
        ...view,
        affinity_attention: attention,
        relevance: Number(relevance.toFixed(3)),
      }));
  }

  #affinityRatioFor(personId) {
    const person = personId ? this.getPerson(personId) : null;
    if (!person) return 0;
    const current = Number(person.total ?? 0) + Number(person.tempAffinity ?? 0);
    const max = Math.max(1, Number(this.options.affinityMax) || 200);
    return clamp(current / max, -1, 1);
  }

  #targetAttentionWeight(personId) {
    const bias = Number(this.options.sideAttentionAffinityBias ?? 0.2);
    return Number(clamp(1 + bias * this.#affinityRatioFor(personId), 1 - bias, 1 + bias).toFixed(3));
  }

  #sourceCredibilityWeight(personId) {
    const bias = Number(this.options.sourceCredibilityAffinityBias ?? 0.15);
    return Number(clamp(1 + bias * this.#affinityRatioFor(personId), 1 - bias, 1 + bias).toFixed(3));
  }

  #testimonyDecay(row, now = Date.now()) {
    const created = Date.parse(row.created_at ?? '');
    const ageDays = Number.isFinite(created) ? Math.max(0, (now - created) / 86400000) : 0;
    const baseRate = Number(this.options.baseDecayPerDay) * Number(this.options.sideDecayMultiplier);
    const sourceFreshness = Math.exp(-baseRate * TESTIMONY_SOURCE_DECAY_FACTOR * ageDays);
    const claimFreshness = Math.exp(-baseRate * TESTIMONY_CLAIM_DECAY_FACTOR * ageDays);
    const nameFreshness = Math.exp(-baseRate * ageDays);
    let stage = 'faded';
    if (nameFreshness >= TESTIMONY_NAME_VAGUE_THRESHOLD) {
      if (claimFreshness >= TESTIMONY_RETAIN_THRESHOLD) {
        stage = sourceFreshness >= TESTIMONY_RETAIN_THRESHOLD ? 'full' : 'claim_only';
      } else {
        stage = nameFreshness >= TESTIMONY_NAME_ONLY_THRESHOLD ? 'name_only' : 'name_vague';
      }
    }
    return {
      ageDays: Number(ageDays.toFixed(2)),
      sourceFreshness: Number(sourceFreshness.toFixed(3)),
      claimFreshness: Number(claimFreshness.toFixed(3)),
      nameFreshness: Number(nameFreshness.toFixed(3)),
      stage,
    };
  }

  #testimonyView(row, now = Date.now()) {
    const decay = this.#testimonyDecay(row, now);
    const target = String(row.target_name ?? row.target_person_id ?? '那个人');
    const sourcePerson = row.source_person_id ? this.getPerson(row.source_person_id) : null;
    const sourceName = row.source_person_id === this.options.defaultPerson
      ? '你'
      : (sourcePerson?.displayName ?? sourcePerson?.name ?? row.source_person_id ?? '有人');
    const claim = String(row.claim ?? '');
    let display = '';
    if (decay.stage === 'full') display = `听${sourceName}说：${claim}`;
    else if (decay.stage === 'claim_only') display = `${claim}（忘了听谁说的）`;
    else if (decay.stage === 'name_only') display = `${target}？不认识，也不记得听过。`;
    else if (decay.stage === 'name_vague') display = `${target}是谁，好像没听过，应该不认识。`;
    return {
      id: row.testimony_id,
      target_name: target,
      target_person_id: row.target_person_id ?? null,
      source_person_id: row.source_person_id ?? null,
      source_name: sourceName,
      claim,
      dimension: row.dimension ?? 'other',
      valence: row.valence ?? 'neutral',
      basis: row.basis ?? 'impression',
      confidence: Number(row.confidence ?? 0.35),
      effective_confidence: Number((Number(row.confidence ?? 0.35) * decay.claimFreshness).toFixed(3)),
      attention_weight: this.#targetAttentionWeight(row.target_person_id),
      source_credibility_weight: Number(row.source_credibility_weight ?? 1),
      source_affinity_at_record: row.source_affinity_at_record ?? null,
      status: row.status ?? 'unverified',
      evidence: row.evidence ?? [],
      counter_evidence: row.counter_evidence ?? [],
      linked_cognition_key: row.linked_cognition_key ?? null,
      created_at: row.created_at ?? null,
      updated_at: row.updated_at ?? null,
      ...decay,
      display,
    };
  }

  recordTestimony({
    targetName = '',
    targetPersonId = null,
    sourcePersonId = null,
    claim = '',
    dimension = 'other',
    valence = 'neutral',
    basis = 'impression',
    confidence = null,
    linkedCognitionKey = null,
    now = Date.now(),
  } = {}) {
    const targetPerson = targetPersonId ? this.getPerson(targetPersonId) : null;
    if (targetPersonId && !targetPerson) throw new Error('unknown target person');
    const target = String(targetName || targetPerson?.displayName || targetPersonId || '').trim().slice(0, 80);
    if (!target) throw new Error('target name is required');
    const cleanClaim = String(claim ?? '').replace(/\s+/gu, ' ').trim().slice(0, 300);
    if (!cleanClaim) throw new Error('claim is required');
    const source = sourcePersonId || this.options.defaultPerson;
    const cleanBasis = ['direct', 'impression', 'hearsay'].includes(basis) ? basis : 'impression';
    const baseConfidence = { direct: 0.5, impression: 0.35, hearsay: 0.2 }[cleanBasis];
    const sourcePerson = this.getPerson(source);
    const sourceWeight = this.#sourceCredibilityWeight(source);
    const sourceAffinity = sourcePerson
      ? Number((Number(sourcePerson.total ?? 0) + Number(sourcePerson.tempAffinity ?? 0)).toFixed(1))
      : null;
    const cleanConfidence = clamp(Number(confidence ?? baseConfidence) * sourceWeight, 0.05, 0.55);
    const id = `tst_${fingerprintOf(`${target}|${source}|${cleanClaim}|${now}`).replace(':', '_')}`;
    const record = {
      op: 'put',
      testimony_id: id,
      target_name: target,
      target_person_id: targetPerson?.id ?? (targetPersonId || null),
      source_person_id: source,
      claim: cleanClaim,
      dimension: String(dimension ?? 'other').slice(0, 40),
      valence: ['positive', 'negative', 'neutral'].includes(valence) ? valence : 'neutral',
      basis: cleanBasis,
      confidence: Number(cleanConfidence.toFixed(2)),
      source_credibility_weight: sourceWeight,
      source_affinity_at_record: sourceAffinity,
      status: 'unverified',
      evidence: [],
      counter_evidence: [],
      linked_cognition_key: linkedCognitionKey ? String(linkedCognitionKey).slice(0, 80) : null,
      created_at: new Date(now).toISOString(),
      updated_at: new Date(now).toISOString(),
    };
    this.store.appendTestimony(record);
    this.testimonies.push(record);
    return this.#testimonyView(record, now);
  }

  listTestimonies({
    targetName = null,
    targetPersonId = null,
    includeFaded = false,
    includeArchived = false,
    limit = 50,
    now = Date.now(),
  } = {}) {
    const target = targetName ? normalizeText(targetName) : null;
    return this.testimonies
      .filter((row) => includeArchived || row.status !== 'archived')
      .filter((row) => !targetPersonId || row.target_person_id === targetPersonId)
      .filter((row) => !target || normalizeText(row.target_name ?? '') === target)
      .map((row) => this.#testimonyView(row, now))
      .filter((view) => includeFaded || view.stage !== 'faded')
      .sort((a, b) => Date.parse(b.updated_at ?? b.created_at ?? '') - Date.parse(a.updated_at ?? a.created_at ?? ''))
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 50)));
  }

  testimonyContext({ query = '', targetName = null, targetPersonId = null, limit = 3, now = Date.now() } = {}) {
    const text = String(query ?? '').trim();
    const target = targetName ? normalizeText(targetName) : null;
    const rows = this.testimonies
      .filter((row) => row.status !== 'archived')
      .filter((row) => !targetPersonId || row.target_person_id === targetPersonId)
      .filter((row) => !target || normalizeText(row.target_name ?? '') === target);
    const scored = rows.map((row) => {
      const view = this.#testimonyView(row, now);
      const haystack = `${row.target_name ?? ''} ${row.claim ?? ''}`;
      const cleanQuery = normalizeText(text);
      const cleanTarget = normalizeText(row.target_name ?? '');
      const nameMatch = Boolean(cleanTarget && cleanQuery && (cleanQuery.includes(cleanTarget) || cleanTarget.includes(cleanQuery)));
      const baseRelevance = text
        ? Math.max(relevanceOf(text, haystack), queryCoverageOf(text, haystack), nameMatch ? 0.9 : 0)
        : (targetPersonId || target ? 1 : 0);
      const relevance = clamp(baseRelevance * Number(view.attention_weight ?? 1), 0, 1);
      return { view, relevance };
    });
    return scored
      .filter(({ view, relevance }) => view.stage !== 'faded' && relevance >= 0.05)
      .sort((a, b) => b.relevance - a.relevance
        || Date.parse(b.view.updated_at ?? '') - Date.parse(a.view.updated_at ?? ''))
      .slice(0, Math.max(1, Math.min(20, Number(limit) || 3)))
      .map(({ view, relevance }) => ({ ...view, relevance: Number(relevance.toFixed(3)) }));
  }

  #resolveTestimonyEvidence(items) {
    const list = Array.isArray(items) ? items : [];
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const type = String(item.type ?? '').trim();
      const id = String(item.id ?? '').trim();
      if (type !== 'memory' || !id) continue;
      const memory = this.state.memories.find((row) => row.id === id);
      if (!memory) throw new Error(`testimony evidence memory not found: ${id}`);
      out.push({ type: 'memory', id, summary: String(memory.summary ?? '').slice(0, 180) });
    }
    return out;
  }

  verifyTestimony({
    testimonyId,
    verdict = 'supports',
    evidence = [],
    linkedCognitionKey = null,
    now = Date.now(),
  } = {}) {
    const index = this.testimonies.findIndex((row) => row.testimony_id === testimonyId);
    if (index < 0) throw new Error('testimony not found');
    const row = this.testimonies[index];
    if (row.status === 'archived') throw new Error('testimony is archived');
    if (!['supports', 'contradicts', 'mixed'].includes(verdict)) {
      throw new Error(`unsupported verdict: ${verdict}`);
    }
    const resolved = this.#resolveTestimonyEvidence(evidence);
    if (resolved.length === 0) throw new Error('at least one memory evidence item is required');
    if (row.target_person_id) {
      const mismatch = resolved.find((item) => {
        const memory = this.state.memories.find((entry) => entry.id === item.id);
        return memory && memory.personId !== row.target_person_id;
      });
      if (mismatch) throw new Error('testimony evidence belongs to another person');
    }
    let status = 'corroborated';
    let confidence = row.confidence;
    const nextEvidence = [...(row.evidence ?? [])];
    const nextCounter = [...(row.counter_evidence ?? [])];
    if (verdict === 'supports') {
      confidence = Math.min(COGNITION_CONFIDENCE_CAP, Number(row.confidence ?? 0.35) + 0.2);
      for (const item of resolved) {
        if (!nextEvidence.some((entry) => entry.type === item.type && entry.id === item.id)) nextEvidence.push(item);
      }
    } else if (verdict === 'contradicts') {
      status = 'contradicted';
      confidence = Math.max(0.05, Number(row.confidence ?? 0.35) - 0.25);
      for (const item of resolved) {
        if (!nextCounter.some((entry) => entry.type === item.type && entry.id === item.id)) nextCounter.push(item);
      }
    } else {
      status = 'mixed';
      confidence = Math.max(0.05, Number(row.confidence ?? 0.35) - 0.05);
      for (const item of resolved) {
        if (!nextEvidence.some((entry) => entry.type === item.type && entry.id === item.id)) nextEvidence.push(item);
      }
    }
    const updated = {
      ...row,
      op: 'verify',
      status,
      confidence: Number(confidence.toFixed(2)),
      evidence: nextEvidence,
      counter_evidence: nextCounter,
      linked_cognition_key: linkedCognitionKey ? String(linkedCognitionKey).slice(0, 80) : row.linked_cognition_key,
      updated_at: new Date(now).toISOString(),
    };
    this.store.appendTestimony(updated);
    this.testimonies[index] = updated;

    let cognitionBoost = null;
    if (verdict === 'supports' && updated.linked_cognition_key && row.target_person_id) {
      const existing = this.listCognitions(row.target_person_id)
        .find((entry) => entry.key === updated.linked_cognition_key);
      if (existing) {
        const boosted = Math.min(COGNITION_CONFIDENCE_CAP,
          Math.max(Number(existing.confidence ?? 0.5), Number(updated.confidence) + 0.05));
        this.setCognition({
          personId: row.target_person_id,
          key: existing.key,
          text: existing.text,
          kind: existing.kind,
          confidence: boosted,
          evidence: [...existing.evidence, ...resolved, { type: 'testimony', id: updated.testimony_id }],
          counterEvidence: existing.counter_evidence,
          coverage: existing.coverage,
          source: 'model',
          now,
        });
        cognitionBoost = {
          key: existing.key,
          confidence: Number(boosted.toFixed(2)),
          evidence_added: resolved.length + 1,
        };
      } else {
        cognitionBoost = { key: updated.linked_cognition_key, applied: false, reason: 'no active cognition for key' };
      }
    }
    return { testimony: this.#testimonyView(updated, now), cognition_boost: cognitionBoost };
  }

  testimonyCount(now = Date.now()) {
    return this.testimonies.filter((row) => row.status !== 'archived'
      && this.#testimonyDecay(row, now).stage !== 'faded').length;
  }

  archiveTestimony({ testimonyId, now = Date.now() } = {}) {
    const index = this.testimonies.findIndex((row) => row.testimony_id === testimonyId);
    if (index < 0) throw new Error('testimony not found');
    const updated = {
      ...this.testimonies[index],
      op: 'archive',
      status: 'archived',
      updated_at: new Date(now).toISOString(),
    };
    this.store.appendTestimony(updated);
    this.testimonies[index] = updated;
    return this.#testimonyView(updated, now);
  }

  #loadTestimonies() {
    const rows = this.store.readTestimonies?.() ?? [];
    const byId = new Map();
    for (const row of rows) {
      if (!row?.testimony_id) continue;
      byId.set(row.testimony_id, row);
    }
    this.testimonies = [...byId.values()];
  }

  #cognitionView(row) {
    return {
      id: row.cognition_id,
      key: row.key,
      kind: row.kind,
      text: row.text,
      confidence: Number(row.confidence ?? 0.55),
      status: row.status ?? 'active',
      evidence: row.evidence ?? [],
      counter_evidence: row.counter_evidence ?? [],
      coverage: row.coverage ?? 'low',
      affinity_at_synthesis: row.affinity_at_synthesis ?? null,
      mood_at_synthesis: row.mood_at_synthesis ?? null,
      source: row.source ?? 'model',
      contamination_guarded: row.contamination_guarded === true,
      contamination_reason: row.contamination_reason ?? null,
      created_at: row.created_at ?? null,
      updated_at: row.updated_at ?? null,
      supersedes: row.supersedes ?? null,
      superseded_by: row.superseded_by ?? null,
    };
  }

  #resolveCognitionEvidence(items, person, label = 'evidence') {
    const list = Array.isArray(items) ? items : [];
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const type = String(item.type ?? '').trim();
      const id = String(item.id ?? '').trim();
      if (!id) continue;
      if (type === 'memory') {
        const memory = this.state.memories.find((row) => row.id === id && row.personId === person.id);
        if (!memory) throw new Error(`${label} memory not found: ${id}`);
        out.push({ type, id, summary: String(memory.summary ?? '').slice(0, 180) });
      } else if (type === 'knowledge') {
        const row = (this.state.knowledge ?? []).find((entry) => entry.id === id);
        if (!row) throw new Error(`${label} knowledge not found: ${id}`);
        out.push({ type, id, summary: String(row.text ?? '').slice(0, 180) });
      } else if (type === 'side_memory') {
        const row = this.sideMemories.find((entry) => entry.side_memory_id === id && entry.person_id === person.id);
        if (!row) throw new Error(`${label} side memory not found: ${id}`);
        out.push({ type, id, summary: String(row.summary ?? '').slice(0, 180) });
      } else if (type === 'testimony') {
        const targetMatches = (entry) => entry.target_person_id === person.id
          || (!entry.target_person_id
            && normalizeText(entry.target_name ?? '') === normalizeText(person.displayName ?? person.id));
        const row = this.testimonies.find((entry) => entry.testimony_id === id
          && entry.status !== 'archived'
          && targetMatches(entry));
        if (!row) throw new Error(`${label} testimony not found: ${id}`);
        out.push({ type, id, summary: String(row.claim ?? '').slice(0, 180) });
      } else {
        throw new Error(`${label} has unsupported type: ${type || '(empty)'}`);
      }
    }
    return out;
  }

  listCognitions(personId, { limit = 50, kind = null, includeArchived = false } = {}) {
    const person = this.getPerson(personId);
    if (!person) return [];
    return this.cognitions
      .filter((row) => row.person_id === person.id)
      .filter((row) => includeArchived || row.status === 'active' || row.status === 'dormant')
      .filter((row) => !kind || row.kind === kind)
      .sort((a, b) => Date.parse(b.updated_at ?? '') - Date.parse(a.updated_at ?? ''))
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 50)))
      .map((row) => this.#cognitionView(row));
  }

  cognitionCount(personId) {
    const person = this.getPerson(personId);
    if (!person) return 0;
    return this.cognitions.filter((row) => row.person_id === person.id
      && (row.status === 'active' || row.status === 'dormant')).length;
  }

  #resolveSelfEvidence(items) {
    const list = Array.isArray(items) ? items : [];
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const type = String(item.type ?? '').trim();
      const id = String(item.id ?? '').trim();
      if (!id) continue;
      if (type === 'memory') {
        const memory = this.state.memories.find((row) => row.id === id);
        if (!memory) throw new Error(`self evidence memory not found: ${id}`);
        out.push({ type, id, summary: String(memory.summary ?? '').slice(0, 180) });
      } else if (type === 'knowledge') {
        const row = (this.state.knowledge ?? []).find((entry) => entry.id === id);
        if (!row) throw new Error(`self evidence knowledge not found: ${id}`);
        out.push({ type, id, summary: String(row.text ?? '').slice(0, 180) });
      } else {
        throw new Error(`self evidence has unsupported type: ${type || '(empty)'}`);
      }
    }
    return out;
  }

  selfEntries({ includeArchived = false, now = Date.now() } = {}) {
    const entries = this.state.self?.entries;
    return (Array.isArray(entries) ? entries : [])
      .filter((entry) => includeArchived || entry.status === 'active')
      .sort((a, b) => selfEntryScore(b, now) - selfEntryScore(a, now));
  }

  selfView({ now = Date.now(), includeArchived = false } = {}) {
    const entries = this.selfEntries({ includeArchived, now });
    const active = entries.filter((entry) => entry.status === 'active');
    return {
      known: active.length > 0,
      enabled: this.options.selfProfileEnabled !== false,
      count: active.length,
      updatedAt: active
        .map((entry) => entry.updatedAt ?? entry.createdAt ?? '')
        .sort()
        .at(-1) ?? null,
      sections: SELF_SECTIONS.map((section) => ({
        section,
        label: selfSectionLabel(section),
        entries: entries.filter((entry) => entry.section === section),
      })),
      entries,
    };
  }

  setSelfEntry({
    section,
    key,
    text,
    confidence = 0.6,
    evidence = [],
    now = Date.now(),
  } = {}) {
    if (!SELF_SECTIONS.includes(section)) {
      throw new Error(`self section must be one of: ${SELF_SECTIONS.join(', ')}`);
    }
    const clean = assertSelfText(text);
    const resolved = this.#resolveSelfEvidence(evidence);
    if (resolved.length === 0) throw new Error('self evidence is required');
    if (!this.state.self || typeof this.state.self !== 'object') this.state.self = { entries: [] };
    if (!Array.isArray(this.state.self.entries)) this.state.self.entries = [];
    const entries = this.state.self.entries;
    const stableKey = String(key ?? '').trim() || `${section}.auto`;
    const existing = entries.find((entry) => entry.section === section
      && entry.key === stableKey
      && entry.status === 'active');
    const value = {
      section,
      key: stableKey,
      text: clean,
      confidence: clampSelfConfidence(confidence),
      evidence: resolved,
      updatedAt: iso(now),
    };
    if (existing) {
      Object.assign(existing, value);
      this.save();
      return { ...existing };
    }
    const entry = {
      id: selfIdFor({ section, key: stableKey, text: clean, now }),
      ...value,
      status: 'active',
      createdAt: iso(now),
    };
    entries.push(entry);
    if (entries.length > 200) entries.splice(0, entries.length - 200);
    this.save();
    return { ...entry };
  }

  archiveSelfEntry(id, now = Date.now()) {
    const entry = (this.state.self?.entries ?? []).find((row) => row.id === id);
    if (!entry) throw new Error(`self entry not found: ${id}`);
    entry.status = 'archived';
    entry.updatedAt = iso(now);
    this.save();
    return { ...entry };
  }

  /** Compact self block; read-only, never an affinity event. */
  selfContext() {
    if (this.options.selfProfileEnabled === false) return null;
    const entries = this.selfEntries();
    if (entries.length === 0) return null;
    const pick = (section) => entries.find((entry) => entry.section === section) ?? null;
    // 每个分区只取第一条会让「我的倾向」后面的条目（比如形象）永远进不了上下文
    const joinSection = (sections, cap) => {
      const rows = entries.filter((entry) => sections.includes(entry.section));
      if (!rows.length) return null;
      // 保留全部，只做个上限保护，别把上下文撑爆
      return { text: rows.slice(0, cap).map((entry) => String(entry.text ?? '')).join('；') };
    };
    const identityAll = entries.filter((entry) => entry.section === 'identity');
    const identity = identityAll.length
      ? { text: identityAll.map((entry) => String(entry.text ?? '')).join('；') }
      : null;
    const boundary = joinSection(['boundary'], 4);
    const commitment = joinSection(['commitment'], 4);
    const trait = joinSection(['trait', 'preference'], 8);
    const focus = joinSection(['focus'], 3);
    const line = (label, entry) => (entry
      ? `${label}：${Array.isArray(entry.texts) ? entry.texts.join('；') : String(entry.text ?? '').slice(0, 200)}`
      : null);
    return [
      '【我是谁·我目前对自己的理解，不是判决】',
      line('我是谁', identity),
      line('我的倾向', trait),
      line('我的边界', boundary),
      line('我答应过', commitment),
      line('我现在', focus),
      '这些可以被新经历修正；不拿它当事实压人，也不拿它替代当前对话。',
    ].filter(Boolean).join('\n');
  }

  setCognition({
    personId,
    key,
    text,
    kind = 'theme',
    confidence = 0.55,
    evidence = [],
    counterEvidence = [],
    coverage = 'low',
    source = 'model',
    now = Date.now(),
  } = {}) {
    const person = this.getPerson(personId);
    if (!person) throw new Error('unknown person');
    const cleanKey = String(key ?? '').trim().slice(0, 80);
    const cleanText = String(text ?? '').replace(/\s+/gu, ' ').trim().slice(0, 320);
    if (!cleanKey) throw new Error('cognition key is required');
    if (!cleanText) throw new Error('cognition text is required');
    if (COGNITION_ABSOLUTE_WORDS.test(cleanText)) {
      throw new Error('cognition text contains an absolute/diagnostic claim');
    }
    if (!COGNITION_KINDS.includes(kind)) throw new Error(`unsupported cognition kind: ${kind}`);
    const resolvedEvidence = this.#resolveCognitionEvidence(evidence, person, 'evidence');
    if (resolvedEvidence.length === 0) {
      throw new Error('at least one evidence item is required');
    }
    const resolvedCounter = this.#resolveCognitionEvidence(counterEvidence, person, 'counter_evidence');
    const requestedCap = Math.min(COGNITION_CONFIDENCE_CAP, clamp(Number(confidence ?? 0.55), 0.05, 1));
    const contamination = contaminationGuard({
      key: cleanKey,
      evidenceCount: resolvedEvidence.length,
      confidence: requestedCap,
      enabled: this.options.cognitionGuardEnabled === true,
    });
    const cap = contamination.confidence;
    const previous = this.cognitions
      .filter((row) => row.person_id === person.id
        && row.key === cleanKey
        && (row.status === 'active' || row.status === 'dormant'))
      .sort((a, b) => Date.parse(b.updated_at ?? '') - Date.parse(a.updated_at ?? ''))[0] ?? null;
    const id = `cog_${fingerprintOf(`${person.id}|${cleanKey}|${cleanText}|${now}`).slice(0, 12)}`;
    const record = {
      op: 'put',
      cognition_id: id,
      person_id: person.id,
      key: cleanKey,
      kind,
      text: cleanText,
      confidence: cap,
      status: 'active',
      evidence: resolvedEvidence,
      counter_evidence: resolvedCounter,
      coverage: ['low', 'medium', 'high'].includes(coverage) ? coverage : 'low',
      affinity_at_synthesis: Number(person.total + Number(person.tempAffinity ?? 0)),
      mood_at_synthesis: Number(this.#effectiveMoodFor(person, now)),
      source: source === 'local' ? 'local' : 'model',
      contamination_guarded: contamination.guarded,
      contamination_reason: contamination.reason ?? null,
      created_at: iso(now),
      updated_at: iso(now),
      supersedes: previous?.cognition_id ?? null,
      superseded_by: null,
    };
    if (previous) {
      previous.status = 'superseded';
      previous.superseded_by = id;
      previous.updated_at = iso(now);
      this.store.appendCognition({
        op: 'supersede',
        cognition_id: previous.cognition_id,
        superseded_by: id,
        updated_at: iso(now),
      });
    }
    this.store.appendCognition(record);
    this.cognitions.push(record);
    return this.#cognitionView(record);
  }

  archiveCognition({ personId, id, reason = '', now = Date.now() } = {}) {
    const person = this.getPerson(personId);
    if (!person) throw new Error('unknown person');
    const cognitionId = String(id ?? '').trim();
    const row = this.cognitions.find((entry) => entry.cognition_id === cognitionId
      && entry.person_id === person.id
      && (entry.status === 'active' || entry.status === 'dormant'));
    if (!row) throw new Error('active cognition not found');
    row.status = 'archived';
    row.updated_at = iso(now);
    this.store.appendCognition({
      op: 'archive',
      cognition_id: row.cognition_id,
      status: 'archived',
      reason: String(reason ?? '').slice(0, 160),
      updated_at: iso(now),
    });
    return this.#cognitionView(row);
  }

  cognitionContext(personId, { query = '', limit = 2, now = Date.now() } = {}) {
    const person = this.getPerson(personId);
    if (!person) return [];
    const text = String(query ?? '').trim();
    const clarity = this.#memoryClarity(person, now);
    const baseLimit = Math.max(1, Math.min(5, Number(limit) || 2));
    const effectiveLimit = Math.max(1, Math.round(baseLimit * (0.55 + 0.45 * clarity)));
    return this.cognitions
      .filter((row) => row.person_id === person.id
        && (row.status === 'active' || row.status === 'dormant'))
      .map((row) => {
        const haystack = `${row.text ?? ''} ${row.key ?? ''} ${(row.evidence ?? []).map((item) => item.summary).join(' ')}`;
        return {
          row,
          relevance: text ? Math.max(relevanceOf(text, haystack), queryCoverageOf(text, haystack)) : 0,
        };
      })
      .filter(({ relevance }) => !text || relevance >= 0.05)
      .sort((a, b) => b.relevance - a.relevance
        || Date.parse(b.row.updated_at ?? '') - Date.parse(a.row.updated_at ?? ''))
      .slice(0, effectiveLimit)
      .map(({ row, relevance }) => {
        const view = {
          ...this.#cognitionView(row),
          relevance: Number(relevance.toFixed(3)),
        };
        if (clarity < 0.85) {
          // 理解卡整段进上下文：以前按清晰度把话切掉一半，看得见开头看不见
          // 后半句，反而误事。这里只降置信度，不动正文。
          view.confidence = Number((Number(view.confidence ?? 0) * (0.55 + 0.45 * clarity)).toFixed(2));
          view.memory_clarity = Number(clarity.toFixed(3));
        }
        return view;
      });
  }

  #loadCognitions() {
    const rows = this.store.readCognitions?.() ?? [];
    const byId = new Map();
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const id = String(row.cognition_id ?? '').trim();
      if (!id) continue;
      if (row.op === 'archive') {
        const existing = byId.get(id);
        if (existing) {
          existing.status = 'archived';
          existing.updated_at = row.updated_at ?? existing.updated_at;
        }
        continue;
      }
      if (row.op === 'supersede') {
        const existing = byId.get(id);
        if (existing) {
          existing.status = 'superseded';
          existing.superseded_by = row.superseded_by ?? existing.superseded_by ?? null;
          existing.updated_at = row.updated_at ?? existing.updated_at;
        }
        continue;
      }
      const text = String(row.text ?? '').trim();
      if (!text) continue;
      byId.set(id, {
        ...row,
        cognition_id: id,
        status: ['active', 'dormant', 'archived', 'superseded'].includes(row.status) ? row.status : 'active',
        evidence: Array.isArray(row.evidence) ? row.evidence : [],
        counter_evidence: Array.isArray(row.counter_evidence) ? row.counter_evidence : [],
        confidence: clamp(Number(row.confidence ?? 0.55), 0, COGNITION_CONFIDENCE_CAP),
      });
    }
    this.cognitions = [...byId.values()];
  }

  getPerson(personId) {
    const id = String(personId || this.options.defaultPerson || 'user').trim() || 'user';
    return this.state.persons[id];
  }

  /**
   * A person card is a representation, not an identity: it describes who this
   * instance understands the other person to be. Relation cards may carry no
   * affinity target at all (for example a sister instance), so setting a card
   * never invents an event or changes an existing total.
   */
  getPersonCard(personId) {
    const person = this.getPerson(personId);
    if (!person) return { known: false, personId: String(personId ?? '') };
    return {
      known: true,
      personId: person.id,
      displayName: person.displayName ?? null,
      relation: person.relation ?? null,
      cardKind: person.cardKind ?? null,
      branch: person.branch ?? null,
      notes: person.notes ?? null,
      affinityTarget: person.affinityTarget !== false,
      totalAffinity: person.total,
      state: person.state ?? 'active',
      createdAt: person.createdAt ?? null,
      updatedAt: person.updatedAt ?? null,
    };
  }

  setPersonCard(personId, {
    displayName,
    relation,
    cardKind,
    branch,
    notes,
    affinityTarget,
  } = {}, now = Date.now()) {
    const id = String(personId || '').trim();
    if (!id) throw new Error('person card requires a person_id');
    const person = this.ensurePerson(id, 'direct', now);
    if (displayName !== undefined) person.displayName = String(displayName).trim() || null;
    if (relation !== undefined) person.relation = String(relation).trim() || null;
    if (cardKind !== undefined) person.cardKind = String(cardKind).trim() || null;
    if (branch !== undefined) person.branch = String(branch).trim() || null;
    if (notes !== undefined) person.notes = String(notes).trim() || null;
    if (typeof affinityTarget === 'boolean') person.affinityTarget = affinityTarget;
    person.cardUpdatedAt = iso(now);
    person.updatedAt = iso(now);
    this.save();
    return this.getPersonCard(id);
  }

  /** Rename only the display label; the person id and all memories stay put. */
  renamePersonCard(personId, displayName, now = Date.now()) {
    const id = String(personId || '').trim();
    const name = String(displayName ?? '').trim();
    if (!id) throw new Error('person card requires a person_id');
    if (!name) throw new Error('person card requires a non-empty display name');
    const person = this.getPerson(id);
    if (!person) throw new Error(`person not found: ${id}`);
    person.displayName = name.slice(0, 40);
    person.cardUpdatedAt = iso(now);
    person.updatedAt = iso(now);
    this.save();
    return this.getPersonCard(id);
  }

  /**
   * "Delete" a card by archiving it. Memories, knowledge, and logs stay; an
   * archived person is simply out of the active attention surface.
   */
  archivePersonCard(personId, { reason = '', now = Date.now() } = {}) {
    const id = String(personId || '').trim();
    const person = this.getPerson(id);
    if (!person) throw new Error(`person not found: ${id}`);
    if (person.state !== 'archived') {
      person.state = 'archived';
      person.archivedAt = iso(now);
      person.archiveReason = String(reason ?? '').slice(0, 200) || 'archived-from-card';
      person.updatedAt = iso(now);
      this.save();
    }
    return { ...this.getPersonCard(id), archived: true };
  }

  /** One-way session link metadata. It never merges or copies memories. */
  linkSession(sessionId, targetSessionId, { label = '', now = Date.now() } = {}) {
    const source = String(sessionId || '').trim();
    const target = String(targetSessionId || '').trim();
    if (!source || !target) throw new Error('session link needs source and target session ids');
    if (source === target) throw new Error('a session cannot link to itself');
    const links = this.state.sessionLinks ??= {};
    const rows = Array.isArray(links[source]) ? links[source] : [];
    const existing = rows.find((row) => row.sessionId === target);
    if (existing) {
      if (label !== undefined) existing.label = String(label ?? '').trim() || existing.label || null;
      existing.updatedAt = iso(now);
    } else {
      rows.push({
        sessionId: target,
        label: String(label ?? '').trim() || null,
        createdAt: iso(now),
        updatedAt: iso(now),
      });
    }
    links[source] = rows.slice(-20);
    this.save();
    return this.listSessionLinks(source);
  }

  unlinkSession(sessionId, targetSessionId) {
    const source = String(sessionId || '').trim();
    const target = String(targetSessionId || '').trim();
    const links = this.state.sessionLinks ?? {};
    const rows = Array.isArray(links[source]) ? links[source] : [];
    links[source] = rows.filter((row) => row.sessionId !== target);
    this.save();
    return this.listSessionLinks(source);
  }

  listSessionLinks(sessionId) {
    const source = String(sessionId || '').trim();
    const rows = this.state.sessionLinks?.[source];
    return Array.isArray(rows) ? rows.map((row) => ({ ...row })) : [];
  }

  #noteCatchphrase(personId, text, now) {
    const id = String(personId || '').trim();
    const source = String(text ?? '').trim();
    if (!id || !source) return;
    const candidates = absoluteTags(source, 8)
      .map((tag) => String(tag ?? '').trim())
      .filter((tag) => tag.length >= 2 && tag.length <= 16)
      .filter((tag) => !/^(?:用户|今天|这个|那个|什么|怎么|就是|还是|可以)$/u.test(tag));
    if (candidates.length === 0) return;
    const store = this.state.catchphrases ??= {};
    const personStore = store[id] && typeof store[id] === 'object' ? store[id] : {};
    personStore.short ??= {};
    personStore.long ??= {};
    const shortCutoff = now - (Number(this.options.catchphraseShortHours) || 6) * 3_600_000;
    const longCutoff = now - (Number(this.options.catchphraseLongDays) || 14) * 86_400_000;
    for (const tag of new Set(candidates)) {
      for (const [windowName, cutoff] of [['short', shortCutoff], ['long', longCutoff]]) {
        const bucket = personStore[windowName];
        const row = bucket[tag];
        if (!row || Date.parse(row.lastAt ?? '') < cutoff) {
          bucket[tag] = { count: 1, firstAt: iso(now), lastAt: iso(now) };
        } else {
          row.count = Number(row.count ?? 0) + 1;
          row.lastAt = iso(now);
        }
      }
    }
    for (const windowName of ['short', 'long']) {
      const bucket = personStore[windowName];
      for (const [tag, row] of Object.entries(bucket)) {
        const cutoff = windowName === 'short' ? shortCutoff : longCutoff;
        if (Date.parse(row.lastAt ?? '') < cutoff) delete bucket[tag];
      }
    }
    store[id] = personStore;
  }

  catchphraseList(personId, { now = Date.now() } = {}) {
    const id = String(personId || '').trim();
    const personStore = this.state.catchphrases?.[id];
    if (!personStore) return [];
    const shortCutoff = now - (Number(this.options.catchphraseShortHours) || 6) * 3_600_000;
    const longCutoff = now - (Number(this.options.catchphraseLongDays) || 14) * 86_400_000;
    const rows = [];
    const short = personStore.short ?? {};
    const long = personStore.long ?? {};
    for (const [tag, row] of Object.entries(long)) {
      if (Date.parse(row.lastAt ?? '') < longCutoff) continue;
      const shortRow = short[tag];
      const shortCount = shortRow && Date.parse(shortRow.lastAt ?? '') >= shortCutoff
        ? Number(shortRow.count ?? 0)
        : 0;
      const longCount = Number(row.count ?? 0);
      rows.push({
        tag,
        shortCount,
        longCount,
        dualWindow: shortCount >= (Number(this.options.catchphraseMinShort) || 2)
          && longCount >= (Number(this.options.catchphraseMinLong) || 3),
        dual_window: shortCount >= (Number(this.options.catchphraseMinShort) || 2)
          && longCount >= (Number(this.options.catchphraseMinLong) || 3),
        firstAt: row.firstAt ?? null,
        lastAt: row.lastAt ?? null,
      });
    }
    rows.sort((a, b) => Number(b.dualWindow) - Number(a.dualWindow)
      || b.shortCount - a.shortCount
      || b.longCount - a.longCount
      || a.tag.localeCompare(b.tag));
    return rows.slice(0, 12);
  }

  /** Read-only event clusters for recall/UI; originals are never merged. */
  clusterEvents(personId, {
    windowHours = this.options.eventClusterWindowHours,
    minShared = this.options.eventClusterMinShared,
    now = Date.now(),
  } = {}) {
    if (this.options.eventClusterEnabled === false) return [];
    const id = String(personId || this.options.defaultPerson || 'user');
    const rows = this.state.memories.filter((memory) => memory.personId === id
      && memory.memoryStatus !== 'draft'
      && memory.memoryStatus !== 'migrated'
      && memory.sourceType !== 'background'
      && Number(memory.delta ?? 0) !== 0);
    return clusterMemories(rows, { windowHours, minShared });
  }

  /**
   * B1: turn the old per-streak background rows into one substantive daily row.
   * The originals are kept as `migrated` audit rows, never deleted. Merging does
   * not add affinity; it only removes the UI-only grouping workaround.
   */
  migrateLegacyBackground({ dryRun = false, now = Date.now() } = {}) {
    const groups = new Map();
    for (const memory of this.state.memories) {
      if (!memory || memory.sourceType !== 'background') continue;
      if (memory.memoryType !== 'background_compression') continue;
      if (memory.memoryStatus === 'migrated' || memory.memoryStatus === 'draft') continue;
      if (memory.migrationState === 'substantive') continue;
      const day = String(memory.periodKey ?? memory.timeSpanStart ?? memory.createdAt ?? '').slice(0, 10);
      if (!day) continue;
      const key = `${memory.personId}\u0000${day}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(memory);
    }
    const plans = [];
    for (const [key, rows] of groups) {
      if (rows.length < 2) continue;
      const [personId, day] = key.split('\u0000');
      const sorted = [...rows].sort((a, b) => Date.parse(a.createdAt ?? '') - Date.parse(b.createdAt ?? ''));
      const members = [];
      const seenMembers = new Set();
      for (const row of sorted) {
        for (const member of row.members ?? []) {
          const memberKey = member.id ?? member.fingerprint ?? member.summary;
          if (!memberKey || seenMembers.has(memberKey)) continue;
          seenMembers.add(memberKey);
          members.push(member);
        }
      }
      const tags = [...new Set(sorted.flatMap((row) => row.emotionTags ?? []).map(String))];
      const quality = sorted.reduce((sum, row) => sum + (Number(row.qualityScore ?? row.backgroundWeight ?? 0) || 0), 0);
      const basePriority = Math.max(0, ...sorted.map((row) => Number(row.basePriority ?? 0) || 0));
      const first = sorted[0];
      const last = sorted[sorted.length - 1];
      const newId = `bg_migrated_${day}_${String(personId).replace(/[^a-z0-9_-]/giu, '_')}`;
      const summary = `与「${personId}」的旧背景合并：${sorted.length} 条 / ${day}`;
      const detail = members.length > 0
        ? members.map((member, index) => `${index + 1}. ${member.summary}`).join('\n')
        : sorted.map((row) => row.summary).join('\n');
      const layers = buildMemoryLayers(summary, detail, tags.length > 0 ? tags : ['背景', '旧背景']);
      const plan = {
        newId,
        personId,
        day,
        sourceIds: sorted.map((row) => row.id),
        memberCount: members.length,
        quality,
        basePriority,
      };
      plans.push(plan);
      if (dryRun) continue;
      const merged = {
        ...first,
        id: newId,
        backgroundId: newId,
        memoryType: 'background_compression',
        sourceType: 'background',
        summary,
        delta: 0,
        effectiveDelta: 0,
        valence: 'neutral',
        basePriority,
        qualityScore: quality,
        backgroundWeight: quality,
        weeklyEligible: sorted.some((row) => row.weeklyEligible === true),
        periodKey: day,
        activeDays: 1,
        emptyDays: 0,
        coverage: 1,
        peakAbsDelta: 0,
        emotionTags: tags.length > 0 ? tags : ['背景', '旧背景'],
        eventTags: [...new Set(sorted.flatMap((row) => row.eventTags ?? []))],
        createdAt: first.createdAt ?? iso(now),
        updatedAt: iso(now),
        timeSpanStart: first.timeSpanStart ?? first.createdAt ?? null,
        timeSpanEnd: last.timeSpanEnd ?? last.createdAt ?? null,
        interactionCount: sorted.reduce((sum, row) => sum + (Number(row.interactionCount ?? 0) || 0), 0),
        compressedLogIds: [...new Set(sorted.flatMap((row) => row.compressedLogIds ?? []))],
        derivedFrom: [...new Set(sorted.flatMap((row) => row.derivedFrom ?? []))],
        members,
        memberCount: members.length,
        firstMember: members[0]?.summary ?? '',
        layers,
        qualityWeighted: quality > 0,
        settlementState: 'settled',
        migrationState: 'substantive',
        legacySourceIds: sorted.map((row) => row.id),
        migratedAt: iso(now),
      };
      for (const row of sorted) {
        row.memoryStatus = 'migrated';
        row.migratedInto = newId;
        row.migrationState = 'source';
        row.updatedAt = iso(now);
      }
      this.state.memories.push(merged);
    }
    if (!dryRun && plans.length > 0) this.save();
    return {
      dryRun,
      groups: plans.length,
      sourceRows: plans.reduce((sum, plan) => sum + plan.sourceIds.length, 0),
      plans,
    };
  }

  ensurePerson(personId, sourceType = 'direct', now = Date.now()) {
    const id = String(personId || this.options.defaultPerson || 'user').trim() || 'user';
    let person = this.state.persons[id];
    if (!person) {
      const heard = sourceType === 'third_party';
      person = {
        id,
        total: 0,
        affinityEvent: 0,
        affinityBackground: 0,
        state: heard ? 'heard' : 'active',
        origin: heard ? 'third_party' : 'direct',
        hasDirect: !heard,
        priority: 0,
        priorityCap: priorityCapOf(0, this.options),
        judgeCounts: { local: 0, fallback: 0, model: 0 },
        tempAffinity: 0,
        tempPeak: 0,
        tempFixed: 0,
        tempFixLevel: 0,
        tempSign: 0,
        tempTags: [],
        tempStartedAt: null,
        tempLastAt: iso(now),
        createdAt: iso(now),
        updatedAt: iso(now),
        lastEventAt: null,
        lastContactAt: iso(now),
        lastDecayAt: iso(now),
        eventCount: 0,
        memoryClarity: 1,
      };
      this.state.persons[id] = person;
      this.#enforcePersonLimit(now);
    }
    return person;
  }

  #enforcePersonLimit(now) {
    const people = Object.values(this.state.persons);
    const limit = Math.max(1, Number(this.options.maxPersons) || 50);
    if (people.length <= limit) return;
    const sorted = people
      .filter((person) => person.state !== 'archived')
      .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0)
        || Date.parse(a.lastEventAt ?? a.updatedAt) - Date.parse(b.lastEventAt ?? b.updatedAt));
    const victim = sorted[0];
    if (victim) {
      victim.state = 'archived';
      victim.archivedAt = iso(now);
      victim.updatedAt = iso(now);
    }
  }

  #recomputePerson(person, now = Date.now()) {
    person.affinityEvent = Number(person.affinityEvent ?? person.total ?? 0);
    person.affinityBackground = Number(person.affinityBackground ?? 0);
    person.total = clamp(
      person.affinityEvent + person.affinityBackground,
      this.options.affinityMin,
      this.options.affinityMax,
    );
    person.priorityCap = priorityCapOf(person.total, this.options);
    person.updatedAt = iso(now);
    return person;
  }

  #moodSignFrom(tags, summary) {
    const { valence } = normalizeEmotionTags(tags, summary);
    if (valence === 'positive') return 1;
    if (valence === 'negative') return -1;
    return 0;
  }

  #moodStepFor(delta, tags, summary, currentAbs) {
    if (!this.options.moodEnabled) return 0;
    let sign = 0;
    let step = 0;
    if (Number(delta) !== 0) {
      sign = Math.sign(Number(delta));
      step = Math.min(
        Number(this.options.moodStepMax) || 10,
        Math.abs(Number(delta)) * (Number(this.options.moodPerDelta) || 2),
      );
    } else {
      sign = this.#moodSignFrom(tags, summary);
      if (sign === 0) return 0;
      step = Number(this.options.moodZeroStep) || 2;
      if ((tags ?? []).some((tag) => /(?:极度|强烈|非常|超)/u.test(String(tag)))) step *= 2;
    }
    if (step <= 0) return 0;
    if (currentAbs >= 60) step = Math.max(1, step - 2);
    else if (currentAbs >= 30) step = Math.max(1, step - 1);
    return sign * step;
  }

  #decayTempImportance(factor, now) {
    const rate = Math.max(0, Math.min(1, Number(factor) || 0.8));
    for (const memory of this.state.memories) {
      if (!Number(memory.tempImportance)) continue;
      memory.tempImportance = Number((Number(memory.tempImportance) * rate).toFixed(3));
      memory.lastRecalledAt = iso(now);
    }
  }

  #isoWeekKey(dateText) {
    const base = new Date(`${String(dateText).slice(0, 10)}T00:00:00Z`);
    if (!Number.isFinite(base.getTime())) return null;
    const date = new Date(base);
    const day = (date.getUTCDay() + 6) % 7;
    date.setUTCDate(date.getUTCDate() - day + 3);
    const firstThursday = new Date(Date.UTC(date.getUTCFullYear(), 0, 4));
    const firstDay = (firstThursday.getUTCDay() + 6) % 7;
    firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDay + 3);
    const week = 1 + Math.round((date - firstThursday) / (7 * 86_400_000));
    return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
  }

  #periodMonthOf(dateText) {
    return String(dateText ?? '').slice(0, 7);
  }

  #daysInMonth(monthKey) {
    const [year, month] = String(monthKey ?? '').split('-').map(Number);
    if (!Number.isFinite(year) || !Number.isFinite(month)) return 30;
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
  }

  #daysInYear(yearKey) {
    const year = Number(yearKey);
    if (!Number.isFinite(year)) return 365;
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 366 : 365;
  }

  #rollupPeriods(now = Date.now()) {
    const currentWeek = this.#isoWeekKey(new Date(now).toISOString().slice(0, 10));
    const currentMonth = new Date(now).toISOString().slice(0, 7);
    const currentYear = new Date(now).toISOString().slice(0, 4);
    const created = { weeks: 0, months: 0, years: 0 };
    this.state.calendar = this.state.calendar && typeof this.state.calendar === 'object' ? this.state.calendar : {};

    // Backfill calendar from existing day rows and intra-day compression rows
    // so old installs keep rolling up without a migration script.
    for (const memory of this.state.memories) {
      if (!memory.personId) continue;
      if (memory.memoryType !== 'period_day' && memory.memoryType !== 'background_compression') continue;
      const dayKey = memory.periodKey ?? String(memory.createdAt ?? '').slice(0, 10);
      if (!dayKey) continue;
      this.state.calendar[memory.personId] = this.state.calendar[memory.personId] && typeof this.state.calendar[memory.personId] === 'object'
        ? this.state.calendar[memory.personId]
        : {};
      if (!this.state.calendar[memory.personId][dayKey]) {
        this.state.calendar[memory.personId][dayKey] = Number(memory.interactionCount) > 0 ? 'active' : 'empty';
      }
    }

    const persons = [...new Set([
      ...Object.keys(this.state.calendar),
      ...this.state.memories.map((memory) => memory.personId),
    ])].filter(Boolean);

    for (const personId of persons) {
      const person = this.ensurePerson(personId);
      const calendar = this.state.calendar[personId] ?? {};
      const dayKeys = Object.keys(calendar).sort();
      const settledDays = new Set(this.state.memories
        .filter((memory) => memory.personId === personId
          && ((memory.memoryType === 'period_day' && memory.periodKey)
            || memory.memoryType === 'background_compression'))
        .map((memory) => memory.periodKey ?? String(memory.createdAt ?? '').slice(0, 10))
        .filter(Boolean));

      const weekGroups = new Map();
      for (const day of dayKeys) {
        const weekKey = this.#isoWeekKey(day);
        if (!weekKey) continue;
        if (!weekGroups.has(weekKey)) weekGroups.set(weekKey, []);
        weekGroups.get(weekKey).push(day);
      }
      for (const [weekKey, days] of weekGroups) {
        if (weekKey === currentWeek) continue; // in progress; settle next week
        if (this.state.memories.some((memory) => memory.memoryType === 'period_week'
          && memory.personId === personId && memory.periodKey === weekKey)) continue;
        const activeDays = days.filter((day) => calendar[day] === 'active').length;
        if (activeDays === 0) continue;
        if (!days.some((day) => settledDays.has(day))) continue;
        const emptyDays = 7 - activeDays;
        const coverage = Math.max(0, Math.min(1, activeDays / 7));
        // Only rows created under the weekly model are eligible. Legacy
        // compression/day rows already paid their direct affinity; re-paying
        // them here would double count the same zero events.
        const dayRows = this.state.memories.filter((memory) => memory.personId === personId
          && memory.memoryType === 'period_day'
          && memory.weeklyEligible === true
          && days.includes(memory.periodKey));
        const compressionRows = this.state.memories.filter((memory) => memory.personId === personId
          && memory.memoryType === 'background_compression'
          && memory.memoryStatus !== 'migrated'
          && memory.weeklyEligible === true
          && days.includes(memory.periodKey ?? String(memory.createdAt ?? '').slice(0, 10)));
        const weekQuality = [...dayRows, ...compressionRows]
          .reduce((sum, memory) => sum + Math.max(0, Number(memory.qualityScore ?? memory.delta ?? 0) || 0), 0);
        const backgroundScale = Math.max(0, Math.min(1, Number(this.options.backgroundScale) || 0));
        const weeklyGain = Number((weekQuality * coverage * backgroundScale).toFixed(3));
        const summary = `${weekKey}：${activeDays} 天有互动、${emptyDays} 天无互动，背景质量 ${weekQuality.toFixed(2)}，覆盖率 ${Math.round(coverage * 100)}%`;
        const derivedFrom = dayRows.map((memory) => memory.id);
        this.#makePeriodMemory({
          person,
          memoryType: 'period_week',
          periodType: 'week',
          periodKey: weekKey,
          periodMonth: this.#periodMonthOf(days[0] ?? new Date(now).toISOString()),
          summary,
          // Empty days lower both the payout and the memory's weight.
          basePriority: 2 * (0.5 + 0.5 * coverage),
          residual: false,
          count: activeDays,
          activeDays,
          emptyDays,
          derivedFrom,
          delta: weeklyGain,
          qualityScore: weekQuality,
          coverage,
          backgroundScale,
          timeSpanStart: `${days[0]}T00:00:00.000Z`,
          timeSpanEnd: `${days[days.length - 1]}T23:59:59.999Z`,
          now,
        });
        created.weeks += 1;
      }

      const weekMemories = this.state.memories.filter((memory) => memory.personId === personId
        && memory.memoryType === 'period_week');
      const monthGroups = new Map();
      for (const week of weekMemories) {
        const monthKey = week.periodMonth ?? this.#periodMonthOf(week.timeSpanStart ?? week.createdAt);
        if (!monthKey) continue;
        if (!monthGroups.has(monthKey)) monthGroups.set(monthKey, []);
        monthGroups.get(monthKey).push(week);
      }
      for (const [monthKey, weeks] of monthGroups) {
        if (monthKey === currentMonth) continue; // in progress
        if (this.state.memories.some((memory) => memory.memoryType === 'period_month'
          && memory.personId === personId && memory.periodKey === monthKey)) continue;
        const activeDays = weeks.reduce((sum, week) => sum + Number(week.activeDays ?? week.interactionCount ?? 0), 0);
        if (activeDays === 0) continue;
        const emptyDays = Math.max(0, this.#daysInMonth(monthKey) - activeDays);
        const coverage = Math.max(0, Math.min(1, activeDays / this.#daysInMonth(monthKey)));
        const summary = `${monthKey}：${activeDays} 天有互动、${emptyDays} 天无互动，覆盖率 ${Math.round(coverage * 100)}%`;
        this.#makePeriodMemory({
          person,
          memoryType: 'period_month',
          periodType: 'month',
          periodKey: monthKey,
          summary,
          basePriority: 1.2 * (0.5 + 0.5 * coverage),
          residual: false,
          count: activeDays,
          activeDays,
          emptyDays,
          coverage,
          derivedFrom: weeks.map((week) => week.id),
          timeSpanStart: weeks[0]?.timeSpanStart ?? weeks[0]?.createdAt,
          timeSpanEnd: weeks[weeks.length - 1]?.timeSpanEnd ?? weeks[weeks.length - 1]?.createdAt,
          now,
        });
        created.months += 1;
      }

      const monthMemories = this.state.memories.filter((memory) => memory.personId === personId
        && memory.memoryType === 'period_month');
      const yearGroups = new Map();
      for (const month of monthMemories) {
        const yearKey = String(month.periodKey ?? '').slice(0, 4);
        if (!yearKey) continue;
        if (!yearGroups.has(yearKey)) yearGroups.set(yearKey, []);
        yearGroups.get(yearKey).push(month);
      }
      for (const [yearKey, months] of yearGroups) {
        if (yearKey === currentYear) continue; // in progress
        if (this.state.memories.some((memory) => memory.memoryType === 'period_year'
          && memory.personId === personId && memory.periodKey === yearKey)) continue;
        const activeDays = months.reduce((sum, month) => sum + Number(month.activeDays ?? month.interactionCount ?? 0), 0);
        if (activeDays === 0) continue;
        const emptyDays = Math.max(0, this.#daysInYear(yearKey) - activeDays);
        const coverage = Math.max(0, Math.min(1, activeDays / this.#daysInYear(yearKey)));
        const summary = `${yearKey}：${activeDays} 天有互动、${emptyDays} 天无互动，覆盖率 ${Math.round(coverage * 100)}%`;
        this.#makePeriodMemory({
          person,
          memoryType: 'period_year',
          periodType: 'year',
          periodKey: yearKey,
          summary,
          basePriority: 0.8 * (0.5 + 0.5 * coverage),
          residual: false,
          count: activeDays,
          activeDays,
          emptyDays,
          coverage,
          derivedFrom: months.map((month) => month.id),
          timeSpanStart: months[0]?.timeSpanStart ?? months[0]?.createdAt,
          timeSpanEnd: months[months.length - 1]?.timeSpanEnd ?? months[months.length - 1]?.createdAt,
          now,
        });
        created.years += 1;
      }
    }
    return created;
  }

  #makePeriodMemory({
    person,
    memoryType,
    periodType,
    periodKey,
    periodMonth = null,
    summary,
    basePriority,
    residual,
    count,
    activeDays = null,
    emptyDays = null,
    timeSpanStart,
    timeSpanEnd,
    derivedFrom = [],
    delta = 0,
    qualityScore = 0,
    coverage = 1,
    backgroundScale = null,
    now,
  }) {
    const resolvedCoverage = Math.max(0, Math.min(1, Number(coverage) || 0));
    const resolvedQuality = Math.max(0, Number(qualityScore) || 0);
    const totalBefore = person.total;
    const effectiveDelta = Number(delta) || 0;
    if (effectiveDelta !== 0) this.#addAffinity(person, effectiveDelta, 'background', now);
    const totalAfter = person.total;
    const memory = {
      id: `mem_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      backgroundId: `bg_${periodType}_${String(periodKey).replace(/[^0-9A-Za-z]/g, '')}_${person.id}`,
      memoryType,
      zeroEvent: true,
      maxUnlockLayer: 'L2',
      periodType,
      periodKey,
      periodMonth,
      periodResidual: Boolean(residual),
      personId: person.id,
      sourceType: 'background',
      affinityDiscount: 1,
      emotionTags: [],
      fingerprint: fingerprintOf(`${person.id}:${memoryType}:${periodKey}`),
      continuousGroupId: null,
      summary,
      delta: effectiveDelta,
      effectiveDelta,
      deltaReason: `period-${periodType}-settlement`,
      judgeSource: 'period_engine',
      isContinuous: false,
      saturationApplied: false,
      totalBefore,
      totalAfter,
      valence: effectiveDelta > 0 ? 'positive' : 'neutral',
      basePriority,
      initialImportance: basePriority,
      tempImportance: 0,
      recallCount: 0,
      lastRecalledAt: null,
      peakAbsDelta: effectiveDelta,
      qualityScore: resolvedQuality,
      backgroundWeight: resolvedQuality * resolvedCoverage,
      coverage: resolvedCoverage,
      backgroundScale: backgroundScale ?? null,
      createdAt: iso(now),
      updatedAt: iso(now),
      retrievedCount: 0,
      lastRetrievedAt: null,
      decayPolicy: `period_${periodType}`,
      compressionSource: `period_${periodType}`,
      interactionCount: count,
      activeDays: activeDays ?? (residual ? 0 : count),
      emptyDays: emptyDays ?? 0,
      timeSpanStart,
      timeSpanEnd,
      compressedLogIds: [],
      // L2 period memories are derived from the lower-level rows they roll
      // up: day rows for weeks, week rows for months, month rows for years.
      derivedFrom: [...new Set(derivedFrom.filter(Boolean))],
      derivedFromKind: 'memory_id',
      repeatCount: 0,
      lastReinforcedAt: null,
      lastEffectiveDelta: effectiveDelta,
      layers: buildMemoryLayers(summary, summary, []),
    };
    this.state.memories.push(memory);
    if (this.state.memories.length > this.options.maxMemories) {
      this.state.memories.splice(0, this.state.memories.length - this.options.maxMemories);
    }
    this.store.appendLog({
      log_id: `log_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: iso(now),
      person_id: person.id,
      source_type: 'background',
      memory_id: memory.id,
      background_id: memory.backgroundId,
      memory_type: memoryType,
      period_type: periodType,
      period_key: periodKey,
      period_residual: Boolean(residual),
      event_summary: summary,
      delta: effectiveDelta,
      effective_delta: effectiveDelta,
      delta_reason: memory.deltaReason,
      judge_source: 'period_engine',
      interaction_count: count,
      quality_score: resolvedQuality,
      background_weight: memory.backgroundWeight,
      coverage: resolvedCoverage,
      background_scale: backgroundScale ?? null,
      active_days: memory.activeDays,
      empty_days: memory.emptyDays,
      total_affinity_before: totalBefore,
      total_affinity_after: totalAfter,
      valence: memory.valence,
      derived_from: memory.derivedFrom,
      session_id: null,
      message_seq: null,
    });
    return memory;
  }

  /** Public wrapper so callers/tests can force a period rollup. */
  rollupPeriods(now = Date.now()) {
    const created = this.#rollupPeriods(now);
    this.save();
    return created;
  }

  #bufferRecall(personId, memoryId, summary, now) {
    if (!this.state.recallBuffer || typeof this.state.recallBuffer !== 'object') this.state.recallBuffer = {};
    const dayKey = String(this.state.time?.logicalDayStart ?? iso(now)).slice(0, 10);
    const key = `${dayKey}:${personId}:${memoryId}`;
    const existing = this.state.recallBuffer[key] ?? {
      dayKey,
      personId,
      memoryId,
      summary: String(summary ?? '').slice(0, 120),
      count: 0,
      firstAt: iso(now),
      lastAt: iso(now),
    };
    existing.count += 1;
    existing.lastAt = iso(now);
    this.state.recallBuffer[key] = existing;
  }

  #isZeroRecallSource(personId, memoryId) {
    const source = this.state.memories.find((memory) => memory.id === memoryId);
    const pendingSource = this.#pendingZeroFor(personId).find((pending) => pending.id === memoryId);
    return Boolean(pendingSource || (source && (
      source.zeroEvent
      || source.maxUnlockLayer === 'L2'
      || source.memoryType === 'period_day'
      || source.memoryType === 'background_compression'
      || Number(source.delta ?? 0) === 0
    )));
  }

  #recallContentKind(personId, memoryId) {
    if (this.#isZeroRecallSource(personId, memoryId)) return 'zero';
    const source = this.state.memories.find((memory) => memory.id === memoryId);
    const delta = Number(source?.delta ?? 0);
    if (delta > 0) return 'positive';
    if (delta < 0) return 'negative';
    return 'zero';
  }

  #settleRecalls(dayKey, now) {
    if (!this.state.recallBuffer || typeof this.state.recallBuffer !== 'object') return;
    const groups = new Map();
    for (const [key, entry] of Object.entries(this.state.recallBuffer)) {
      if (!entry || entry.dayKey !== dayKey || !entry.personId) continue;
      if (!groups.has(entry.personId)) groups.set(entry.personId, []);
      groups.get(entry.personId).push({ ...entry, key });
    }
    for (const [personId, entries] of groups) {
      if (entries.length === 0) continue;
      const person = this.ensurePerson(personId);
      const sourceCount = entries.length;
      const totalCount = entries.reduce((sum, entry) => sum + Math.max(1, Number(entry.count) || 1), 0);
      const summaries = entries.map((entry) => String(entry.summary ?? '').trim() || '一段记忆');
      const contentKinds = entries.map((entry) => this.#recallContentKind(person.id, entry.memoryId));
      const recallContent = {
        positive: contentKinds.filter((kind) => kind === 'positive').length,
        negative: contentKinds.filter((kind) => kind === 'negative').length,
        zero: contentKinds.filter((kind) => kind === 'zero').length,
      };
      // Quality reflects what was actually recalled: positive and negative
      // memories are substantive (1.0 each); 0-event/background material is
      // deliberately cheaper (0.3), so a day of empty chatter cannot look as
      // rich as a day of real events.
      const weightedContent = recallContent.positive * RECALL_CONTENT_WEIGHT.positive
        + recallContent.negative * RECALL_CONTENT_WEIGHT.negative
        + recallContent.zero * RECALL_CONTENT_WEIGHT.zero;
      const quality = sourceCount > 0 ? Number((weightedContent / sourceCount).toFixed(3)) : 0;
      const zeroSource = recallContent.zero === sourceCount;
      if (zeroSource && this.options.recallZeroEventEnabled !== true) {
        // 只有回忆到真正动过好感的往事才算一次「回忆」。全是 0 事件的那轮
        // 只清掉待结算的账，不写回忆记录，也不进日志。
        for (const entry of entries) delete this.state.recallBuffer[entry.key];
        continue;
      }
      const mood = this.#effectiveMoodFor(person, now);
      const v2 = this.options.emotionV2Enabled ? this.#v2Status(person, now) : null;
      const emotionNet = Number(v2?.emotionNet ?? 0);
      // 回忆加分只看回忆起来的事情本身：0 事件不加分，正/负事件按它们当时
      // 加减分的总和乘上比例（默认 10%）。心情和情绪不再直接折成加分。
      const recalledDeltaSum = entries.reduce((sum, entry, index) => {
        if (contentKinds[index] === 'zero') return sum;
        const source = this.state.memories.find((memory) => memory.id === entry.memoryId);
        return sum + (Number(source?.delta ?? 0) || 0);
      }, 0);
      const recallShare = Math.max(0, Math.min(1, Number(this.options.recallDeltaShare ?? 0.1)));
      const desired = zeroSource
        ? 0
        : Number((recalledDeltaSum * (Number.isFinite(recallShare) ? recallShare : 0.1)).toFixed(3));
      this.state.time = this.state.time && typeof this.state.time === 'object' ? this.state.time : {};
      this.state.time.dailyZeroGain = this.state.time.dailyZeroGain && typeof this.state.time.dailyZeroGain === 'object'
        ? this.state.time.dailyZeroGain
        : {};
      const usedGain = Number(this.state.time.dailyZeroGain[person.id] ?? 0);
      const cap = Math.max(0, Number(this.options.dailyBackgroundGainCap) || 0);
      const bonus = desired > 0
        ? Math.max(0, Math.min(desired, cap - usedGain))
        : desired;
      if (bonus > 0) this.state.time.dailyZeroGain[person.id] = Number((usedGain + bonus).toFixed(3));
      const capped = desired - bonus > 0.0005;
      const finalZero = Math.abs(bonus) < 0.0005;
      if (bonus >= 0.0005) this.#addAffinity(person, bonus, 'background', now);
      const head = `${dayKey}：回忆了 ${sourceCount} 条记忆，共 ${totalCount} 次`;
      const composition = `正 ${recallContent.positive} / 负 ${recallContent.negative} / 0事件 ${recallContent.zero}，质量 ${quality.toFixed(2)}`;
      const summary = finalZero
        ? (zeroSource
          ? `${head}（${composition}；0 事件，不计好感）`
          : `${head}（${composition}；背景日上限已满，不加分）`)
        : `${head}（${composition}；心情 ${mood >= 0 ? '+' : ''}${mood.toFixed(1)} / 情绪净 ${emotionNet >= 0 ? '+' : ''}${emotionNet.toFixed(1)}）${capped ? '（背景日上限已满，部分加分）' : ''}`;
      const detailText = summaries.map((text, index) => `${index + 1}. ${text}`).join('\n');
      const tags = zeroSource ? ['回忆', '0事件'] : ['回忆'];
      const members = entries.map((entry, index) => ({
        id: entry.key,
        sourceMemoryId: entry.memoryId,
        summary: summaries[index],
        contentKind: contentKinds[index],
        count: Math.max(1, Number(entry.count) || 1),
        firstAt: entry.firstAt,
        lastAt: entry.lastAt,
      }));
      const firstAt = entries.reduce((min, entry) => {
        if (!Number.isFinite(Date.parse(entry.firstAt))) return min;
        return !min || Date.parse(entry.firstAt) < Date.parse(min) ? entry.firstAt : min;
      }, null) ?? iso(now);
      const lastAt = entries.reduce((max, entry) => {
        if (!Number.isFinite(Date.parse(entry.lastAt))) return max;
        return !max || Date.parse(entry.lastAt) > Date.parse(max) ? entry.lastAt : max;
      }, null) ?? iso(now);
      const memory = {
        id: `mem_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        backgroundId: `bg_recall_${dayKey.replace(/-/g, '')}_${person.id}`,
        memoryType: 'period_recall',
        zeroEvent: finalZero,
        maxUnlockLayer: finalZero ? 'L2' : 'L0',
        sourceZero: zeroSource,
        periodType: 'recall',
        periodKey: dayKey,
        periodResidual: false,
        recallRef: entries[0].memoryId ?? null,
        recallRefs: entries.map((entry) => entry.memoryId).filter(Boolean),
        sourceCount,
        memberCount: sourceCount,
        members,
        recallContent,
        qualityScore: quality,
        backgroundWeight: quality,
        coverage: 1,
        personId: person.id,
        sourceType: 'background',
        affinityDiscount: 1,
        emotionTags: tags,
        fingerprint: fingerprintOf(`${person.id}:period_recall:${dayKey}`),
        summary,
        delta: bonus,
        effectiveDelta: bonus,
        deltaReason: finalZero && capped ? 'background-daily-cap' : (finalZero ? (zeroSource ? 'recall-zero-settlement' : 'recall-day-settlement') : (zeroSource ? 'recall-mood-settlement' : 'recall-day-settlement')),
        judgeSource: 'recall_engine',
        isContinuous: false,
        saturationApplied: false,
        totalBefore: person.total - bonus,
        totalAfter: person.total,
        valence: bonus > 0 ? 'positive' : bonus < 0 ? 'negative' : 'neutral',
        basePriority: finalZero ? 0.5 : Math.min(2, 1.0 + quality * 0.8 + sourceCount * 0.02),
        initialImportance: finalZero ? 0.5 : Math.min(2, 1.0 + quality * 0.8 + sourceCount * 0.02),
        tempImportance: 0,
        recallCount: 0,
        lastRecalledAt: null,
        peakAbsDelta: bonus,
        createdAt: iso(now),
        updatedAt: iso(now),
        retrievedCount: 0,
        lastRetrievedAt: null,
        decayPolicy: 'period_day',
        compressionSource: 'recall_day',
        interactionCount: totalCount,
        timeSpanStart: firstAt,
        timeSpanEnd: lastAt,
        compressedLogIds: [],
        repeatCount: 0,
        lastReinforcedAt: null,
        lastEffectiveDelta: bonus,
        layers: buildMemoryLayers(summary, detailText, tags),
      };
      // 强制回忆每轮都跑，记录不能每轮写一条，否则一天几百条。同一天合并成
      // 一条：分数照加，记录只在原条上累加，也不再往日志里塞新行。
      const sameDay = this.state.memories.find((row) => row.fingerprint === memory.fingerprint);
      if (sameDay) {
        sameDay.delta = Number(((Number(sameDay.delta) || 0) + bonus).toFixed(3));
        sameDay.effectiveDelta = sameDay.delta;
        sameDay.lastEffectiveDelta = bonus;
        sameDay.sourceCount = Number(sameDay.sourceCount || 0) + sourceCount;
        sameDay.memberCount = sameDay.sourceCount;
        sameDay.members = [...(sameDay.members ?? []), ...members].slice(-60);
        sameDay.interactionCount = Number(sameDay.interactionCount || 0) + totalCount;
        sameDay.recallContent = {
          positive: Number(sameDay.recallContent?.positive || 0) + recallContent.positive,
          negative: Number(sameDay.recallContent?.negative || 0) + recallContent.negative,
          zero: Number(sameDay.recallContent?.zero || 0) + recallContent.zero,
        };
        sameDay.summary = `${head}（当日合并；本次 ${composition}）`;
        sameDay.timeSpanEnd = lastAt;
        sameDay.updatedAt = iso(now);
        for (const entry of entries) delete this.state.recallBuffer[entry.key];
        continue;
      }
      this.state.memories.push(memory);
      if (this.state.memories.length > this.options.maxMemories) {
        this.state.memories.splice(0, this.state.memories.length - this.options.maxMemories);
      }
      this.store.appendLog({
        log_id: `log_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        timestamp: iso(now),
        person_id: person.id,
        source_type: 'background',
        memory_id: memory.id,
        background_id: memory.backgroundId,
        memory_type: 'period_recall',
        period_type: 'recall',
        period_key: dayKey,
        recall_ref: memory.recallRef,
        recall_refs: memory.recallRefs,
        event_summary: summary,
        source_count: sourceCount,
        recall_content: recallContent,
        quality_score: quality,
        background_weight: quality,
        delta: bonus,
        effective_delta: bonus,
        delta_reason: memory.deltaReason,
        judge_source: 'recall_engine',
        interaction_count: totalCount,
        time_span: `${firstAt} ~ ${lastAt}`,
        session_id: null,
        message_seq: null,
      });
      for (const entry of entries) delete this.state.recallBuffer[entry.key];
    }
  }

  // Calendar-only marker: it never creates, replaces, or scores a memory.
  // Zero-event background memories now come from #recordZero → pendingZero →
  // #settleLogicalDay; legacy #compressStreak is retained only for old data.
  #markCalendarDayActive(personId, now = Date.now()) {
    if (!personId) return;
    const dayKey = iso(now).slice(0, 10);
    this.state.calendar = this.state.calendar && typeof this.state.calendar === 'object' ? this.state.calendar : {};
    this.state.calendar[personId] = this.state.calendar[personId] && typeof this.state.calendar[personId] === 'object'
      ? this.state.calendar[personId]
      : {};
    this.state.calendar[personId][dayKey] = 'active';
  }

  #backfillCalendarFromMemories() {
    this.state.calendar = this.state.calendar && typeof this.state.calendar === 'object' ? this.state.calendar : {};
    let changed = false;
    for (const memory of this.state.memories) {
      if (!memory.personId) continue;
      const type = String(memory.memoryType ?? '');
      let day = null;
      let value = 'active';
      if (type === 'period_day' && memory.periodKey) {
        day = memory.periodKey;
        value = Number(memory.interactionCount) > 0 ? 'active' : 'empty';
      } else if (!type.startsWith('period_') && type !== 'recall') {
        day = String(memory.createdAt ?? '').slice(0, 10);
      }
      if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      const days = this.state.calendar[memory.personId] = this.state.calendar[memory.personId] ?? {};
      if (days[day] !== value) {
        days[day] = value;
        changed = true;
      }
    }
    return changed;
  }

  #calendarSummary(personId, now = Date.now()) {
    const calendar = this.state.calendar?.[personId] ?? {};
    const dayKey = iso(now).slice(0, 10);
    const weekKey = this.#isoWeekKey(dayKey);
    const monthKey = dayKey.slice(0, 7);
    const yearKey = dayKey.slice(0, 4);
    const date = new Date(`${dayKey}T00:00:00Z`);
    const weekElapsed = Number.isFinite(date.getTime()) ? ((date.getUTCDay() + 6) % 7) + 1 : 0;
    const monthElapsed = Number(dayKey.slice(8, 10)) || 0;
    const yearElapsed = Number.isFinite(date.getTime())
      ? Math.floor((date.getTime() - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86_400_000) + 1
      : 0;
    const summarize = (days, elapsed) => {
      const activeDays = days.filter((day) => calendar[day] === 'active').length;
      return {
        activeDays,
        emptyDays: Math.max(0, elapsed - activeDays),
        elapsedDays: elapsed,
        inProgress: true,
      };
    };
    const weekDays = Object.keys(calendar).filter((day) => this.#isoWeekKey(day) === weekKey);
    const monthDays = Object.keys(calendar).filter((day) => day.startsWith(monthKey));
    const yearDays = Object.keys(calendar).filter((day) => day.startsWith(yearKey));
    return {
      currentWeek: { key: weekKey, ...summarize(weekDays, weekElapsed) },
      currentMonth: { key: monthKey, ...summarize(monthDays, monthElapsed) },
      currentYear: { key: yearKey, ...summarize(yearDays, yearElapsed) },
    };
  }

  #markCalendar(dayKey, counts = {}) {
    this.state.calendar = this.state.calendar && typeof this.state.calendar === 'object' ? this.state.calendar : {};
    for (const [pid, rawCount] of Object.entries(counts)) {
      const count = Number(rawCount) || 0;
      this.state.calendar[pid] = this.state.calendar[pid] && typeof this.state.calendar[pid] === 'object'
        ? this.state.calendar[pid]
        : {};
      this.state.calendar[pid][dayKey] = count > 0 ? 'active' : 'empty';
    }
  }

  #fillEmptyCalendarDays(anchor, now) {
    const start = new Date(anchor);
    const end = new Date(now);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) return;
    this.state.calendar = this.state.calendar && typeof this.state.calendar === 'object' ? this.state.calendar : {};
    const persons = Object.keys(this.state.persons ?? {});
    if (persons.length === 0) return;
    const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
    const endDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
    while (cursor.getTime() < endDay.getTime()) {
      const key = cursor.toISOString().slice(0, 10);
      for (const pid of persons) {
        this.state.calendar[pid] = this.state.calendar[pid] && typeof this.state.calendar[pid] === 'object'
          ? this.state.calendar[pid]
          : {};
        if (!this.state.calendar[pid][key]) this.state.calendar[pid][key] = 'empty';
      }
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
  }

  #settleDayMemory(person, dayKey, entries, anchor, now) {
    const existing = this.state.memories.find((memory) => memory.memoryType === 'period_day'
      && memory.personId === person.id && memory.periodKey === dayKey) ?? null;
    const existingMembers = Array.isArray(existing?.members) ? existing.members : [];
    const newMembers = entries.map((entry) => ({
      id: entry.fingerprint ?? entry.id,
      fingerprint: entry.fingerprint ?? entry.id,
      at: entry.at,
      tag: '零事件',
      zeroReason: entry.reason,
      eventTags: entry.tags ?? ['零事件'],
      summary: entry.summary,
      raw: entry.raw ?? entry.summary,
      layers: entry.layers ?? buildMemoryLayers(entry.summary, entry.summary, entry.tags ?? ['零事件'], entry.raw ?? entry.summary),
    }));
    const members = [...existingMembers, ...newMembers];
    // A legacy day row may have category counts but no member list. Preserve
    // those counts instead of dropping the old half of the day.
    const counts = existing && existingMembers.length === 0
      && existing.categoryCounts && typeof existing.categoryCounts === 'object'
      ? { ...existing.categoryCounts }
      : {};
    for (const member of members) {
      const category = categoryOfZero(member.zeroReason ?? 'chat');
      counts[category] = (counts[category] ?? 0) + 1;
    }
    const totalCount = Object.values(counts).reduce((sum, value) => sum + (Number(value) || 0), 0);
    const quality = zeroScoreOfCounts(counts);
    const coverage = Math.max(0, Math.min(1, totalCount / ZERO_FULL_N));
    const boilerplate = new Set(['零事件', '0事件', '零变动', '平静互动']);
    const tagCounts = new Map();
    for (const member of members) {
      for (const rawTag of member.eventTags ?? []) {
        const tag = String(rawTag ?? '').trim();
        if (!tag || boilerplate.has(tag)) continue;
        // Keep the day keyword line readable: drop ASCII-only tokens such as
        // message IDs, but keep Chinese tags and mixed names.
        const rawWord = tag.includes(':') ? tag.slice(tag.indexOf(':') + 1) : tag;
        const hasChinese = /[\u3400-\u9fff]/u.test(rawWord);
        const asciiEntity = /^[A-Za-z][A-Za-z0-9.+ -]{1,24}$/u.test(rawWord)
          && !rawWord.includes('_')
          && !/^[0-9a-f]{12,}$/iu.test(rawWord)
          && !ASCII_TAG_STOP.has(rawWord.toLowerCase());
        if (!hasChinese && !asciiEntity) continue;
        tagCounts.set(tag, Number(tagCounts.get(tag) ?? 0) + 1);
      }
    }
    const tags = [...tagCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 12)
      .map(([tag]) => tag);
    const detailText = members.map((member, index) => {
      const at = String(member.at ?? '').slice(0, 16).replace('T', ' ');
      return `${index + 1}. ${at ? `[${at}] ` : ''}${member.tag ?? '零事件'}：${member.summary}`;
    }).join('\n');
    const statsSummary = `${dayKey}：${totalCount} 次零事件（${zeroCategoryText(counts)}），质量分 ${quality.score.toFixed(2)}`;
    const summary = buildDayDiary(dayKey, members, 150);
    const entityTags = buildDayEntities(members, 30);
    const basePriority = Math.max(Number(existing?.basePriority ?? 0), 3 + Math.min(totalCount, 20) * 0.08);
    const totalBefore = person.total;
    const totalAfter = person.total;
    const compressedLogIds = [
      ...(Array.isArray(existing?.compressedLogIds) ? existing.compressedLogIds : []),
      ...entries.map((entry) => entry.logId).filter(Boolean),
    ];
    const fields = {
      zeroEvent: true,
      settlementState: 'settled',
      maxUnlockLayer: 'L2',
      periodType: 'day',
      periodKey: dayKey,
      periodResidual: totalCount < ZERO_FULL_N,
      personId: person.id,
      sourceType: 'background',
      summary,
      diary: summary,
      statsSummary,
      entityTags,
      delta: 0,
      effectiveDelta: 0,
      deltaReason: 'logical-day-settlement（周结打折）',
      judgeSource: 'period_engine',
      totalBefore,
      totalAfter,
      valence: 'neutral',
      basePriority,
      initialImportance: basePriority,
      peakAbsDelta: 0,
      qualityScore: quality.score,
      backgroundWeight: quality.score * coverage,
      coverage,
      activeDays: 1,
      emptyDays: 0,
      weeklyEligible: true,
      updatedAt: iso(now),
      decayPolicy: 'period_day',
      compressionSource: 'logical_day',
      interactionCount: totalCount,
      categoryCounts: counts,
      timeSpanStart: existing?.timeSpanStart ?? anchor,
      timeSpanEnd: iso(now),
      compressedLogIds,
      derivedFrom: compressedLogIds,
      derivedFromKind: 'event_log_fingerprint',
      eventTags: ['零事件', ...tags],
      emotionTags: ['零事件', '日结'],
      members,
      layers: buildMemoryLayers(summary, detailText, ['零事件', '日结', ...tags], detailText),
    };
    let memory = existing;
    if (memory) {
      Object.assign(memory, fields);
    } else {
      memory = {
        id: `mem_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        backgroundId: `bg_day_${dayKey.replace(/-/g, '')}_${person.id}`,
        memoryType: 'period_day',
        fingerprint: fingerprintOf(`${person.id}:period_day:${dayKey}`),
        continuousGroupId: null,
        isContinuous: false,
        saturationApplied: false,
        tempImportance: 0,
        recallCount: 0,
        lastRecalledAt: null,
        createdAt: iso(now),
        retrievedCount: 0,
        lastRetrievedAt: null,
        repeatCount: 0,
        lastReinforcedAt: null,
        lastEffectiveDelta: 0,
        ...fields,
      };
      this.state.memories.push(memory);
      if (this.state.memories.length > this.options.maxMemories) {
        this.state.memories.splice(0, this.state.memories.length - this.options.maxMemories);
      }
    }
    this.store.appendLog({
      log_id: `log_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: iso(now),
      person_id: person.id,
      source_type: 'background',
      memory_id: memory.id,
      background_id: memory.backgroundId,
      memory_type: 'period_day',
      period_type: 'day',
      period_key: dayKey,
      event_summary: summary,
      delta: 0,
      effective_delta: 0,
      delta_reason: 'logical-day-settlement（周结打折）',
      judge_source: 'period_engine',
      interaction_count: totalCount,
      appended_members: entries.length,
      quality_score: quality.score,
      background_weight: quality.score * coverage,
      coverage,
      active_days: 1,
      empty_days: 0,
      category_counts: counts,
      time_span: `${anchor} ~ ${iso(now)}`,
      session_id: null,
      message_seq: null,
    });
    return memory;
  }

  #settleLogicalDay(now, forced = false) {
    const time = this.state.time;
    const anchor = time.logicalDayStart ?? time.lastInteractionAt ?? iso(now);
    const dayKey = String(anchor).slice(0, 10);
    time.lastSettledDay = dayKey;
    this.#settleRecalls(dayKey, now);
    time.lastSettledAt = iso(now);
    time.lastSettledForced = Boolean(forced);
    const counts = time.dailyZero && typeof time.dailyZero === 'object' ? time.dailyZero : {};
    const details = time.dailyZeroDetail && typeof time.dailyZeroDetail === 'object' ? time.dailyZeroDetail : {};
    const scored = time.dailyZeroScored && typeof time.dailyZeroScored === 'object' ? time.dailyZeroScored : {};
    const scoredDetails = time.dailyZeroScoredDetail && typeof time.dailyZeroScoredDetail === 'object'
      ? time.dailyZeroScoredDetail
      : {};
    const pendingByPerson = this.state.pendingZero && typeof this.state.pendingZero === 'object'
      ? this.state.pendingZero
      : {};
    const pids = new Set([...Object.keys(counts), ...Object.keys(pendingByPerson)]);
    for (const pid of pids) {
      const rawCount = counts[pid];
      const pendingEntries = Array.isArray(pendingByPerson[pid]) ? pendingByPerson[pid] : [];
      if (pendingEntries.length > 0) {
        const person = this.ensurePerson(pid);
        this.#settleDayMemory(person, dayKey, pendingEntries, anchor, now);
        this.state.pendingZero[pid] = [];
        continue;
      }
      const total = Number(rawCount) || 0;
      const alreadyScored = Number(scored[pid]) || 0;
      const pending = Math.max(0, total - alreadyScored);
      if (pending <= 0) continue;
      const pendingDetail = subtractZeroCounts(details[pid] ?? {}, scoredDetails[pid] ?? {});
      const quality = zeroScoreOfCounts(pendingDetail);
      const exists = this.state.memories.some((memory) => memory.memoryType === 'period_day'
        && memory.personId === pid && memory.periodKey === dayKey);
      if (exists) continue;
      const person = this.ensurePerson(pid);
      const totalBefore = person.total;
      // Day settlement records the day's quality and coverage. Affinity is
      // settled once by the weekly rollup, after empty days have been counted.
      const coverage = Math.max(0, Math.min(1, pending / ZERO_FULL_N));
      const totalAfter = person.total;
      const summary = `${dayKey}：${pending} 次零事件（${zeroCategoryText(pendingDetail)}），质量分 ${quality.score.toFixed(2)}`;
      const basePriority = 3 + Math.min(pending, 20) * 0.08;
      const memory = {
        id: `mem_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        backgroundId: `bg_day_${dayKey.replace(/-/g, '')}_${person.id}`,
        memoryType: 'period_day',
        zeroEvent: true,
        maxUnlockLayer: 'L2',
        periodType: 'day',
        periodKey: dayKey,
        periodResidual: pending < ZERO_FULL_N,
        personId: person.id,
        sourceType: 'background',
        affinityDiscount: 1,
        emotionTags: [],
        fingerprint: fingerprintOf(`${person.id}:period_day:${dayKey}`),
        continuousGroupId: null,
        summary,
        delta: 0,
        effectiveDelta: 0,
        deltaReason: 'logical-day-settlement',
        judgeSource: 'period_engine',
        isContinuous: false,
        saturationApplied: false,
        totalBefore,
        totalAfter,
        valence: 'neutral',
        basePriority,
        initialImportance: basePriority,
        tempImportance: 0,
        recallCount: 0,
        lastRecalledAt: null,
        peakAbsDelta: 0,
        qualityScore: quality.score,
        backgroundWeight: quality.score * coverage,
        coverage,
        activeDays: 1,
        emptyDays: 0,
        weeklyEligible: true,
        createdAt: iso(now),
        updatedAt: iso(now),
        retrievedCount: 0,
        lastRetrievedAt: null,
        decayPolicy: 'period_day',
        compressionSource: 'logical_day',
        interactionCount: pending,
        categoryCounts: pendingDetail,
        timeSpanStart: anchor,
        timeSpanEnd: iso(now),
        compressedLogIds: [],
        repeatCount: 0,
        lastReinforcedAt: null,
        lastEffectiveDelta: 0,
        layers: buildMemoryLayers(summary, summary, []),
      };
      this.state.memories.push(memory);
      if (this.state.memories.length > this.options.maxMemories) {
        this.state.memories.splice(0, this.state.memories.length - this.options.maxMemories);
      }
      this.store.appendLog({
        log_id: `log_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        timestamp: iso(now),
        person_id: person.id,
        source_type: 'background',
        memory_id: memory.id,
        background_id: memory.backgroundId,
        memory_type: 'period_day',
        period_type: 'day',
        period_key: dayKey,
        event_summary: summary,
        delta: 0,
        effective_delta: 0,
        delta_reason: 'logical-day-settlement',
        judge_source: 'period_engine',
        interaction_count: pending,
        quality_score: quality.score,
        background_weight: quality.score * coverage,
        coverage,
        active_days: 1,
        empty_days: 0,
        category_counts: pendingDetail,
        time_span: `${anchor} ~ ${iso(now)}`,
        session_id: null,
        message_seq: null,
      });
    }
    const hadZero = Object.values(counts).some((value) => Number(value) > 0);
    const hasCalendar = Object.values(this.state.calendar ?? {}).some((days) => days
      && typeof days === 'object' && Object.keys(days).length > 0);
    if (hadZero || hasCalendar) {
      this.#markCalendar(dayKey, counts);
      this.#fillEmptyCalendarDays(anchor, now);
    }
    this.#rollupPeriods(now);
    time.dailyZero = {};
    time.dailyZeroDetail = {};
    time.dailyZeroScored = {};
    time.dailyZeroScoredDetail = {};
    time.dailyZeroGain = {};
    for (const memory of this.state.memories) {
      memory.tempImportance = 0;
    }
  }

  #catchUpSettlement(now = Date.now()) {
    const time = this.state.time;
    if (!time || typeof time !== 'object' || !time.lastInteractionAt) return;
    const last = Date.parse(time.lastInteractionAt);
    if (!Number.isFinite(last)) return;
    const idleHours = Math.max(0, (now - last) / 3_600_000);
    const dayStart = Date.parse(time.logicalDayStart ?? time.lastInteractionAt);
    const dayAgeHours = Number.isFinite(dayStart) ? (now - dayStart) / 3_600_000 : 0;
    const idleLimit = Number(this.options.logicalDayIdleHours) || 8;
    const maxDay = Math.max(1, Number(this.options.maxLogicalDayHours) || 20);
    if (idleHours < idleLimit && dayAgeHours < maxDay) return;
    this.#settleLogicalDay(now, false);
    time.logicalDayStart = iso(now);
    time.lastInteractionAt = iso(now);
    this.save();
  }

  #touchTime(now = Date.now()) {
    if (!this.state.time || typeof this.state.time !== 'object') {
      this.state.time = { logicalDayStart: null, lastInteractionAt: null, lastSettledDay: null };
    }
    const time = this.state.time;
    if (!time.lastInteractionAt) {
      time.logicalDayStart = iso(now);
      time.lastInteractionAt = iso(now);
      return;
    }
    const last = Date.parse(time.lastInteractionAt);
    if (!Number.isFinite(last)) {
      time.lastInteractionAt = iso(now);
      return;
    }
    const idleHours = Math.max(0, (now - last) / 3_600_000);
    if (idleHours >= (Number(this.options.tempIdleDecayHours) || 2)) {
      this.#decayTempImportance(this.options.tempIdleDecayRate, now);
    }
    const dayStart = Date.parse(time.logicalDayStart ?? time.lastInteractionAt);
    const dayAgeHours = Number.isFinite(dayStart) ? (now - dayStart) / 3_600_000 : 0;
    const maxDay = Math.max(1, Number(this.options.maxLogicalDayHours) || 20);
    if (idleHours >= (Number(this.options.logicalDayIdleHours) || 8)) {
      this.#settleLogicalDay(now, false);
      time.logicalDayStart = iso(now);
    } else if (dayAgeHours >= maxDay) {
      // 一直不闲置也不能让一个逻辑日无限延长；到上限就强制切日，
      // 但只在消息边界切，不在对话中途把同一轮拆开。
      this.#settleLogicalDay(now, true);
      time.logicalDayStart = iso(now);
    }
    time.lastInteractionAt = iso(now);
    this.save();
  }

  #moodState(_person = null) {
    if (!this.state.mood || typeof this.state.mood !== 'object') {
      this.state.mood = { offset: 0, episode: null, lastAt: null };
    }
    return this.state.mood;
  }

  #effectiveMoodFor(person, now) {
    if (this.options.moodEnabled) {
      const state = this.#moodState(person);
      const offset = Number(state.offset) || 0;
      if (!offset) return 0;
      const episode = state.episode;
      const participant = Boolean(episode?.participants?.[person.id]);
      const factor = participant || !episode
        ? 1
        : Math.max(0, Math.min(1, Number(this.options.moodNonParticipantFactor) || 0.6));
      return Number((offset * factor).toFixed(3));
    }
    const raw = Number(this.state.moodEma ?? 0);
    if (!raw) return 0;
    const at = Date.parse(this.state.moodEmaAt ?? '');
    const hours = Number.isFinite(at) ? Math.max(0, (now - at) / 3_600_000) : 0;
    // Mood is the slow EMA of emotion history; it fades over days.
    return Number((raw * Math.exp(-hours / 72)).toFixed(3));
  }

  #emotionNetValue(now = Date.now(), person = null) {
    if (!this.options.emotionV2Enabled) return 0;
    const totals = this.#v2Totals(now, person);
    const total = totals.positive + totals.negative;
    return total > 0 ? Number((((totals.positive - totals.negative) / total) * 100).toFixed(1)) : 0;
  }

  #affectValue(person, now = Date.now()) {
    return Number((0.7 * this.#effectiveMoodFor(person, now) + 0.3 * this.#emotionNetValue(now, person)).toFixed(1));
  }

  #energyCap(person, now = Date.now()) {
    const affect = this.#affectValue(person, now);
    return Number((80 + 40 * ((affect + 100) / 200)).toFixed(1));
  }

  #energyRecoveryPerHour(person, now = Date.now()) {
    const affect = this.#affectValue(person, now);
    return Number((8 * (0.6 + 0.4 * ((affect + 100) / 200))).toFixed(2));
  }

  #energyCostFactor(person, now = Date.now()) {
    const affect = this.#affectValue(person, now);
    return 1.4 - 0.4 * ((affect + 100) / 200);
  }

  #moodProfile(person, now = Date.now()) {
    const mood = this.#effectiveMoodFor(person, now);
    if (mood >= 60) return { label: '极佳', multiplier: 1.2, zeroToNegative: false };
    if (mood >= 20) return { label: '不错', multiplier: 1.05, zeroToNegative: false };
    if (mood <= -60) return { label: '极差', multiplier: 0.8, zeroToNegative: true };
    if (mood <= -20) return { label: '低落', multiplier: 0.9, zeroToNegative: false };
    return { label: '平静', multiplier: 1, zeroToNegative: false };
  }

  #moodFixedFor(person) {
    const episode = this.#moodState(person).episode;
    if (!episode) return 0;
    const participants = Object.keys(episode.participants ?? {});
    if (!participants.includes(person.id) || participants.length === 0) return 0;
    const fixed = Number(episode.fixedTotal ?? 0) * Math.sign(Number(episode.fixedSign) || 1);
    return Number((fixed / participants.length).toFixed(2));
  }

  #energyState(person) {
    if (!this.state.energy || typeof this.state.energy !== 'object') {
      this.state.energy = { value: Number(person?.energy ?? 100), lastAt: person?.energyLastAt ?? null };
    }
    return this.state.energy;
  }

  #touchEnergy(person, now = Date.now(), persist = true) {
    const energy = this.#energyState(person);
    if (!Number.isFinite(Number(energy.value))) energy.value = this.#energyCap(person, now);
    const cap = this.#energyCap(person, now);
    const lastSpend = Date.parse(energy.lastAt ?? '');
    const lastInteraction = Date.parse(this.state.time?.lastInteractionAt ?? '');
    const anchors = [lastSpend, lastInteraction].filter(Number.isFinite);
    const anchor = anchors.length ? Math.min(...anchors) : null;
    if (anchor !== null) {
      const idleHours = Math.max(0, (now - anchor) / 3_600_000);
      const recover = Math.floor(idleHours * this.#energyRecoveryPerHour(person, now));
      energy.value = Math.min(cap, Number(energy.value) + recover);
    }
    // Bad mood/emotion lowers the ceiling immediately.
    energy.value = Math.min(cap, Number(energy.value));
    if (persist) energy.lastAt = iso(now);
    return Number(energy.value);
  }

  #energyCostForText(text) {
    const min = Math.max(0, Number(this.options.energyCostMin) || 1);
    const max = Math.max(min, Number(this.options.energyCostMax) || 5);
    const perPoint = Math.max(1, Number(this.options.energyCostCharsPerPoint) || 40);
    const length = String(text ?? '').trim().length;
    return Math.min(max, Math.max(min, 1 + Math.floor(length / perPoint)));
  }

  #mediaEnergyPercent(text, mediaTypes = []) {
    const types = (Array.isArray(mediaTypes) ? mediaTypes : []).map((type) => String(type).toLowerCase());
    let percent = 0;
    if (types.some((type) => type.includes('image') || type.includes('file'))) {
      percent += Number(this.options.energyImageExtraPercent) || 0.1;
    }
    if (types.some((type) => type.includes('video'))) {
      percent += Number(this.options.energyVideoExtraPercent) || 0.1;
    }
    if (/https?:\/\//iu.test(String(text ?? '')) || types.some((type) => type.includes('link'))) {
      percent += Number(this.options.energyLinkExtraPercent) || 0.05;
    }
    if (/\p{Extended_Pictographic}/u.test(String(text ?? ''))) {
      percent += Number(this.options.energyStickerExtraPercent) || 0.01;
    }
    return Math.min(0.1, percent);
  }

  #spendEnergy(person, cost = Number(this.options.energyCostPerMessage), now = Date.now()) {
    this.#touchEnergy(person, now);
    const energy = this.#energyState(person);
    const dynamic = Math.max(0, Number(cost) || 0) * this.#energyCostFactor(person, now);
    energy.value = Math.max(0, Number(energy.value ?? 100) - dynamic);
    energy.lastAt = iso(now);
    return energy.value;
  }

  #moodMultiplierFor(person, now) {
    return this.#moodProfile(person, now).multiplier;
  }

  #ensureMoodEpisode(now, person = null) {
    const state = this.#moodState(person);
    if (!state.episode) {
      state.episode = {
        id: `mood_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        startedAt: iso(now),
        peakAbs: 0,
        fixedTotal: 0,
        fixLevel: 0,
        fixedSign: 0,
        tags: [],
        triggerCount: 0,
        valence: 'neutral',
        participants: {},
      };
    }
    return state.episode;
  }

  #triggerMood(person, delta, tags = [], summary = '', now = Date.now()) {
    if (!this.options.moodEnabled) return;
    this.#settleMood(now, person);
    const state = this.#moodState(person);
    const current = Number(state.offset) || 0;
    const currentAbs = Math.min(Number(this.options.moodPeak) || 100, Math.abs(current));
    const signedStep = this.#moodStepFor(delta, tags, summary, currentAbs);
    if (signedStep === 0) return;
    const sign = Math.sign(signedStep);
    const peak = Number(this.options.moodPeak) || 100;
    const room = Math.max(0, peak - currentAbs);
    if (room <= 0 && Math.sign(current) === sign) return;
    const applied = Math.min(Math.abs(signedStep), room || Math.abs(signedStep));
    const next = Math.max(-peak, Math.min(peak, current + sign * applied));
    state.offset = Math.abs(next) < 0.0001 ? 0 : Number(next.toFixed(3));
    state.lastAt = iso(now);
    if (state.offset === 0) return;

    const episode = this.#ensureMoodEpisode(now, person);
    episode.participants = episode.participants ?? {};
    episode.participants[person.id] = true;
    episode.peakAbs = Math.max(Number(episode.peakAbs ?? 0), Math.abs(state.offset));
    episode.tags = [...new Set([...(episode.tags ?? []), ...(tags ?? []).map(String).filter(Boolean)])].slice(0, 6);
    episode.triggerCount = Number(episode.triggerCount ?? 0) + 1;
    episode.valence = state.offset > 0 ? 'positive' : 'negative';
    this.#fixMoodThresholds(episode, now, person);
    this.save();
  }

  #fixMoodThresholds(episode, now, person = null) {
    const state = this.#moodState(person);
    const thresholds = Array.isArray(this.options.moodThresholds)
      ? [...this.options.moodThresholds].map(Number).filter(Number.isFinite).sort((a, b) => a - b)
      : [30, 60, 100];
    const ratios = Array.isArray(this.options.moodFixRatios)
      ? this.options.moodFixRatios.map(Number)
      : [0.3, 0.4, 0.5];
    const sign = Math.sign(state.offset);
    if (sign === 0) return;
    const participants = Object.keys(episode.participants ?? {});
    if (participants.length === 0) return;
    let abs = Math.abs(state.offset);
    for (let index = 0; index < thresholds.length; index += 1) {
      const threshold = thresholds[index];
      if (abs + 0.05 < threshold) continue;
      if (Number(episode.fixLevel ?? 0) >= threshold) continue;
      const ratio = Math.max(0, Math.min(1, Number(ratios[index] ?? 0.5)));
      const targetFixed = threshold * ratio;
      const incremental = Math.max(0, targetFixed - Number(episode.fixedTotal ?? 0));
      episode.fixLevel = threshold;
      if (incremental <= 0) continue;
      const share = incremental / participants.length;
      let actualTotal = 0;
      for (const pid of participants) {
        const person = this.ensurePerson(pid);
        const before = person.total;
        this.#addAffinity(person, sign * share, 'event', now);
        const actual = Number((person.total - before).toFixed(2));
        actualTotal += Math.abs(actual);
        this.store.appendLog({
          log_id: `log_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          timestamp: iso(now),
          person_id: person.id,
          source_type: 'direct',
          memory_type: 'mood_fixation',
          event_summary: `情绪达到 ${threshold} 档（${participants.length} 人共同触发），固化 ${Math.abs(actual).toFixed(1)} 点好感`,
          delta: sign * share,
          effective_delta: actual,
          delta_reason: `mood-threshold-${threshold}`,
          judge_source: 'mood_engine',
          emotion_tags: episode.tags ?? [],
          mood_participants: participants,
          mood_offset_before: sign * (abs + actualTotal),
          mood_offset_after: sign * Math.max(0, abs - actualTotal),
          mood_threshold: threshold,
          total_affinity_before: before,
          total_affinity_after: person.total,
          session_id: null,
          message_seq: null,
        });
      }
      episode.fixedTotal = targetFixed;
      episode.fixedSign = sign;
      abs = Math.max(0, abs - actualTotal);
      state.offset = Number((sign * abs).toFixed(3));
    }
  }

  #settleMood(now = Date.now(), person = null) {
    if (!this.options.moodEnabled) return false;
    const state = this.#moodState(person);
    const mood = Number(state.offset) || 0;
    if (Math.abs(mood) < 0.0001) return false;
    const last = Date.parse(state.lastAt ?? '');
    if (!Number.isFinite(last) || now <= last) return false;
    let abs = Math.abs(mood);
    let hours = (now - last) / 3_600_000;
    const base = Number(this.options.moodDecayPerHour) || 0;
    if (base <= 0) {
      state.lastAt = iso(now);
      return false;
    }
    while (hours > 0 && abs > 0) {
      let multiplier;
      let boundary;
      let floor;
      if (abs > 60) {
        multiplier = Number(this.options.moodDecayHighMultiplier) || 0.5;
        boundary = abs - 60;
        floor = 60;
      } else if (abs > 30) {
        multiplier = Number(this.options.moodDecayMidMultiplier) || 1;
        boundary = abs - 30;
        floor = 30;
      } else {
        multiplier = Number(this.options.moodDecayLowMultiplier) || 2;
        boundary = abs;
        floor = 0;
      }
      const rate = base * multiplier;
      if (rate <= 0) break;
      const timeToBoundary = boundary / rate;
      if (hours >= timeToBoundary) {
        abs = floor;
        hours -= timeToBoundary;
        if (abs <= 0) break;
      } else {
        abs -= rate * hours;
        hours = 0;
      }
    }
    state.offset = Math.abs(abs) < 0.0001 ? 0 : Number((Math.sign(mood) * abs).toFixed(3));
    state.lastAt = iso(now);
    if (state.offset === 0) this.#closeMoodEpisode(now, person);
    this.save();
    return true;
  }

  #closeMoodEpisode(now, person = null) {
    const state = this.#moodState(person);
    const episode = state.episode;
    state.episode = null;
    if (!episode) return;
    const participants = Object.keys(episode.participants ?? {});
    const fixed = Number(episode.fixedTotal ?? 0) * Math.sign(Number(episode.fixedSign) || 1);
    const peak = Number(episode.peakAbs ?? 0);
    if (participants.length === 0) return;
    if (fixed === 0 && peak < (Number(this.options.moodMemoryMinPeak) || 5)) return;
    const sign = Math.sign(fixed) || (episode.valence === 'negative' ? -1 : 1);
    const share = fixed / participants.length;
    const summary = fixed !== 0
      ? `情绪事件：${sign > 0 ? '一段愉快' : '一段不愉快'}的情绪峰值 ${peak.toFixed(1)}，固化 ${Math.abs(fixed).toFixed(1)} 点好感（${participants.length} 人共同触发）`
      : `情绪事件：${sign > 0 ? '一段愉快' : '一段不愉快'}的情绪峰值 ${peak.toFixed(1)}，后来自己慢慢平复`;
    for (const pid of participants) {
      const person = this.ensurePerson(pid);
      const memory = {
        id: `mem_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        backgroundId: null,
        memoryType: fixed !== 0 ? 'mood_episode' : 'mood_background',
        personId: person.id,
        sourceType: 'direct',
        affinityDiscount: 1,
        emotionTags: episode.tags ?? [],
        fingerprint: fingerprintOf(`${person.id}:${episode.id}:${summary}`),
        continuousGroupId: null,
        summary,
        delta: share,
        effectiveDelta: share,
        deltaReason: 'mood-episode-close',
        judgeSource: 'mood_engine',
        isContinuous: false,
        saturationApplied: false,
        totalBefore: person.total,
        totalAfter: person.total,
        valence: sign > 0 ? 'positive' : 'negative',
        basePriority: fixed !== 0
          ? 2 + Math.abs(share) * 0.6 + peak * 0.02
          : 0.3 + peak * 0.01,
        initialImportance: fixed !== 0 ? 2 + Math.abs(share) * 0.6 + peak * 0.02 : 0.3 + peak * 0.01,
        tempImportance: 0,
        recallCount: 0,
        lastRecalledAt: null,
        peakAbsDelta: peak,
        createdAt: iso(now),
        updatedAt: iso(now),
        retrievedCount: 0,
        lastRetrievedAt: null,
        decayPolicy: fixed !== 0 ? 'normal' : 'mood_background',
        compressionSource: null,
        interactionCount: Number(episode.triggerCount ?? 0),
        timeSpanStart: episode.startedAt ?? null,
        timeSpanEnd: iso(now),
        compressedLogIds: [],
        repeatCount: 0,
        lastReinforcedAt: null,
        lastEffectiveDelta: share,
        affinityApplied: false,
        moodParticipants: participants,
      };
      this.state.memories.push(memory);
      this.store.appendLog({
        log_id: `log_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        timestamp: iso(now),
        person_id: person.id,
        source_type: 'direct',
        memory_id: memory.id,
        memory_type: memory.memoryType,
        event_summary: summary,
        delta: share,
        effective_delta: share,
        delta_reason: 'mood-episode-close',
        judge_source: 'mood_engine',
        emotion_tags: memory.emotionTags,
        mood_peak: peak,
        mood_fixed: share,
        mood_participants: participants,
        total_affinity_before: person.total,
        total_affinity_after: person.total,
        session_id: null,
        message_seq: null,
      });
    }
    if (this.state.memories.length > this.options.maxMemories) {
      this.state.memories.splice(0, this.state.memories.length - this.options.maxMemories);
    }
    this.save();
  }

  #emotionV2State() {
    if (!this.state.emotionV2 || typeof this.state.emotionV2 !== 'object') {
      this.state.emotionV2 = { particles: [], constituents: [], stacks: 0, startedAt: null, lastAt: null };
    }
    const state = this.state.emotionV2;
    if (!Array.isArray(state.particles)) state.particles = [];
    if (!Array.isArray(state.constituents)) state.constituents = [];
    return state;
  }

  #tempAffinityValue() {
    return Number(this.#emotionV2State().tempAffinity ?? 0);
  }

  #v2Decay(ageHours, magnitude = 0) {
    const half = Math.max(0.1, Number(this.options.emotionHalfLifeHours) || 2);
    const accel = Math.max(0, Number(this.options.emotionDecayAcceleration) || 0.15);
    // Staged rebound: high offsets cool slowly, low offsets fade fast.
    const speed = magnitude >= 60 ? 0.5 : magnitude >= 30 ? 1 : 2;
    return Math.exp(-(Math.LN2 / half) * ageHours * speed - accel * ageHours * ageHours);
  }

  #v2Totals(now, _person = null) {
    const state = this.#emotionV2State();
    let positive = 0;
    let negative = 0;
    for (const particle of state.particles) {
      const age = Math.max(0, (now - Number(particle.at ?? now)) / 3_600_000);
      const value = Number(particle.amount ?? 0) * this.#v2Decay(age);
      if (particle.valence === 'negative') negative += value;
      else positive += value;
    }
    return { positive, negative, total: positive + negative };
  }

  #v2Settle(now = Date.now()) {
    if (!this.options.emotionV2Enabled) return;
    const state = this.#emotionV2State();
    state.particles = state.particles
      .map((particle) => {
        const age = Math.max(0, (now - Number(particle.at ?? now)) / 3_600_000);
        return { ...particle, amount: Number(particle.amount ?? 0) * this.#v2Decay(age), at: now };
      })
      .filter((particle) => particle.amount > 0.01);
    const totals = this.#v2Totals(now);
    if (state.startedAt && totals.total < (Number(this.options.emotionFormThreshold) || 20)) {
      state.startedAt = null;
      state.constituents = [];
      state.stacks = 0;
    }
    if (state.startedAt) {
      const hours = Math.max(0, (now - Date.parse(state.startedAt)) / 3_600_000);
      state.stacks = Math.floor(hours / Math.max(0.1, Number(this.options.emotionAccelerationHours) || 3));
    }
    state.lastAt = iso(now);
    for (const person of Object.values(this.state.persons)) {
      const temp = Number(person.tempAffinity ?? 0);
      if (!temp) continue;
      const age = Math.max(0, (now - Date.parse(person.tempLastAt ?? iso(now))) / 3_600_000);
      const next = Number((temp * this.#v2Decay(age, Math.abs(temp))).toFixed(3));
      person.tempAffinity = next;
      person.tempLastAt = iso(now);
      if (Math.abs(next) < 0.01) this.#v2Close(person, now);
    }
    this.save();
  }

  #v2Trigger(person, delta, tags = [], summary = '', now = Date.now()) {
    if (!this.options.emotionV2Enabled) return;
    const hasExplicitTags = Array.isArray(tags) && tags.length > 0;
    // A neutral 0-event with no explicit emotion tag must not create emotion.
    if (Number(delta) === 0 && !hasExplicitTags) return;
    this.#v2Settle(now);
    const state = this.#emotionV2State();
    let sign = Number(delta) !== 0 ? Math.sign(Number(delta)) : this.#moodSignFrom(tags, summary);
    if (sign === 0) return;
    const base = Math.max(1, Math.abs(Number(delta) || 0));
    const currentAbs = Math.abs(Number(person.tempAffinity ?? 0));
    const diminished = base - (currentAbs >= 60 ? 2 : currentAbs >= 30 ? 1 : 0);
    const step = Math.max(1, diminished);
    const totals = this.#v2Totals(now);
    const total = totals.positive + totals.negative;
    const posShare = total > 0 ? totals.positive / total : 0.5;
    const negShare = total > 0 ? totals.negative / total : 0.5;
    const mixed = Math.min(posShare, negShare) >= (Number(this.options.mixedMinShare) || 0.4);
    const mixedFactor = mixed ? (sign > 0 ? negShare : posShare) : 1;
    const constituent = !state.startedAt || state.constituents.includes(person.id);
    const constantFactor = constituent ? 1 : Math.max(0, Math.min(1, Number(this.options.nonConstituentFactor) || 0.6));
    const stackFactor = Math.pow(1 - Math.max(0, Math.min(0.5, Number(this.options.emotionAccelerationStep) || 0.1)), state.stacks || 0);
    const amount = step * mixedFactor * constantFactor * stackFactor;
    person.tempAffinity = Number((Number(person.tempAffinity ?? 0) + sign * amount).toFixed(3));
    person.tempLastDelta = Number((sign * amount).toFixed(3));
    person.tempPeak = Math.max(Number(person.tempPeak ?? 0), Math.abs(person.tempAffinity));
    person.tempTags = [...new Set([...(person.tempTags ?? []), ...(tags ?? [])])].slice(0, 6);
    person.tempStartedAt = person.tempStartedAt ?? iso(now);
    person.tempLastAt = iso(now);
    person.tempSign = Math.sign(person.tempAffinity) || sign;
    state.particles.push({
      id: `ep_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      personId: person.id,
      valence: sign > 0 ? 'positive' : 'negative',
      amount: Number(amount.toFixed(3)),
      at: now,
      tags: (tags ?? []).slice(0, 6),
    });
    const after = this.#v2Totals(now);
    const afterTotal = after.positive + after.negative;
    const emotionalNet = afterTotal > 0 ? ((after.positive - after.negative) / afterTotal) * 100 : 0;
    if (!this.options.moodEnabled) {
      const previousMood = Number(this.state.moodEma ?? 0);
      this.state.moodEma = Number((previousMood * 0.9 + emotionalNet * 0.1).toFixed(2));
      this.state.moodEmaAt = iso(now);
    }
    if (!state.startedAt && after.total >= (Number(this.options.emotionFormThreshold) || 20)) {
      state.startedAt = iso(now);
      state.stacks = 0;
      const windowStart = now - (Number(this.options.emotionWindowHours) || 2) * 3_600_000;
      state.constituents = [...new Set(state.particles
        .filter((particle) => particle.at >= windowStart)
        .map((particle) => particle.personId))];
    }
    this.#v2Fix(person, now);
    this.save();
  }

  #v2Fix(person, now) {
    const thresholds = Array.isArray(this.options.tempThresholds)
      ? [...this.options.tempThresholds].map(Number).sort((a, b) => a - b)
      : [30, 60, 100];
    const ratios = Array.isArray(this.options.tempFixRatios) ? this.options.tempFixRatios : [0.3, 0.4, 0.5];
    const sign = Math.sign(Number(person.tempAffinity ?? 0));
    if (sign === 0) return;
    let abs = Math.abs(Number(person.tempAffinity ?? 0));
    for (let index = 0; index < thresholds.length; index += 1) {
      const threshold = thresholds[index];
      if (abs + 0.05 < threshold || Number(person.tempFixLevel ?? 0) >= threshold) continue;
      const target = threshold * (Number(ratios[index] ?? 0.5));
      const incremental = Math.max(0, target - Number(person.tempFixed ?? 0));
      person.tempFixLevel = threshold;
      if (incremental <= 0) continue;
      this.#addAffinity(person, sign * incremental, 'event', now);
      person.tempFixed = target;
      person.tempAffinity = Number((sign * Math.max(0, abs - incremental)).toFixed(3));
      abs = Math.abs(person.tempAffinity);
    }
  }

  #v2Close(person, now) {
    const fixed = Number(person.tempFixed ?? 0) * Math.sign(Number(person.tempSign) || 1);
    const peak = Number(person.tempPeak ?? 0);
    if (fixed !== 0 || peak >= 5) {
      const memory = {
        id: `mem_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        memoryType: fixed !== 0 ? 'temp_episode' : 'temp_background',
        personId: person.id,
        sourceType: 'direct',
        affinityDiscount: 1,
        emotionTags: person.tempTags ?? [],
        fingerprint: fingerprintOf(`${person.id}:temp:${now}`),
        summary: fixed !== 0
          ? `一段情绪结束：峰值 ${peak.toFixed(1)}，固化 ${Math.abs(fixed).toFixed(1)} 点好感`
          : `一段小情绪结束：峰值 ${peak.toFixed(1)}，慢慢平复`,
        delta: fixed,
        effectiveDelta: fixed,
        judgeSource: 'emotion_engine',
        basePriority: fixed !== 0 ? 2 + Math.abs(fixed) * 0.6 : 0.5,
        initialImportance: fixed !== 0 ? 2 + Math.abs(fixed) * 0.6 : 0.5,
        tempImportance: 0,
        recallCount: 0,
        lastRecalledAt: null,
        peakAbsDelta: peak,
        createdAt: iso(now),
        updatedAt: iso(now),
        retrievedCount: 0,
        decayPolicy: 'normal',
        interactionCount: 1,
        timeSpanStart: person.tempStartedAt,
        timeSpanEnd: iso(now),
        layers: buildMemoryLayers(`一段情绪结束：峰值 ${peak.toFixed(1)}`, '', person.tempTags ?? []),
      };
      this.state.memories.push(memory);
      if (this.state.memories.length > this.options.maxMemories) {
        this.state.memories.splice(0, this.state.memories.length - this.options.maxMemories);
      }
    }
    person.tempAffinity = 0;
    person.tempPeak = 0;
    person.tempFixed = 0;
    person.tempFixLevel = 0;
    person.tempSign = 0;
    person.tempTags = [];
    person.tempStartedAt = null;
    person.tempLastAt = iso(now);
  }

  #v2Status(person, now) {
    this.#v2Settle(now);
    const state = this.#emotionV2State();
    const totals = this.#v2Totals(now, person);
    const total = totals.positive + totals.negative;
    const posShare = total > 0 ? totals.positive / total : 0;
    const negShare = total > 0 ? totals.negative / total : 0;
    return {
      tempAffinity: Number(person.tempAffinity ?? 0),
      tempDelta: Number(person.tempLastDelta ?? 0),
      tempPeak: Number(person.tempPeak ?? 0),
      tempFixed: Number(person.tempFixed ?? 0) * Math.sign(Number(person.tempSign) || 1),
      tempTags: person.tempTags ?? [],
      emotionActive: Boolean(state.startedAt),
      emotionPositive: Number(totals.positive.toFixed(3)),
      emotionNegative: Number(totals.negative.toFixed(3)),
      emotionPositiveShare: Number((posShare * 100).toFixed(1)),
      emotionNegativeShare: Number((negShare * 100).toFixed(1)),
      emotionNet: Number(((posShare - negShare) * 100).toFixed(1)),
      emotionMixed: Math.min(posShare, negShare) >= (Number(this.options.mixedMinShare) || 0.4),
      emotionStacks: Number(state.stacks ?? 0),
      emotionConstituent: state.constituents.includes(person.id),
    };
  }

  #addAffinity(person, delta, part = 'event', now = Date.now()) {
    if (part === 'background') {
      person.affinityBackground = Number(person.affinityBackground ?? 0) + delta;
    } else {
      person.affinityEvent = Number(person.affinityEvent ?? person.total ?? 0) + delta;
    }
    return this.#recomputePerson(person, now);
  }

  #personPriority(person, now = Date.now()) {
    let sum = 0;
    for (const memory of this.state.memories) {
      if (memory.personId !== person.id) continue;
      if (memory.memoryStatus === 'draft' || memory.memoryStatus === 'migrated') continue;
      sum += this._effectivePriority(memory, person, now);
    }
    const { side, cap } = priorityTierOf(person.total, this.options);
    return { priority: Math.min(cap, Math.round(sum * 10) / 10), cap, side };
  }

  #matchLearnedZero(text) {
    const normalized = normalizeText(text);
    if (!normalized) return null;
    const profile = punctuationProfile(text);
    if (profile.stacked) return null;
    const tokens = tokenSet(text);
    const threshold = Number(this.options.learnedZeroThreshold) || 0.72;
    for (const pattern of this.state.learnedZero) {
      if ((pattern.punctuation ?? 'none') !== profile.category) continue;
      if (pattern.text === normalized) return pattern;
      const previous = new Set(pattern.tokens ?? []);
      const length = Number(pattern.length ?? pattern.text.length);
      if (Math.abs(length - normalized.length) > Math.max(8, normalized.length * 0.8)) continue;
      let intersection = 0;
      for (const token of tokens) if (previous.has(token)) intersection += 1;
      const union = tokens.size + previous.size - intersection;
      if (union > 0 && intersection / union >= threshold) return pattern;
    }
    return null;
  }

  #learnZero(text, now = Date.now()) {
    const normalized = normalizeText(text);
    if (!normalized) return null;
    const profile = punctuationProfile(text);
    if (profile.stacked) return null;
    const existing = this.state.learnedZero.find((pattern) => pattern.text === normalized
      && (pattern.punctuation ?? 'none') === profile.category);
    if (existing) {
      existing.count = Number(existing.count ?? 1) + 1;
      existing.lastAt = iso(now);
      this.save();
      return existing;
    }
    const pattern = {
      id: `lz_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      text: normalized,
      punctuation: profile.category,
      tokens: [...tokenSet(text)],
      length: normalized.length,
      count: 1,
      createdAt: iso(now),
      lastAt: iso(now),
    };
    this.state.learnedZero.push(pattern);
    const limit = Math.max(1, Number(this.options.maxLearnedZero) || 200);
    if (this.state.learnedZero.length > limit) {
      this.state.learnedZero.splice(0, this.state.learnedZero.length - limit);
    }
    this.save();
    return pattern;
  }

  #unlearnZero(text) {
    const normalized = normalizeText(text);
    const before = this.state.learnedZero.length;
    this.state.learnedZero = this.state.learnedZero.filter((pattern) => pattern.text !== normalized);
    if (this.state.learnedZero.length === before) return false;
    this.save();
    return true;
  }

  #takePendingText(sessionId) {
    const key = sessionId ?? 'session';
    const list = this.pending.get(key);
    if (list && list.length > 0) return list[list.length - 1].text;
    return this.reviews?.[this.reviews.length - 1]?.text ?? null;
  }

  /** Lazy person-level decay and the "heard" label cleanup. */
  #applyPersonDecay(person, now = Date.now()) {
    let changed = false;
    const last = Date.parse(person.lastDecayAt ?? person.updatedAt ?? iso(now));
    if (Number.isFinite(last) && now > last) {
      const days = (now - last) / 86_400_000;
      if (days < 1) return false;
      const eventRate = Math.max(0, Number(this.options.personDecayPerDay) || 0);
      const backgroundRate = eventRate * Math.max(1, Number(this.options.personBackgroundDecayMultiplier) || 2);
      person.affinityEvent = Number(person.affinityEvent ?? person.total ?? 0) * Math.exp(-eventRate * days);
      person.affinityBackground = Number(person.affinityBackground ?? 0) * Math.exp(-backgroundRate * days);
      this.#recomputePerson(person, now);
      person.lastDecayAt = iso(now);
      changed = true;
    }

    if (person.state !== 'archived' && person.hasDirect !== true) {
      const ttlDays = person.state === 'heard'
        ? Number(this.options.personHeardTTLDays) || 14
        : Number(this.options.personTTLDays) || 60;
      const lastEvent = Date.parse(person.lastEventAt ?? person.updatedAt ?? iso(now));
      const idleDays = Number.isFinite(lastEvent) ? (now - lastEvent) / 86_400_000 : 0;
      const { priority } = this.#personPriority(person, now);
      const affinityFloor = Number(this.options.personArchiveAffinity) || 0;
      const priorityFloor = Number(this.options.personArchivePriority) || 0;
      if (idleDays >= ttlDays && Math.abs(person.total) < affinityFloor && priority < priorityFloor) {
        person.state = 'archived';
        person.archivedAt = iso(now);
        person.updatedAt = iso(now);
        changed = true;
      }
    }

    const cyberEnabled = this.options.cyberDeathEnabled === true
      || Number(this.options.cyberDeathDays) > 0;
    if (cyberEnabled && person.state !== 'archived' && person.state !== 'deceased') {
      const lastEvent = person.lastEventAt ?? person.updatedAt;
      const death = cyberDeathState({
        lastActiveAt: lastEvent,
        now,
        baseHalfLifeDays: Number(this.options.cyberHalfLifeDays) || 75,
        eventCount: Number(person.eventCount) || 0,
        affinity: Number(person.total) || 0,
        fadingThreshold: Number(this.options.cyberFadingThreshold) || 0.35,
        memorialThreshold: Number(this.options.cyberMemorialThreshold) || 0.12,
        state: person.state,
      });
      if (death.changed) {
        person.state = death.state;
        person.cyberStateAt = iso(now);
        person.cyberIdleDays = Number(death.idleDays.toFixed(2));
        person.cyberVitality = Number((death.vitality ?? 0).toFixed(4));
        person.cyberHalfLifeDays = Number((death.halfLifeDays ?? 0).toFixed(2));
        person.updatedAt = iso(now);
        changed = true;
      }
    }
    return changed;
  }

  #markSeen(key) {
    if (!key) return false;
    if (this.state.seenMessages[key]) return true;
    this.state.seenMessages[key] = Date.now();
    this.state.seenOrder.push(key);
    while (this.state.seenOrder.length > this.options.maxSeenMessages) {
      const old = this.state.seenOrder.shift();
      if (old) delete this.state.seenMessages[old];
    }
    return false;
  }

  #rememberRecent(entry, now = Date.now()) {
    this.state.recent.push(entry);
    const cutoff = now - this.options.continuousWindowMinutes * 60_000;
    this.state.recent = this.state.recent
      .filter((item) => item.at >= cutoff)
      .slice(-this.options.maxRecent);
  }

  #saturationFor({ personId, fingerprint, groupId, delta, tags = [], now = Date.now() }) {
    const cutoff = now - this.options.continuousWindowMinutes * 60_000;
    const step = Math.max(0, Number(this.options.saturationStep) || 0);
    const floor = Math.max(0.1, Math.min(1, Number(this.options.saturationCap) || 0.5));
    const adaptStep = Math.max(0, Number(this.options.emotionAdaptationStep) || 0);
    const adaptFloor = Math.max(0.1, Math.min(1, Number(this.options.emotionAdaptationCap) || 0.7));
    const wantedTags = new Set((tags ?? []).map((tag) => String(tag ?? '').trim()).filter(Boolean));
    const currentValence = emotionValenceOf(tags);
    let count = 0;
    let emotionCount = 0;
    let adaptationCount = 0;
    const emotionTags = new Set();
    for (const item of this.state.recent) {
      if (item.at < cutoff) continue;
      if (item.personId !== personId) continue;
      if (Math.sign(item.delta) !== Math.sign(delta)) continue;
      const sameEvent = item.fingerprint === fingerprint || (groupId && item.groupId === groupId);
      if (sameEvent) {
        count += 1;
        continue;
      }
      const overlap = wantedTags.size > 0
        ? (item.tags ?? []).map(String).filter((tag) => wantedTags.has(tag))
        : [];
      if (overlap.length > 0) {
        emotionCount += 1;
        for (const tag of overlap) emotionTags.add(tag);
      }
      // Cross-type adaptation: different tags of the same emotional direction
      // still count toward a gentler family-level discount.
      if (currentValence === 'positive' || currentValence === 'negative') {
        const itemValence = item.valence ?? emotionValenceOf(item.tags ?? []);
        if (itemValence === currentValence) adaptationCount += 1;
      }
    }
    const factor = Math.max(floor, 1 - step * count);
    const emotionFactor = Math.max(floor, 1 - step * emotionCount);
    const adaptationFactor = Math.max(adaptFloor, 1 - adaptStep * adaptationCount);
    const emotionCombinedFactor = Math.min(emotionFactor, adaptationFactor);
    return {
      count,
      factor,
      emotionCount,
      emotionFactor,
      emotionTags: [...emotionTags],
      adaptationCount,
      adaptationFactor,
      adaptationValence: currentValence,
      emotionCombinedFactor,
    };
  }

  #addPending({ sessionId, messageId, personId, text, reason, context, now }) {
    const key = sessionId ?? 'session';
    const list = this.pending.get(key) ?? [];
    if (list.some((item) => item.messageId && item.messageId === messageId)) return;
    list.push({ messageId, personId, text, reason, context: String(context ?? '').slice(0, 240), at: now });
    if (list.length > 20) list.splice(0, list.length - 20);
    this.pending.set(key, list);
  }

  #localDateKey(now) {
    const date = new Date(now);
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
  }

  #clearPending(sessionId) {
    if (sessionId === undefined) this.pending.clear();
    else this.pending.delete(sessionId);
  }

  /**
   * Turn-end review: a message neither local rules nor the model classified is
   * NOT immediately written as zero. The model gets a reminder first; only
   * after `reviewAttempts` turns does it fall back to zero.
   */
  #appendConversation({ sessionId, role, text, now }) {
    const entry = {
      id: `msg_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      sessionId: sessionId ?? null,
      role,
      text: String(text ?? '').slice(0, 4000),
      at: now,
    };
    this.store.appendConversation?.(entry);
    this.conversationEntries = Array.isArray(this.conversationEntries) ? this.conversationEntries : [];
    this.conversationEntries.push(entry);
    return entry;
  }

  #rawFromLog(logStart, logEnd) {
    if (!logStart || !logEnd) return '';
    let entries = this.conversationEntries ?? [];
    const start = entries.findIndex((entry) => entry.id === logStart);
    const end = entries.findIndex((entry) => entry.id === logEnd);
    if (start < 0 || end < start) {
      // Cache may have been restored from a shorter window; reload the full
      // local archive before giving up on the range.
      this.conversationEntries = this.store.readConversation?.() ?? entries;
      entries = this.conversationEntries;
    }
    const start2 = entries.findIndex((entry) => entry.id === logStart);
    const end2 = entries.findIndex((entry) => entry.id === logEnd);
    if (start2 < 0 || end2 < start2) return '';
    return entries.slice(start2, end2 + 1)
      .map((entry) => `${entry.role === 'user' ? '用户' : '助手'}：${entry.text}`)
      .join('\n')
      .slice(0, 8000);
  }

  beginRawTurn({ sessionId, userText = '', messageId = null, now = Date.now() } = {}) {
    const userEntry = this.#appendConversation({ sessionId, role: 'user', text: userText, now });
    const turn = {
      id: `raw_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      sessionId: sessionId ?? null,
      messageId: messageId ?? null,
      userText: String(userText ?? '').trim().slice(0, 4000),
      assistantText: '',
      logStart: userEntry.id,
      logEnd: null,
      at: now,
    };
    this.state.rawTurns = Array.isArray(this.state.rawTurns) ? this.state.rawTurns : [];
    this.state.rawTurns.push(turn);
    if (this.state.rawTurns.length > 100) this.state.rawTurns.splice(0, this.state.rawTurns.length - 100);
    this.currentRawTurn = turn;
    this.save();
    return turn;
  }

  autoRecall({ personId, text = '', now = Date.now() } = {}) {
    const person = this.getPerson(personId);
    if (!person) return null;
    const current = String(text ?? '').trim();
    const recent = (this.conversationEntries ?? [])
      .filter((entry) => entry.role === 'user')
      .slice(-4)
      .map((entry) => entry.text);
    // A specific sentence is its own best query. Only fall back to recent
    // context when the current message is too short/pronoun-heavy to carry
    // a topic ("那这个呢", "后来呢", "你还记得吗").
    const vague = current.length <= 12
      || tokenSet(current).size < 3
      || /^(?:那|这个|那个|这件事|那件事|然后|后来|继续|还记得|你说|是哪个|呢|吗)/u.test(current);
    const query = (vague ? [...recent, current] : [current]).join(' ').trim();
    if (!query) return null;
    const threshold = Number(this.options.autoRecallThreshold) || 0.22;
    const relevanceFloor = Number(this.options.autoRecallRelevance) || 0.12;
    const clarity = this.#memoryClarity(person, now);
    const topK = Math.max(1, Number(this.options.autoRecallTopK) || 8);
    let result = null;
    try {
      result = this.recall({
        personId: person.id,
        query,
        topK,
        now,
        // 强制回忆：把内部那道相关性闸门一起放开，否则外面不卡、里面卡，
        // 到头来还是一条往事都进不来。
        minRelevanceOverride: this.options.forceAutoRecall === false ? null : 0,
      });
    } catch {
      result = null;
    }
    // Coverage is not "inject as little as possible". Long/specific recall
    // questions get the larger budget; short chat keeps the cheap budget.
    const deep = detectRecallIntent(current)
      || current.length >= 20
      || tokenSet(current).size >= 8;
    const maxLines = Math.max(1, Number(this.options.autoRecallMaxLines) || 8);
    const simpleLines = Math.max(1, Math.min(
      maxLines,
      Number(this.options.autoRecallSimpleLines) || 5,
    ));
    const baseLineLimit = deep ? maxLines : simpleLines;
    const lineLimit = Math.max(1, Math.round(baseLineLimit * (0.5 + 0.5 * clarity)));
    const charLimit = Math.max(100, Math.round((Number(this.options.autoRecallMaxChars) || 1200) * (0.55 + 0.45 * clarity)));
    const summaryLimit = Math.max(30, Number(this.options.autoRecallSummaryChars) || 180);
    const lines = [];
    let usedChars = 0;
    const seen = new Set();
    const push = (text) => {
      if (lines.length >= lineLimit) return false;
      const clean = String(text ?? '').replace(/\s+/gu, ' ').trim();
      if (!clean) return false;
      const fingerprint = fingerprintOf(clean);
      if (seen.has(fingerprint)) return false;
      const line = `${lines.length + 1}. ${clean}`;
      if (lines.length > 0 && usedChars + line.length + 1 > charLimit) return false;
      seen.add(fingerprint);
      lines.push(line);
      usedChars += line.length + 1;
      return true;
    };
    const shorten = (text) => {
      const clean = String(text ?? '').replace(/\s+/gu, ' ').trim();
      return clean.length > summaryLimit ? `${clean.slice(0, summaryLimit)}…` : clean;
    };
    const knowledgeFloor = Math.max(0.05, relevanceFloor * 0.6);
    // 强制自动回忆：默认不再按相关性和分数门槛筛，每轮都把这批记忆压进上下文。
    const forceRecall = this.options.forceAutoRecall !== false;
    for (const memory of result?.memories ?? []) {
      if (!forceRecall && Number(memory.score ?? 0) < threshold) continue;
      // Priority must not let a high-ranked but irrelevant memory through.
      // Short queries can have low cosine but high query coverage; keep those.
      const coverage = queryCoverageOf(current, memory.summary);
      if (!forceRecall && Number(memory.relevance ?? 0) < relevanceFloor && coverage < 0.14) continue;
      const when = String(memory.created_at ?? '').slice(0, 10);
      // 相关性一起列出来，方便回头判断这条该不该进来。
      const relevance = Number(memory.relevance ?? 0).toFixed(2);
      const summary = shorten(memory.summary);
      if (!push(`[${when}·相关${relevance}] ${summary}`)) {
        if (lines.length >= lineLimit) break;
      }
    }
    // Knowledge is applied only when the same query makes it relevant; it
    // never replaces concrete memories.
    for (const item of (result?.knowledge ?? []).slice(0, 3)) {
      if (Number(item.score ?? 0) < threshold) continue;
      if (Number(item.relevance ?? 0) < knowledgeFloor
        && queryCoverageOf(current, item.text) < 0.14) continue;
      const topic = item.topic && item.topic !== '未分类' ? `，${item.topic}` : '';
      const text = item.text.length > summaryLimit
        ? `${item.text.slice(0, summaryLimit)}…`
        : item.text;
      if (!push(`[知识·相关${Number(item.relevance ?? 0).toFixed(2)}] ${text}（${item.project ?? item.scope}${topic}）`)) {
        if (lines.length >= lineLimit) break;
      }
    }
    // Cognition is an interpretation, not evidence. It comes after direct
    // memories and knowledge, and must stay visibly marked as a hypothesis.
    const cognitionFloor = Math.max(0.08, relevanceFloor * 0.8);
    for (const item of (result?.cognition ?? []).slice(0, 2)) {
      if (Number(item.relevance ?? 0) < cognitionFloor) continue;
      const affinity = Number(item.affinity_at_synthesis ?? 0).toFixed(1);
      if (!push(`[我的理解] ${shorten(item.text)}（生成于好感 ${affinity}；可能受当时好感影响，不是事实）`)) break;
    }
    // Testimony is hearsay, not evidence. It is deliberately inserted before
    // another instance's memories so it can never masquerade as an observation.
    const testimonyFloor = Math.max(0.08, relevanceFloor * 0.8);
    for (const item of (result?.testimonies ?? []).slice(0, 2)) {
      if (Number(item.relevance ?? 0) < testimonyFloor) continue;
      const mark = item.status === 'corroborated'
        ? '已印证'
        : item.status === 'mixed'
          ? '有矛盾'
          : item.status === 'contradicted'
            ? '已被反驳'
            : '未验证';
      if (!push(`[听说·${mark}] ${shorten(item.display)}`)) break;
    }
    // Side memories come after local memories and knowledge: they are another
    // instance's recollections, never the primary evidence. Keep the label
    // visible so the model cannot silently present them as its own observation.
    const sideFloor = Math.max(0.1, relevanceFloor);
    for (const item of (result?.sideMemories ?? []).slice(0, 2)) {
      if (Number(item.relevance ?? 0) < sideFloor) continue;
      const origin = this.getPerson(item.origin_person_id);
      const originName = origin?.displayName || '同伴';
      if (!push(`[侧面·${originName}] ${shorten(item.summary)}`)) break;
    }
    const tokens = tokenSet(query);
    const recentEvents = (this.state.streaks?.[person.id]?.events ?? []).slice(-12).reverse();
    for (const event of recentEvents) {
      const eventTokens = tokenSet(`${event.summary ?? ''} ${(event.eventTags ?? []).join(' ')}`);
      let overlap = 0;
      for (const token of tokens) if (eventTokens.has(token)) overlap += 1;
      if (overlap < 2) continue;
      if (!push(`[0事件] ${shorten(event.summary)}`)) {
        if (lines.length >= lineLimit || usedChars >= charLimit) break;
      }
    }
    this.pendingRecall = lines.length > 0
      ? `【自动回忆】只可基于以下检索结果回答；没有提到的内容就说“不记得”，不要编造。\n${lines.join('\n')}`
      : '【自动回忆】没有找到相关记忆。不要编造，直接说“不记得”。';
    return this.pendingRecall;
  }

  attachAssistantReply({ sessionId, userText = '', assistantText = '', now = Date.now() } = {}) {
    const reply = String(assistantText ?? '').trim();
    if (!reply) return 0;
    this.state.rawTurns = Array.isArray(this.state.rawTurns) ? this.state.rawTurns : [];
    const turn = [...this.state.rawTurns]
      .reverse()
      .find((item) => item.sessionId === sessionId
        && !item.assistantText
        && Number(item.at) > Number(this.state.lastAssistantAt ?? 0));
    let raw = '';
    if (turn) {
      const assistantEntry = this.#appendConversation({ sessionId, role: 'assistant', text: reply, now });
      turn.assistantText = reply.slice(0, 4000);
      turn.logEnd = assistantEntry.id;
      turn.raw = this.#rawFromLog(turn.logStart, turn.logEnd);
      raw = turn.raw;
      this.currentRawTurn = null;
      this.state.lastAssistantAt = now;
    }
    const user = String(turn?.userText || userText || '').trim();
    const turnId = turn?.id ?? null;
    const cutoff = now - 5 * 60_000;
    const turnWindowStart = turn ? Number(turn.at) - 5 * 60_000 : cutoff;
    const inTurnWindow = (value) => {
      const time = Date.parse(value ?? '');
      return Number.isFinite(time) && time >= turnWindowStart && time <= now + 60_000;
    };
    let updated = 0;
    for (const memory of this.state.memories) {
      const matches = turnId
        ? (memory.rawTurnId === turnId || (!memory.rawTurnId && inTurnWindow(memory.createdAt)))
        : inTurnWindow(memory.createdAt);
      if (!matches) continue;
      if (memory.rawAssistant) continue;
      memory.rawTurnId = turnId;
      memory.logStart = turn?.logStart ?? memory.logStart ?? null;
      memory.logEnd = turn?.logEnd ?? memory.logEnd ?? null;
      memory.rawUser = String(user || memory.rawUser || '').slice(0, 4000);
      memory.rawAssistant = reply.slice(0, 4000);
      memory.raw = raw || `用户：${memory.rawUser}\n助手：${memory.rawAssistant}`.slice(0, 8000);
      memory.memoryStatus = 'complete';
      memory.completedAt = iso(now);
      memory.layers = buildMemoryLayers(memory.summary, memory.raw, memory.emotionTags ?? [], memory.raw);
      memory.updatedAt = iso(now);
      updated += 1;
    }
    for (const streak of Object.values(this.state.streaks ?? {})) {
      for (const event of streak.events ?? []) {
        if (event.rawAssistant) continue;
        const matches = turnId
          ? (event.rawTurnId === turnId || (!event.rawTurnId && inTurnWindow(event.at)))
          : inTurnWindow(event.at);
        if (!matches) continue;
        event.rawTurnId = turnId;
        event.logStart = turn?.logStart ?? event.logStart ?? null;
        event.logEnd = turn?.logEnd ?? event.logEnd ?? null;
        event.rawUser = String(user || event.raw || event.summary || '').slice(0, 4000);
        event.rawAssistant = reply.slice(0, 4000);
        event.raw = raw || `用户：${event.rawUser}\n助手：${event.rawAssistant}`.slice(0, 8000);
        updated += 1;
      }
    }
    if (updated > 0) this.save();
    this.pendingRecall = null;
    return updated;
  }

  #enqueueReview({ text, context, personId, sessionId = null, now }) {
    if (!Array.isArray(this.reviews)) this.reviews = [];
    const max = Math.max(100, Number(this.options.reviewQueueMax) || 10);
    if (this.reviews.length >= max) {
      // The oldest pending item is auto-judged as a zero event so the queue
      // never silently drops history when it overflows.
      const oldest = this.reviews.shift();
      if (oldest) {
        const person = this.ensurePerson(oldest.personId ?? this.options.defaultPerson);
        const summary = `（队列溢出自动判断）${oldest.text}`;
        this.#recordZero({
          person,
          summary,
          judgeSource: 'fallback_zero',
          reason: 'review-queue-overflow-auto',
          now,
          fingerprint: fingerprintOf(`${person.id}:${summary}`),
        });
      }
    }
    this.reviews.push({
      text: String(text ?? '').trim().slice(0, 120),
      context: String(context ?? '').slice(0, 240),
      personId: personId ?? this.options.defaultPerson,
      sessionId: sessionId ? String(sessionId) : null,
      at: now,
      attempts: 0,
    });
    this.#persistReviews();
    return true;
  }

  #logReviewOverflow(item, now) {
    const person = this.ensurePerson(item.personId);
    const text = String(item.text ?? '').trim().slice(0, 60);
    const summary = `（兜底判零：待判断队列溢出）${text}`;
    this.store.appendLog({
      log_id: `log_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: iso(now),
      person_id: person.id,
      source_type: 'direct',
      memory_type: 'zero_event',
      event_fingerprint: fingerprintOf(`${person.id}:${summary}`),
      event_summary: summary,
      delta: 0,
      effective_delta: 0,
      delta_reason: 'review-queue-overflow',
      judge_source: 'fallback_zero',
      is_continuous: false,
      saturation_applied: false,
      total_affinity_before: person.total,
      total_affinity_after: person.total,
      valence: 'neutral',
      session_id: null,
      message_seq: null,
      message_id: item.messageId ?? null,
    });
  }

  #persistReviews() {
    this.state.reviewQueue = Array.isArray(this.reviews) ? this.reviews : [];
    this.save();
  }

  promotePending({ sessionId, now = Date.now() } = {}) {
    let promoted = 0;
    const keys = sessionId === undefined ? [...this.pending.keys()] : [sessionId];
    for (const key of keys) {
      const list = this.pending.get(key) ?? [];
      this.pending.delete(key);
      for (const item of list) {
        const rawText = String(item.text ?? '').trim();
        if (rawText.length === 0) continue;
        this.#enqueueReview({
          text: rawText,
          context: item.context,
          personId: item.personId,
          sessionId: sessionId ?? item.sessionId,
          now,
        });
        promoted += 1;
      }
    }
    this.#persistReviews();
    return promoted;
  }

  flushPending({ sessionId, now = Date.now() } = {}) {
    let flushed = 0;
    const attemptsLimit = Math.max(1, Number(this.options.reviewAttempts) || 2);
    const remainingReviews = [];
    for (const review of this.reviews ?? []) {
      if (sessionId && review.sessionId && review.sessionId !== String(sessionId)) {
        remainingReviews.push(review);
        continue;
      }
      review.attempts = Number(review.attempts ?? 0) + 1;
      if (review.attempts >= attemptsLimit) {
        const person = this.ensurePerson(this.options.defaultPerson);
        const day = this.#localDateKey(now);
        const record = this.state.daily[person.id];
        const counts = record?.date === day && record.counts
          ? record.counts
          : { greeting: 0, zero: 0, fallback: 0 };
        const used = Number(counts.fallback ?? 0);
        const quota = Number(this.options.fallbackDailyQuota);
        if (!(Number.isFinite(quota) && quota >= 0 && used >= quota)) {
          this.state.daily[person.id] = {
            date: day,
            counts: { ...counts, fallback: used + 1 },
          };
          const reviewText = String(review.text ?? '').slice(0, 60);
          const summary = `（兜底判零：模型未判断）${reviewText}`;
          this.#recordZero({
            person,
            summary,
            judgeSource: 'fallback_zero',
            reason: 'review-timeout',
            now,
            fingerprint: fingerprintOf(`${person.id}:${summary}`),
          });
          flushed += 1;
        }
      } else {
        remainingReviews.push(review);
      }
    }
    this.reviews = remainingReviews;

    const keys = sessionId === undefined ? [...this.pending.keys()] : [sessionId];
    for (const key of keys) {
      const list = this.pending.get(key) ?? [];
      this.pending.delete(key);
      for (const item of list) {
        const rawText = String(item.text ?? '').trim();
        if (rawText.length === 0) continue;
        this.#enqueueReview({
          text: rawText,
          context: item.context,
          personId: item.personId,
          sessionId: sessionId ?? item.sessionId,
          now,
        });
      }
    }
    this.#persistReviews();
    return flushed;
  }

  #greetingCycle(personId, now) {
    let cycle = this.state.greetings[personId];
    if (!cycle || typeof cycle !== 'object') {
      cycle = { count: 0, startedAt: null, blockedUntil: null };
    }
    if (cycle.blockedUntil && now >= Date.parse(cycle.blockedUntil)) {
      cycle = { count: 0, startedAt: null, blockedUntil: null };
    }
    return cycle;
  }

  /**
   * Greetings inside the quota are recorded as local zero events; greetings
   * beyond it are skipped entirely. Consecutive greetings fold into one, and
   * the Nth greeting starts a rolling 24-hour block.
   */
  #noteGreeting(person, text, sessionId, messageId, now) {
    let cycle = this.#greetingCycle(person.id, now);
    if (cycle.blockedUntil) {
      return {
        skipped: 'greeting-quota',
        greetingCount: cycle.count,
        resetAt: cycle.blockedUntil,
      };
    }
    const quota = Number(this.options.dailyGreetingQuota);
    if (Number.isFinite(quota) && quota >= 0 && cycle.count >= quota) {
      cycle.blockedUntil = iso(now + Math.max(0, Number(this.options.greetingBlockHours) || 8) * 3_600_000);
      this.state.greetings[person.id] = cycle;
      this.save();
      return { skipped: 'greeting-quota', greetingCount: cycle.count, resetAt: cycle.blockedUntil };
    }

    const cooldownMinutes = Math.max(0, Number(this.options.greetingCooldownHours) || 0) * 60;
    const cooldownMs = cooldownMinutes * 60_000;
    if (cooldownMs > 0) {
      this.recentZeros = (this.recentZeros ?? []).filter((item) => now - item.at < cooldownMs);
      const duplicate = this.recentZeros.find((item) => item.personId === person.id && item.category === 'greeting');
      if (duplicate) return { skipped: 'cooldown', greetingCount: cycle.count };
      this.recentZeros.push({
        personId: person.id,
        category: 'greeting',
        textKey: fingerprintOf(String(text ?? '').trim()),
        at: now,
      });
    }

    cycle.count = Number(cycle.count ?? 0) + 1;
    cycle.startedAt = cycle.startedAt ?? iso(now);
    if (Number.isFinite(quota) && quota >= 0 && cycle.count >= quota) {
      cycle.blockedUntil = iso(now + Math.max(0, Number(this.options.greetingBlockHours) || 8) * 3_600_000);
    }
    this.state.greetings[person.id] = cycle;
    const bonus = Number(this.options.greetingBonus);
    if (Number.isFinite(bonus) && bonus > 0) {
      return this.#recordGreetingEvent(person, text, sessionId, messageId, now, cycle, bonus);
    }
    const summary = `（本地判零：greeting）${String(text ?? '').trim().slice(0, 60)}`;
    const result = this.#recordZero({
      person,
      summary,
      judgeSource: 'local_rule',
      reason: 'greeting',
      raw: text,
      sessionId,
      messageId,
      now,
      fingerprint: fingerprintOf(`${person.id}:${summary}`),
    });
    return {
      zero: true,
      reason: 'greeting',
      greetingCount: cycle.count,
      resetAt: cycle.blockedUntil,
      ...result,
    };
  }

  /** One accepted greeting: a low-priority +1 familiarity memory, not a zero event. */
  #recordGreetingEvent(person, text, sessionId, messageId, now, cycle, bonus) {
    const totalBefore = person.total;
    this.#addAffinity(person, bonus, 'event', now);
    const totalAfter = person.total;
    person.lastEventAt = iso(now);
    person.eventCount += 1;
    person.judgeCounts = person.judgeCounts ?? { local: 0, fallback: 0, model: 0 };
    person.judgeCounts.local += 1;
    delete this.state.streaks[person.id];

    const summary = `寒暄：${String(text ?? '').trim().slice(0, 60)}`;
    const memory = {
      id: `mem_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      backgroundId: null,
      memoryType: 'greeting',
      personId: person.id,
      sourceType: 'direct',
      affinityDiscount: 1,
      emotionTags: ['寒暄'],
      fingerprint: fingerprintOf(`${person.id}:${summary}`),
      continuousGroupId: null,
      summary,
      delta: bonus,
      effectiveDelta: bonus,
      deltaReason: '寒暄额度内',
      judgeSource: 'local_rule',
      isContinuous: false,
      saturationApplied: false,
      totalBefore,
      totalAfter,
      valence: 'positive',
      basePriority: 0.5,
      peakAbsDelta: bonus,
      createdAt: iso(now),
      updatedAt: iso(now),
      retrievedCount: 0,
      lastRetrievedAt: null,
      decayPolicy: 'greeting',
      compressionSource: null,
      interactionCount: null,
      timeSpanStart: null,
      timeSpanEnd: null,
      compressedLogIds: [],
      repeatCount: 0,
      lastReinforcedAt: null,
      lastEffectiveDelta: bonus,
    };
    this.state.memories.push(memory);
    if (this.state.memories.length > this.options.maxMemories) {
      this.state.memories.splice(0, this.state.memories.length - this.options.maxMemories);
    }
    this.store.appendLog({
      log_id: `log_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: iso(now),
      person_id: person.id,
      source_type: 'direct',
      memory_id: memory.id,
      memory_type: 'greeting',
      event_fingerprint: memory.fingerprint,
      event_summary: summary,
      delta: bonus,
      effective_delta: bonus,
      affinity_discount: 1,
      delta_reason: '寒暄额度内',
      judge_source: 'local_rule',
      is_continuous: false,
      saturation_applied: false,
      total_affinity_before: totalBefore,
      total_affinity_after: totalAfter,
      valence: 'positive',
      memory_priority: Number(memory.basePriority.toFixed(3)),
      session_id: sessionId ?? null,
      message_seq: null,
      message_id: messageId ?? null,
    });
    this.#triggerMood(person, bonus, ['寒暄'], summary, now);
    this.#v2Trigger(person, bonus, ['寒暄'], summary, now);
    this.save();
    return {
      zero: false,
      delta: bonus,
      effectiveDelta: bonus,
      totalAffinity: totalAfter,
      tier: attitudeOf(totalAfter, this.options.affinityMax),
      memoryId: memory.id,
      greetingCount: cycle.count,
      resetAt: cycle.blockedUntil,
    };
  }

  /**
   * Record a locally-classified zero-delta message. This path never calls a
   * model: it writes a light log line and, after N consecutive zeros, folds
   * them into one low-weight background memory.
   */
  #contactTimeOf(person) {
    const raw = person?.lastContactAt ?? person?.lastEventAt ?? person?.updatedAt ?? person?.createdAt;
    const at = Date.parse(raw ?? '');
    return Number.isFinite(at) ? at : null;
  }

  #markContact(person, now) {
    if (!person) return;
    const previous = Date.parse(person.lastContactAt ?? '');
    if (!Number.isFinite(previous) || previous < now) person.lastContactAt = iso(now);
  }

  /**
   * Idle blur: time quietly reduces clarity. It never deletes a memory and
   * never lowers affinity; it only limits how much detail is shown.
   */
  #refreshMemoryClarity(person, now = Date.now()) {
    if (!person) return 1;
    const current = clamp(Number(person.memoryClarity ?? 1), 0.1, 1);
    if (this.options.idleBlurEnabled === false) {
      person.memoryClarity = current;
      return current;
    }
    const last = this.#contactTimeOf(person);
    if (!last) {
      person.memoryClarity = current;
      return current;
    }
    const idleDays = Math.max(0, (now - last) / 86_400_000);
    const start = Math.max(0, Number(this.options.idleBlurStartDays) || 14);
    const deep = Math.max(start + 1, Number(this.options.idleBlurDeepDays) || 90);
    if (idleDays <= start) {
      person.memoryClarity = current;
      return current;
    }
    const ratio = Math.min(1, (idleDays - start) / (deep - start));
    const floor = clamp(Number(this.options.idleBlurMinClarity) || 0.3, 0.1, 1);
    const target = Math.max(floor, 1 - ratio * 0.7);
    const next = Math.min(current, target);
    if (next !== current) {
      person.memoryClarity = next;
      person.clarityUpdatedAt = iso(now);
      this.save();
    }
    return next;
  }

  #recoverMemoryClarity(person, now = Date.now()) {
    if (!person) return 1;
    if (this.options.idleBlurEnabled === false) {
      person.memoryClarity = 1;
      this.#markContact(person, now);
      return 1;
    }
    const current = clamp(Number(person.memoryClarity ?? 1), 0.1, 1);
    const step = Math.max(0, Number(this.options.idleBlurRecoveryStep) || 0.12);
    const next = current < 1 ? Math.min(1, current + step) : 1;
    person.memoryClarity = next;
    this.#markContact(person, now);
    return next;
  }

  #memoryClarity(person, now = Date.now()) {
    if (!person) return 1;
    return this.#refreshMemoryClarity(person, now);
  }

  #blurShiftFor(clarity) {
    return clarity >= 0.85 ? 0 : clarity >= 0.55 ? 1 : 2;
  }

  #blurLayer(layer, clarity) {
    const order = ['L0', 'L1', 'L2', 'L3'];
    const index = order.indexOf(String(layer ?? 'L2'));
    if (index < 0) return layer;
    return order[Math.min(order.length - 1, index + this.#blurShiftFor(clarity))];
  }

  noteUserMessage({ personId, text, sessionId, seq, messageId, context, mediaTypes = [], now = Date.now() } = {}) {
    this.#touchTime(now);
    const person = this.ensurePerson(personId);
    this.#markCalendarDayActive(person.id, now);
    const key = `${sessionId ?? 'session'}:${messageId ?? seq ?? Date.now()}`;
    if (this.#markSeen(key)) return { skipped: 'seen' };
    this.#refreshMemoryClarity(person, now);
    this.#recoverMemoryClarity(person, now);
    this.#noteCatchphrase(person.id, text, now);
    this.pendingRecall = null;
    try {
      const firstWide = this.#memoWideDone !== true;
      this.pendingMemos = this.memoRecall({ personId: person.id, now, wide: firstWide });
      if (firstWide && this.pendingMemos.length > 0) this.#memoWideDone = true;
      this.#logMemoReminders(this.pendingMemos, person.id, now);
    } catch (error) {
      this.pendingMemos = [];
      this.logger?.warn?.(`affinity-memory: memo recall failed: ${error?.message ?? error}`);
    }
    this.beginRawTurn({ sessionId, userText: text, messageId, now });
    if (detectRecallIntent(text)) {
      try {
        this.autoRecall({ personId: person.id, text, now });
      } catch {
        this.pendingRecall = '【自动回忆】检索失败。不要编造，直接说“不记得”。';
      }
    }
    const messageEnergyCost = this.#energyCostForText(text);
    this.#spendEnergy(person, messageEnergyCost, now);
    const mediaExtra = messageEnergyCost * this.#mediaEnergyPercent(text, mediaTypes);
    if (mediaExtra > 0) this.#spendEnergy(person, mediaExtra, now);
    const totalEnergyCost = messageEnergyCost + mediaExtra;

    // Very explicit praise/insult does not need a model round-trip. This is a
    // narrow, high-confidence fast path; ambiguous text still goes to review.
    const immediatePositive = IMMEDIATE_POSITIVE_RE.test(text) && !IMMEDIATE_NEGATIVE_RE.test(text);
    const immediateNegative = IMMEDIATE_NEGATIVE_RE.test(text) && !IMMEDIATE_POSITIVE_RE.test(text);
    if (immediatePositive || immediateNegative) {
      const delta = immediatePositive ? 1 : -1;
      const result = this.observe({
        personId: person.id,
        summary: `（即时情绪${delta > 0 ? '正面' : '负面'}）${String(text).trim().slice(0, 60)}`,
        delta,
        reason: immediatePositive ? 'explicit-praise' : 'explicit-insult',
        judgeSource: 'local_sentiment',
        consumeReview: false,
        now,
      });
      return { ...result, immediate: true, delta };
    }

    const punctuation = punctuationProfile(text);
    let verdict;
    if (punctuation.stacked) {
      verdict = { zero: false, reason: 'punctuation-review' };
    } else if (punctuation.single) {
      const learned = this.#matchLearnedZero(text);
      verdict = learned
        ? { zero: true, reason: 'learned-zero', patternId: learned.id }
        : { zero: false, reason: 'punctuation-review' };
    } else {
      verdict = isLocalZero(text, this.options);
      if (!verdict.zero) {
        const learned = this.#matchLearnedZero(text);
        if (learned) verdict = { zero: true, reason: 'learned-zero', patternId: learned.id };
      }
    }
    if (verdict.zero && verdict.reason === 'greeting') {
      return this.#noteGreeting(person, text, sessionId, messageId, now);
    }
    if (!verdict.zero) {
      this.#enqueueReview({ text, context, personId: person.id, sessionId, now });
      const judgeExtra = totalEnergyCost * Math.max(0, Number(this.options.energyJudgeExtraPercent) || 0.1);
      if (judgeExtra > 0) this.#spendEnergy(person, judgeExtra, now);
      return { skipped: 'candidate', pending: true, reason: verdict.reason, energyCost: totalEnergyCost + judgeExtra };
    }

    const category = categoryOfZero(verdict.reason);
    const day = this.#localDateKey(now);
    const record = this.state.daily[person.id];
    const counts = record?.date === day && record.counts
      ? record.counts
      : { greeting: 0, zero: 0 };
    const isGreeting = category === 'greeting';
    const quota = Number(isGreeting ? this.options.dailyGreetingQuota : this.options.dailyZeroQuota);
    const used = isGreeting ? (counts.greeting ?? 0) : (counts.zero ?? 0);
    if (Number.isFinite(quota) && quota >= 0 && used >= quota) {
      // Beyond today's quota this zero does not count toward the streak or
      // background memory, and it is not written as an individual log line
      // (logs are not recalled memories, but they still take disk space).
      // Keep only one aggregate counter for the day.
      this.state.daily[person.id] = {
        date: day,
        counts: {
          greeting: Number(counts.greeting ?? 0),
          zero: Number(counts.zero ?? 0),
          fallback: Number(counts.fallback ?? 0),
          skipped: Number(counts.skipped ?? 0) + 1,
        },
      };
      // Keep a lightweight audit line for every zero event, even beyond the
      // daily quota. This is not a recalled memory and never enters the
      // memory store or the zero streak.
      const summary = `（本地判零：${verdict.reason}，超出每日配额）${String(text ?? '').trim().slice(0, 60)}`;
      this.store.appendLog({
        log_id: `log_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        timestamp: iso(now),
        person_id: person.id,
        source_type: 'direct',
        memory_type: 'zero_event',
        event_fingerprint: fingerprintOf(`${person.id}:${summary}`),
        event_summary: summary,
        delta: 0,
        effective_delta: 0,
        delta_reason: 'daily-quota-skip',
        judge_source: 'local_rule',
        is_continuous: false,
        saturation_applied: false,
        total_affinity_before: person.total,
        total_affinity_after: person.total,
        valence: 'neutral',
        session_id: sessionId ?? null,
        message_seq: seq ?? null,
        message_id: messageId ?? null,
      });
      return { skipped: 'daily-quota', zero: true, reason: verdict.reason, category, quota };
    }

    const textKey = fingerprintOf(String(text ?? '').trim());
    if (COOLDOWN_CATEGORIES.has(category)) {
      const cooldownMinutes = category === 'greeting'
        ? Math.max(0, Number(this.options.greetingCooldownHours) || 0) * 60
        : Math.max(0, Number(this.options.zeroCooldownMinutes) || 0);
      const cooldownMs = cooldownMinutes * 60_000;
      if (cooldownMs > 0) {
        this.recentZeros = (this.recentZeros ?? []).filter((item) => now - item.at < cooldownMs);
        const duplicate = this.recentZeros.find((item) => item.personId === person.id
          && (item.category === category || item.textKey === textKey));
        if (duplicate) {
          return {
            skipped: 'cooldown',
            zero: true,
            reason: verdict.reason,
            category,
            cooldownMinutes,
          };
        }
        this.recentZeros.push({ personId: person.id, category, textKey, at: now });
        if (this.recentZeros.length > 100) this.recentZeros.splice(0, this.recentZeros.length - 100);
      }
    }

    this.state.daily[person.id] = {
      date: day,
      counts: {
        greeting: (counts.greeting ?? 0) + (isGreeting ? 1 : 0),
        zero: (counts.zero ?? 0) + (isGreeting ? 0 : 1),
        fallback: Number(counts.fallback ?? 0),
      },
    };

    const summary = `（本地判零：${verdict.reason}）${String(text ?? '').trim().slice(0, 60)}`;
    const result = this.#recordZero({
      person,
      summary,
      judgeSource: 'local_rule',
      reason: verdict.reason,
      raw: text,
      sessionId,
      seq,
      now,
      fingerprint: fingerprintOf(`${person.id}:${summary}`),
    });
    return { zero: true, reason: verdict.reason, ...result };
  }

  /**
   * Record one event whose delta the model chose. `delta=0` is a valid call
   * and participates in the zero streak; non-zero creates a memory entry.
   */
  observe({ personId, summary, delta, sourceType = 'direct', reason = '', judgeSource = 'model', eventKey, continuousGroupId, sessionId, seq, emotionTags, importance, deadline, eventKind = 'normal', detail = '', raw = '', splitCount = 1, multiGroupId, consumeReview = true, now = Date.now() } = {}) {
    this.#touchTime(now);
    const kind = sourceType === 'third_party' ? 'third_party' : 'direct';
    const person = this.ensurePerson(personId, kind, now);
    this.#markCalendarDayActive(person.id, now);
    this.#markContact(person, now);
    if (person.state === 'fading' || person.state === 'deceased') {
      person.state = 'active';
      person.revivedAt = iso(now);
      person.updatedAt = iso(now);
    }
    const pendingText = consumeReview ? this.#takePendingText(sessionId) : null;
    if (consumeReview && this.reviews?.length) {
      const index = this.reviews.findIndex((review) => !sessionId || !review.sessionId || review.sessionId === String(sessionId));
      if (index >= 0) {
        this.reviews.splice(index, 1);
        this.#persistReviews();
      }
    }
    if (kind === 'direct' && person.hasDirect !== true) {
      person.state = 'active';
      person.hasDirect = true;
      person.origin = 'direct';
    }
    const cleanSummary = String(summary ?? '').trim();
    if (cleanSummary.length === 0) throw new Error('affinity_observe requires a non-empty summary');
    let numericDelta = Number(delta);
    if (!DELTA_STEPS.includes(numericDelta)) {
      throw new Error(`delta must be one of ${DELTA_STEPS.join(', ')}`);
    }
    const split = Math.max(1, Math.floor(Number(splitCount) || 1));
    numericDelta = Number((numericDelta / split).toFixed(2));
    if (pendingText) {
      if (numericDelta === 0) this.#learnZero(pendingText, now);
      else this.#unlearnZero(pendingText);
    }
    if (consumeReview && sessionId !== undefined) this.#clearPending(sessionId);
    const baseFingerprint = eventKey ? `key:${fingerprintOf(`${person.id}:${eventKey}`)}` : fingerprintOf(`${person.id}:${cleanSummary}`);
    const emotion = normalizeEmotionTags(emotionTags, cleanSummary);
    const tags = resolveTagConflicts(emotion.tags, numericDelta);
    const numericImportance = clamp(
      Math.round(Number(importance ?? 0) || 0),
      0,
      5,
    );
    const deadlineText = String(deadline ?? '').trim();
    const deadlineIso = deadlineText && Number.isFinite(Date.parse(deadlineText))
      ? new Date(deadlineText).toISOString()
      : null;
    const eventKindValue = ['promise', 'appointment', 'deadline'].includes(eventKind) ? eventKind : 'normal';
    const layers = buildMemoryLayers(cleanSummary, detail, [], raw);

    if (numericDelta === 0) {
      const result = this.#recordZero({
        person,
        summary: cleanSummary,
        judgeSource,
        reason,
        raw,
        sessionId,
        seq,
        now,
        fingerprint: baseFingerprint,
        sourceType: kind,
      });
      person.lastEventAt = iso(now);
      this.save();
      return {
        delta: 0,
        effectiveDelta: 0,
        totalAffinity: person.total,
        tier: attitudeOf(person.total + Number(person.tempAffinity ?? 0), this.options.affinityMax),
        personState: person.state,
        zeroStreak: result.streak,
        pendingZero: result.pendingZero ?? null,
        logId: result.logId ?? null,
        compressed: result.compressed ?? null,
        mood: this.#effectiveMoodFor(person, now),
        moodFixed: this.#moodFixedFor(person),
      };
    }

    const saturation = this.#saturationFor({
      personId: person.id,
      fingerprint: baseFingerprint,
      groupId: continuousGroupId,
      delta: numericDelta,
      tags,
      now,
    });
    const discount = kind === 'third_party'
      ? Math.max(0, Math.min(1, Number(this.options.thirdPartyDiscount) || 0.5))
      : 1;
    const factor = saturation.factor * saturation.emotionCombinedFactor * discount;
    // Energy and mood are multipliers over the model's discrete delta; the
    // result snaps back onto the allowed discrete steps so the -5..+5 ladder
    // stays intact.
    this.#touchEnergy(person, now);
    const energyMult = numericDelta > 0
      && this.#touchEnergy(person, now, false) < (Number(this.options.energyLowThreshold) || 30)
      ? Number(this.options.energyLowPositiveMultiplier) || 0.5
      : 1;
    let stateAdjusted = numericDelta * energyMult;
    const moodProfile = this.#moodProfile(person, now);
    if (stateAdjusted === 0 && moodProfile.zeroToNegative) stateAdjusted = -1;
    else stateAdjusted *= moodProfile.multiplier;
    // Positive gains may be reduced by low energy and mood, but never by more
    // than half: +1 must keep at least +0.5, not round down to 0.
    if (numericDelta > 0) stateAdjusted = Math.max(stateAdjusted, numericDelta * 0.5);
    // Only model-chosen integer steps snap back onto the ladder; fractions
    // produced by low energy/mood stay fractional so +0.5 is visible.
    let stateDelta = stateAdjusted;
    if (Number.isInteger(numericDelta) && energyMult >= 1) {
      const snapMagnitude = Math.abs(stateAdjusted) >= 4.5 ? 5
        : Math.abs(stateAdjusted) >= 2.5 ? 3
          : Math.abs(stateAdjusted) >= 0.5 ? 1 : 0;
      stateDelta = stateAdjusted === 0 ? 0 : Math.sign(stateAdjusted) * snapMagnitude;
    }
    // Total affinity may carry decimals when saturation/discount shave a
    // delta; the event's own delta stays discrete in the log.
    const effectiveDelta = Number((stateDelta * factor).toFixed(2));
    const totalBefore = person.total;
    this.#addAffinity(person, effectiveDelta, 'event', now);
    const totalAfter = person.total;
    person.lastEventAt = iso(now);
    person.eventCount += 1;
    person.judgeCounts = person.judgeCounts ?? { local: 0, fallback: 0, model: 0 };
    person.judgeCounts.model += 1;

    const basePriority = basePriorityOf(numericDelta, factor, this.options);
    const priority = basePriority * (1 + numericImportance * (Number(this.options.importanceWeight) || 0.2));
    let memory = null;
    if (saturation.count > 0) {
      for (let index = this.state.memories.length - 1; index >= 0; index -= 1) {
        const candidate = this.state.memories[index];
        if (candidate.personId !== person.id) continue;
        if (Math.sign(candidate.delta) !== Math.sign(numericDelta)) continue;
        if (candidate.fingerprint === baseFingerprint
          || (continuousGroupId && candidate.continuousGroupId === continuousGroupId)) {
          memory = candidate;
          break;
        }
      }
    }
    if (memory) {
      // The same event repeated inside the window reinforces the existing
      // memory instead of creating a second row with the same summary.
      memory.repeatCount = (memory.repeatCount ?? 0) + 1;
      memory.lastReinforcedAt = iso(now);
      memory.lastEffectiveDelta = effectiveDelta;
      memory.saturationApplied = true;
      if (saturation.emotionCount > 0) {
        memory.emotionSaturationApplied = true;
        memory.emotionSaturationCount = saturation.emotionCount;
        memory.emotionSaturationTags = saturation.emotionTags;
        memory.emotionSaturationFactor = saturation.emotionFactor;
      }
      if (saturation.adaptationCount > 0) {
        memory.emotionAdaptationApplied = true;
        memory.emotionAdaptationCount = saturation.adaptationCount;
        memory.emotionAdaptationValence = saturation.adaptationValence;
        memory.emotionAdaptationFactor = saturation.adaptationFactor;
      }
      memory.emotionCombinedFactor = saturation.emotionCombinedFactor;
      memory.updatedAt = iso(now);
      if (kind === 'third_party') memory.decayPolicy = 'accelerated_third_party';
      if (tags.length > 0) memory.emotionTags = [...new Set([...(memory.emotionTags ?? []), ...tags])];
      if (tags.length > 0) {
        memory.emotionValence = normalizeEmotionTags(memory.emotionTags).valence;
        memory.emotionIntensity = Math.max(Number(memory.emotionIntensity ?? 1), emotion.intensity);
      }
      memory.importance = Math.max(Number(memory.importance ?? 0), numericImportance);
      if (deadlineIso) memory.deadline = deadlineIso;
      if (eventKindValue !== 'normal') memory.eventKind = eventKindValue;
      memory.layers = buildMemoryLayers(memory.summary, detail || memory.layers?.detail || '', memory.emotionTags ?? []);
    } else {
      memory = {
        id: `mem_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        backgroundId: null,
        memoryType: 'event',
        personId: person.id,
        sourceType: kind,
        affinityDiscount: discount,
        eventTags: absoluteTags(cleanSummary, 4),
        emotionTags: tags,
        emotionValence: emotionValenceOf(tags),
        emotionIntensity: emotion.intensity,
        importance: numericImportance,
        deadline: deadlineIso,
        eventKind: eventKindValue,
        multiGroupId: multiGroupId ?? null,
        splitCount: split,
        layers,
        raw: String(raw || detail || cleanSummary).slice(0, 8000),
        rawUser: String(raw || '').slice(0, 4000),
        rawAssistant: '',
        rawTurnId: this.currentRawTurn?.id ?? null,
        logStart: this.currentRawTurn?.logStart ?? null,
        logEnd: null,
        memoryStatus: this.currentRawTurn ? 'draft' : 'complete',
        fingerprint: baseFingerprint,
        continuousGroupId: continuousGroupId ?? null,
        summary: cleanSummary,
        delta: numericDelta,
        effectiveDelta,
        deltaReason: reason,
        judgeSource,
        isContinuous: false,
        saturationApplied: false,
        emotionSaturationApplied: saturation.emotionCount > 0,
        emotionSaturationCount: saturation.emotionCount,
        emotionSaturationTags: saturation.emotionTags,
        emotionSaturationFactor: saturation.emotionFactor,
        emotionAdaptationApplied: saturation.adaptationCount > 0,
        emotionAdaptationCount: saturation.adaptationCount,
        emotionAdaptationValence: saturation.adaptationValence,
        emotionAdaptationFactor: saturation.adaptationFactor,
        emotionCombinedFactor: saturation.emotionCombinedFactor,
        totalBefore,
        totalAfter,
        valence: numericDelta > 0 ? 'positive' : 'negative',
        basePriority: priority,
        initialImportance: priority,
        tempImportance: 0,
        recallCount: 0,
        lastRecalledAt: null,
        peakAbsDelta: Math.abs(numericDelta),
        createdAt: iso(now),
        updatedAt: iso(now),
        retrievedCount: 0,
        lastRetrievedAt: null,
        decayPolicy: kind === 'third_party' ? 'accelerated_third_party' : 'normal',
        compressionSource: null,
        interactionCount: null,
        timeSpanStart: null,
        timeSpanEnd: null,
        compressedLogIds: [],
        repeatCount: 0,
        lastReinforcedAt: null,
        lastEffectiveDelta: effectiveDelta,
      };
      this.state.memories.push(memory);
      if (this.state.memories.length > this.options.maxMemories) {
        this.state.memories.splice(0, this.state.memories.length - this.options.maxMemories);
      }
    }

    // A non-zero event breaks the "consecutive zero" streak by definition.
    delete this.state.streaks[person.id];

    this.#rememberRecent({
      personId: person.id,
      fingerprint: baseFingerprint,
      groupId: continuousGroupId ?? null,
      delta: numericDelta,
      tags,
      valence: emotionValenceOf(tags),
      at: now,
    }, now);

    const logEntry = {
      log_id: `log_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: iso(now),
      person_id: person.id,
      source_type: kind,
      memory_id: memory.id,
      background_id: null,
      memory_type: 'event',
      event_fingerprint: baseFingerprint,
      continuous_group_id: continuousGroupId ?? null,
      event_summary: cleanSummary,
      delta: numericDelta,
      effective_delta: effectiveDelta,
      affinity_discount: discount,
      delta_reason: reason,
      judge_source: judgeSource,
      person_state: person.state,
      is_continuous: saturation.count > 0,
      saturation_applied: saturation.count > 0,
      emotion_saturation_applied: saturation.emotionCount > 0,
      emotion_saturation_count: saturation.emotionCount,
      emotion_saturation_tags: saturation.emotionTags,
      emotion_saturation_factor: saturation.emotionFactor,
      emotion_adaptation_applied: saturation.adaptationCount > 0,
      emotion_adaptation_count: saturation.adaptationCount,
      emotion_adaptation_valence: saturation.adaptationValence,
      emotion_adaptation_factor: saturation.adaptationFactor,
      emotion_combined_factor: saturation.emotionCombinedFactor,
      total_affinity_before: totalBefore,
      total_affinity_after: totalAfter,
      valence: memory.valence,
      emotion_tags: tags,
      emotion_valence: emotion.valence,
      emotion_intensity: emotion.intensity,
      importance: numericImportance,
      deadline: deadlineIso,
      event_kind: eventKindValue,
      multi_group_id: multiGroupId ?? null,
      split_count: split,
      headline: memory.layers?.headline ?? null,
      memory_priority: Number(priority.toFixed(3)),
      session_id: sessionId ?? null,
      message_seq: seq ?? null,
    };
    this.store.appendLog(logEntry);
    this.#triggerMood(person, effectiveDelta, tags, cleanSummary, now);
    this.#v2Trigger(person, effectiveDelta, tags, cleanSummary, now);
    this.save();

    return {
      delta: numericDelta,
      effectiveDelta,
      affinityDiscount: discount,
      totalAffinity: person.total,
      tier: attitudeOf(person.total + Number(person.tempAffinity ?? 0), this.options.affinityMax),
      personState: person.state,
      priority: this.#personPriority(person, now).priority,
      isContinuous: saturation.count > 0,
      emotionSaturated: saturation.emotionCount > 0,
      saturationFactor: Number(saturation.factor.toFixed(2)),
      emotionSaturation: {
        applied: saturation.emotionCount > 0,
        count: saturation.emotionCount,
        tags: saturation.emotionTags,
        factor: Number(saturation.emotionFactor.toFixed(2)),
        combinedFactor: Number(saturation.emotionCombinedFactor.toFixed(2)),
      },
      emotionAdaptation: {
        applied: saturation.adaptationCount > 0,
        count: saturation.adaptationCount,
        valence: saturation.adaptationValence,
        factor: Number(saturation.adaptationFactor.toFixed(2)),
      },
      memoryPriority: Number(priority.toFixed(3)),
      memoryId: memory.id,
      logId: logEntry.log_id,
      zeroStreak: 0,
      compressed: null,
      mood: this.#effectiveMoodFor(person, now),
      moodFixed: this.#moodFixedFor(person),
      energy: Math.round(this.#touchEnergy(person, now)),
      energyMax: this.#energyCap(person, now),
      energyLow: this.#touchEnergy(person, now, false) < (Number(this.options.energyLowThreshold) || 30),
    };
  }

  #pendingZeroFor(personId) {
    if (!this.state.pendingZero || typeof this.state.pendingZero !== 'object') {
      this.state.pendingZero = {};
    }
    if (!Array.isArray(this.state.pendingZero[personId])) {
      this.state.pendingZero[personId] = [];
    }
    return this.state.pendingZero[personId];
  }

  #pendingZeroCount(personId) {
    return this.#pendingZeroFor(personId).length;
  }

  /** Virtual memory view of one pending zero event; never written to memories. */
  #pendingZeroMemory(entry, person) {
    const summary = String(entry.summary ?? '').trim();
    const raw = String(entry.raw ?? summary).trim();
    const layers = entry.layers ?? buildMemoryLayers(summary, summary, ['零事件'], raw);
    return {
      id: entry.id,
      backgroundId: null,
      memoryType: 'zero_pending',
      zeroEvent: true,
      settlementState: 'pending',
      maxUnlockLayer: 'L0',
      personId: person.id,
      sourceType: 'background',
      affinityPart: 'background',
      fingerprint: entry.fingerprint ?? entry.id,
      continuousGroupId: null,
      summary,
      delta: 0,
      effectiveDelta: 0,
      deltaReason: '当天零事件待日结',
      judgeSource: entry.judgeSource ?? 'local_rule',
      isContinuous: false,
      saturationApplied: false,
      totalBefore: person.total,
      totalAfter: person.total,
      valence: 'neutral',
      basePriority: Math.max(1.2, Number(this.options.backgroundFloor) || 0),
      initialImportance: 1.2,
      tempImportance: 0,
      peakAbsDelta: 0,
      emotionTags: ['零事件'],
      eventTags: entry.tags ?? ['零事件'],
      createdAt: entry.at,
      updatedAt: entry.at,
      retrievedCount: 0,
      lastRetrievedAt: null,
      decayPolicy: 'background',
      compressionSource: null,
      interactionCount: 1,
      categoryCounts: { [entry.category ?? 'meta']: 1 },
      timeSpanStart: entry.at,
      timeSpanEnd: entry.at,
      compressedLogIds: entry.logId ? [entry.logId] : [],
      derivedFrom: entry.logId ? [entry.logId] : [],
      derivedFromKind: 'event_log_fingerprint',
      members: [{
        id: entry.fingerprint,
        fingerprint: entry.fingerprint,
        at: entry.at,
        tag: '零事件',
        zeroReason: entry.reason,
        eventTags: entry.tags ?? [],
        summary,
        raw,
        layers,
      }],
      layers,
      raw,
    };
  }

  #pendingRecallEntries(personId) {
    const buffer = this.state.recallBuffer && typeof this.state.recallBuffer === 'object'
      ? this.state.recallBuffer
      : {};
    return Object.entries(buffer)
      .filter(([, entry]) => entry && entry.personId === personId)
      .map(([key, entry]) => ({ ...entry, key }))
      .sort((a, b) => Date.parse(a.firstAt) - Date.parse(b.firstAt));
  }

  #pendingRecallCount(personId) {
    return this.#pendingRecallEntries(personId).length;
  }

  /**
   * Virtual memory view of an un-settled recall. It is not written to
   * state.memories; it exists so the next recall can remember what was just
   * recalled before the logical day closes.
   */
  #pendingRecallMemory(entry, person) {
    const count = Math.max(1, Number(entry.count) || 1);
    const dayKey = String(entry.dayKey ?? '').slice(0, 10);
    const sourceSummary = String(entry.summary ?? '').trim() || '一段记忆';
    const summary = `${dayKey ? `${dayKey}：` : ''}回忆了「${sourceSummary}」${count} 次（今日尚未日结）`;
    const layers = buildMemoryLayers(summary, summary, ['回忆']);
    // 标题层也要保住「尚未日结」：记忆变糊时会退到 L3 用标题，
    // 标题截在二十来字正好把标记吃掉，读的人就分不清结算没结算。
    const shortSource = sourceSummary.length > 8 ? `${sourceSummary.slice(0, 8)}…` : sourceSummary;
    layers.headline = `${dayKey ? `${dayKey.slice(5)} ` : ''}回忆「${shortSource}」${count} 次（今日尚未日结）`;
    return {
      id: `pending_recall_${String(entry.key).replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      backgroundId: null,
      memoryType: 'period_recall',
      settlementState: 'pending',
      sourcePendingRecall: true,
      zeroEvent: false,
      maxUnlockLayer: 'L0',
      periodType: 'recall',
      periodKey: dayKey,
      recallRef: entry.memoryId,
      personId: person.id,
      sourceType: 'background',
      affinityPart: 'background',
      fingerprint: fingerprintOf(`${person.id}:pending_recall:${entry.key}`),
      summary,
      delta: 0,
      effectiveDelta: 0,
      deltaReason: '当日回忆待日结',
      judgeSource: 'recall_engine',
      isContinuous: false,
      saturationApplied: false,
      totalBefore: person.total,
      totalAfter: person.total,
      valence: 'neutral',
      basePriority: 1.4,
      initialImportance: 1.4,
      tempImportance: 0,
      peakAbsDelta: 0,
      emotionTags: ['回忆'],
      eventTags: ['回忆'],
      createdAt: entry.firstAt,
      updatedAt: entry.lastAt,
      recallCount: 0,
      lastRecalledAt: null,
      retrievedCount: 0,
      lastRetrievedAt: null,
      decayPolicy: 'period_day',
      compressionSource: 'recall_pending',
      interactionCount: count,
      timeSpanStart: entry.firstAt,
      timeSpanEnd: entry.lastAt,
      compressedLogIds: [],
      derivedFrom: [entry.memoryId],
      derivedFromKind: 'memory_id',
      layers,
    };
  }

  #recordZero({ person, summary, judgeSource, reason, sessionId, seq, messageId, now, fingerprint, raw = '', sourceType = 'direct' }) {
    const existing = this.state.streaks[person.id] ?? {
      count: 0,
      start: iso(now),
      last: iso(now),
      logIds: [],
    };
    existing.count += 1;
    existing.last = iso(now);
    existing.logIds.push(fingerprint);
    existing.summaries = [...(existing.summaries ?? []), String(summary ?? '').trim()];
    existing.events = [...(existing.events ?? []), {
      fingerprint,
      summary: String(summary ?? '').trim(),
      raw: String(raw || summary || '').trim().slice(0, 8000),
      rawTurnId: this.currentRawTurn?.id ?? null,
      logStart: this.currentRawTurn?.logStart ?? null,
      logEnd: null,
      at: iso(now),
      tag: '0事件',
      zeroReason: String(reason ?? 'zero').trim() || 'zero',
      category: categoryOfZero(reason),
      eventTags: absoluteTags(summary, 4),
    }];
    if (existing.events.length > this.options.maxStreakLogIds) {
      existing.events.splice(0, existing.events.length - this.options.maxStreakLogIds);
    }
    if (existing.summaries.length > this.options.maxStreakLogIds) {
      existing.summaries.splice(0, existing.summaries.length - this.options.maxStreakLogIds);
    }
    if (existing.logIds.length > this.options.maxStreakLogIds) {
      existing.logIds.splice(0, existing.logIds.length - this.options.maxStreakLogIds);
    }
    this.state.streaks[person.id] = existing;
    person.lastEventAt = iso(now);
    if (!this.state.time || typeof this.state.time !== 'object') {
      this.state.time = { logicalDayStart: null, lastInteractionAt: null, lastSettledDay: null, dailyZero: {} };
    }
    const zeroCategory = categoryOfZero(reason);
    this.state.time.dailyZero = this.state.time.dailyZero ?? {};
    this.state.time.dailyZero[person.id] = Number(this.state.time.dailyZero[person.id] ?? 0) + 1;
    this.state.time.dailyZeroDetail = this.state.time.dailyZeroDetail && typeof this.state.time.dailyZeroDetail === 'object'
      ? this.state.time.dailyZeroDetail
      : {};
    this.state.time.dailyZeroDetail[person.id] = this.state.time.dailyZeroDetail[person.id] && typeof this.state.time.dailyZeroDetail[person.id] === 'object'
      ? this.state.time.dailyZeroDetail[person.id]
      : {};
    this.state.time.dailyZeroDetail[person.id][zeroCategory] = Number(this.state.time.dailyZeroDetail[person.id][zeroCategory] ?? 0) + 1;
    this.state.time.dailyZeroScored = this.state.time.dailyZeroScored && typeof this.state.time.dailyZeroScored === 'object'
      ? this.state.time.dailyZeroScored
      : {};
    this.state.time.dailyZeroScoredDetail = this.state.time.dailyZeroScoredDetail && typeof this.state.time.dailyZeroScoredDetail === 'object'
      ? this.state.time.dailyZeroScoredDetail
      : {};
    const sourceKey = judgeSource === 'fallback_zero'
      ? 'fallback'
      : (judgeSource === 'model_single' || judgeSource === 'model_batch' ? 'model' : 'local');
    person.judgeCounts = person.judgeCounts ?? { local: 0, fallback: 0, model: 0 };
    person.judgeCounts[sourceKey] = Number(person.judgeCounts[sourceKey] ?? 0) + 1;

    this.#rememberRecent({
      personId: person.id,
      fingerprint,
      groupId: null,
      delta: 0,
      at: now,
    }, now);

    const logEntry = {
      log_id: `log_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: iso(now),
      person_id: person.id,
      source_type: sourceType,
      event_fingerprint: fingerprint,
      event_summary: summary,
      delta: 0,
      effective_delta: 0,
      delta_reason: reason,
      judge_source: judgeSource,
      is_continuous: false,
      saturation_applied: false,
      total_affinity_before: person.total,
      total_affinity_after: person.total,
      valence: 'neutral',
      memory_priority: 0,
      memory_type: 'zero_event',
      background_id: null,
      zero_delta_streak_id: `${person.id}:${existing.start}`,
      session_id: sessionId ?? null,
      message_seq: seq ?? null,
      message_id: messageId ?? null,
    };
    this.store.appendLog(logEntry);

    // The former 10-event compression row is gone. A zero event now waits in
    // the same-day staging layer until the logical day settles, which is the
    // only place that scores and compresses it. No count cap: the day
    // settlement is the drain.
    const tagSource = String(raw ?? '').trim() || summary;
    const pendingTags = ['零事件', ...absoluteTags(tagSource, 8)];
    const pendingEntry = {
      id: `zp_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      at: iso(now),
      category: categoryOfZero(reason),
      reason,
      summary,
      raw: String(raw || summary).trim(),
      tags: pendingTags,
      logId: logEntry.log_id,
      fingerprint,
      judgeSource,
      sourceType,
      layers: buildMemoryLayers(summary, summary, pendingTags, String(raw || summary).trim()),
    };
    const pending = this.#pendingZeroFor(person.id);
    pending.push(pendingEntry);

    person.updatedAt = iso(now);
    this.save();

    return {
      streak: existing.count,
      compressed: null,
      pendingZero: pending.length,
      logId: logEntry.log_id,
    };
  }

  #compressStreak(person, streak, now) {
    const streakEvents = Array.isArray(streak.events) ? streak.events : [];
    const counts = zeroCountsFromEvents(streakEvents);
    if (Object.keys(counts).length === 0) {
      // Legacy streak without per-event categories: treat summaries as chat.
      for (const _summary of streak.summaries ?? []) {
        counts.chat = (counts.chat ?? 0) + 1;
      }
    }
    const quality = Math.max(0, zeroScoreOfCounts(counts).score);
    const totalBefore = person.total;
    // Compression is bookkeeping, not an affinity event. The quality is kept
    // on the background memory and paid out by the weekly settlement only.
    const totalAfter = person.total;
    // Mark these events as already scored so logical-day settlement does not
    // pay for the same zero twice.
    this.state.time.dailyZeroScored = this.state.time.dailyZeroScored && typeof this.state.time.dailyZeroScored === 'object'
      ? this.state.time.dailyZeroScored
      : {};
    this.state.time.dailyZeroScored[person.id] = Number(this.state.time.dailyZeroScored[person.id] ?? 0) + Number(streak.count ?? 0);
    this.state.time.dailyZeroScoredDetail = this.state.time.dailyZeroScoredDetail && typeof this.state.time.dailyZeroScoredDetail === 'object'
      ? this.state.time.dailyZeroScoredDetail
      : {};
    this.state.time.dailyZeroScoredDetail[person.id] = addZeroCounts(
      this.state.time.dailyZeroScoredDetail[person.id] ?? {},
      counts,
    );

    const backgroundId = `bg_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const summaries = (streak.summaries ?? []).slice(-streak.count);
    const events = (streak.events ?? []).slice(-streak.count);
    const members = events.length > 0
      ? events.map((event) => ({
        id: event.fingerprint ?? null,
        fingerprint: event.fingerprint ?? null,
        at: event.at ?? null,
        tag: event.tag ?? '0事件',
        zeroReason: event.zeroReason ?? 'zero',
        eventTags: event.eventTags ?? absoluteTags(event.summary, 4),
        summary: event.summary,
        raw: event.raw || event.summary,
        logStart: event.logStart ?? null,
        logEnd: event.logEnd ?? null,
        layers: buildMemoryLayers(event.summary, event.raw || event.summary, ['0事件', ...(event.eventTags ?? [])]),
      }))
      : summaries.map((text, index) => ({
        id: streak.logIds?.[index] ?? null,
        fingerprint: streak.logIds?.[index] ?? null,
        at: null,
        tag: '0事件',
        summary: text,
        layers: buildMemoryLayers(text, text, ['0事件']),
      }));
    const firstMember = members[0]?.summary ?? '';
    const memberEventTags = members
      .flatMap((member) => member.eventTags ?? [])
      .map((tag) => String(tag ?? '').trim())
      .filter(Boolean);
    const tagList = [...new Set(['平静互动', '零变动', '0事件', ...memberEventTags])];
    const oneLine = `与「${person.id}」连续 ${streak.count} 次零事件（${zeroCategoryText(counts)}），质量分 ${bonus.toFixed(2)}`;
    const detailText = members
      .map((member, index) => `${index + 1}. ${member.at ? `[${member.at.slice(0, 16).replace('T', ' ')}] ` : ''}${member.tag}：${member.summary}（日志 ${member.logStart ?? '-'} ~ ${member.logEnd ?? '-'}）`)
      .join('\n');
    const halfMembers = members.slice(0, Math.ceil(members.length / 2));
    const layers = buildMemoryLayers(oneLine, detailText, tagList);
    if (halfMembers.length > 0) {
      layers.L1 = halfMembers.map((member, index) => `${index + 1}. ${member.summary}`).join(' / ');
    }
    const backgroundPriority = Math.max(
      Number(this.options.backgroundFloor) || 0,
      (Number(this.options.backgroundFloor) || 0) + quality,
    );
    const memory = {
      id: backgroundId,
      backgroundId,
      memoryType: 'background_compression',
      zeroEvent: true,
      maxUnlockLayer: 'L2',
      personId: person.id,
      sourceType: 'background',
      affinityPart: 'background',
      fingerprint: null,
      continuousGroupId: null,
      summary: oneLine,
      delta: 0,
      effectiveDelta: 0,
      deltaReason: '连续零变动压缩',
      judgeSource: 'local_rule',
      isContinuous: false,
      saturationApplied: false,
      totalBefore,
      totalAfter,
      valence: 'neutral',
      basePriority: backgroundPriority,
      qualityScore: quality,
      backgroundWeight: quality,
      weeklyEligible: true,
      periodKey: String(iso(now)).slice(0, 10),
      activeDays: 1,
      emptyDays: 0,
      coverage: 1,
      peakAbsDelta: 0,
      emotionTags: tagList,
      eventTags: [...new Set(memberEventTags)],
      createdAt: iso(now),
      updatedAt: iso(now),
      retrievedCount: 0,
      lastRetrievedAt: null,
      decayPolicy: 'background',
      compressionSource: 'zero_delta_streak',
      interactionCount: streak.count,
      timeSpanStart: streak.start,
      timeSpanEnd: iso(now),
      compressedLogIds: streak.logIds.slice(-streak.count),
      // L2 background is derived from L1 zero-event log rows. Zero events do
      // not create their own memory row, so the pointer is a log fingerprint.
      derivedFrom: streak.logIds.slice(-streak.count),
      derivedFromKind: 'event_log_fingerprint',
      members,
      memberCount: members.length,
      firstMember,
      layers,
      qualityWeighted: quality > 0,
    };
    this.state.memories.push(memory);
    if (this.state.memories.length > this.options.maxMemories) {
      this.state.memories.splice(0, this.state.memories.length - this.options.maxMemories);
    }
    this.store.appendLog({
      log_id: `log_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: iso(now),
      person_id: person.id,
      source_type: 'background',
      memory_id: memory.id,
      background_id: backgroundId,
      memory_type: 'background_compression',
      event_fingerprint: null,
      event_summary: memory.summary,
      delta: 0,
      effective_delta: 0,
      delta_reason: '连续零变动压缩',
      judge_source: 'local_rule',
      is_continuous: false,
      saturation_applied: false,
      total_affinity_before: totalBefore,
      total_affinity_after: totalAfter,
      valence: memory.valence,
      memory_priority: Number(backgroundPriority.toFixed(3)),
      zero_quality: quality,
      background_weight: quality,
      compression_source: 'zero_delta_streak',
      interaction_count: streak.count,
      time_span: shortSpan(streak.start, iso(now)),
      session_id: null,
      message_seq: null,
      message_id: null,
    });
    delete this.state.streaks[person.id];
    return memory;
  }

  #memoryTimeRange(memory) {
    const points = [];
    for (const value of [memory.timeSpanStart, memory.timeSpanEnd, memory.createdAt]) {
      if (!value) continue;
      const time = Date.parse(value);
      if (Number.isFinite(time)) points.push(time);
    }
    for (const member of memory.members ?? []) {
      if (!member?.at) continue;
      const time = Date.parse(member.at);
      if (Number.isFinite(time)) points.push(time);
    }
    if (points.length === 0) return null;
    return { start: Math.min(...points), end: Math.max(...points) };
  }

  /** Dynamic per-class candidate cap: baseline plus growth, never above the cap. */
  #candidateCapFor(count) {
    const base = this.options.candidateCap;
    const min = this.options.minPerClass;
    return Math.min(base, Math.max(min, Math.ceil(Math.sqrt(count) * 4)));
  }

  #layersOf(memory) {
    if (memory.logStart && memory.logEnd) {
      const raw = this.#rawFromLog(memory.logStart, memory.logEnd);
      if (raw) {
        memory.raw = raw;
        memory.layers = buildMemoryLayers(memory.summary, raw, memory.emotionTags ?? [], raw);
        return memory.layers;
      }
    }
    if (!memory.layers || typeof memory.layers !== 'object') {
      memory.layers = buildMemoryLayers(memory.summary, memory.detail ?? '', memory.emotionTags ?? []);
    }
    return memory.layers;
  }

  #tagHitCount(query, memory) {
    const q = tokenSet(query);
    const tags = new Set([
      ...(memory.layers?.layerTags?.L1 ?? []),
      ...(memory.layers?.layerTags?.L2 ?? []),
      ...(memory.layers?.layerTags?.L3 ?? []),
      ...absoluteTags(memory.summary, 8),
    ]);
    let hits = 0;
    for (const tag of tags) {
      const word = String(tag).includes(':') ? String(tag).split(':').slice(1).join(':') : String(tag);
      if (q.has(word) || q.has(tag)) hits += 1;
    }
    return hits;
  }

  #coherentQueryFactor(query) {
    // A pure tag pile ("咖啡 加班 跑步") is discounted: stacking words is
    // not a coherent sentence and must not farm critical hits.
    const trimmed = String(query ?? '').trim();
    if (/^(?:[\u3400-\u9fff]{2,4}\s+){2,}[\u3400-\u9fff]{2,4}$/u.test(trimmed)) return 0.3;
    return 1;
  }

  #tempImportanceOf(memory, now) {
    const value = tempImportanceValue(
      memory.tempImportance,
      memory.lastRecalledAt ?? memory.createdAt,
      now,
      {
        clearAfterHours: Number(this.options.tempImportanceClearHours) || 0,
      },
    );
    if (value === 0 && Number(memory.tempImportance ?? 0) > 0
      && Number(this.options.tempImportanceClearHours) > 0) {
      // This is the actual clear, not just a zero in the view: an old temporary
      // boost should not come back when the memory is read again.
      memory.tempImportance = 0;
    }
    return value;
  }

  _effectivePriority(memory, person, now) {
    const base = memory.basePriority ?? 1;
    const ageDays = Math.max(0, (now - Date.parse(memory.createdAt)) / 86_400_000);
    const received = memory.retrievedCount ?? 0;
    const boost = 1 + Math.min(0.5, received * 0.05);
    const magnitude = Math.abs(memory.delta ?? memory.effectiveDelta ?? 0);

    if (memory.sourceType === 'background') {
      if (String(memory.memoryType ?? '').startsWith('period_')) {
        const lambda = memory.memoryType === 'period_day' || memory.memoryType === 'period_recall'
          ? 0.05
          : memory.memoryType === 'period_week'
            ? 0.02
            : memory.memoryType === 'period_month' ? 0.008 : 0.003;
        const residual = memory.periodResidual ? 0.5 : 1;
        return Math.max(0.1, base * residual * boost * Math.exp(-lambda * ageDays));
      }
      return Math.max(this.options.backgroundFloor, base * boost * Math.exp(-0.005 * ageDays));
    }

    let lambda = this.options.baseDecayPerDay / (1 + 0.5 * magnitude);
    if (memory.sourceType === 'third_party' || memory.decayPolicy === 'accelerated_third_party') {
      lambda *= Math.max(1, Number(this.options.thirdPartyDecayMultiplier) || 2);
    }
    if (memory.decayPolicy === 'greeting') lambda *= 3;
    if (memory.decayPolicy === 'mood_background') lambda *= 1.5;
    // Ebbinghaus spacing: a trace that has been successfully recalled is
    // stabler, so it forgets more slowly than a one-off event.
    if (this.options.memorySpacingEnabled !== false) {
      const stability = Number(memory.stabilityDays ?? 1) || 1;
      if (stability > 1) lambda /= Math.min(8, stability);
    }
    let floor = 0;
    if (memory.delta < 0) {
      if (person.total < 0) {
        lambda *= this.options.negativeAcceleration;
        floor = 0.2 + magnitude * 0.15;
      } else if ((memory.basePriority ?? 0) <= this.options.lowNegativePriority) {
        // A relationship that has recovered lets its lowest hurts fade first.
        lambda *= 0.6;
      }
    }
    const decayed = base * boost * Math.exp(-lambda * ageDays);
    let result = Math.max(decayed, floor);
    const temp = this.#tempImportanceOf(memory, now);
    const initial = Number(memory.initialImportance ?? base);
    if (temp > 0 && result < initial) {
      result = Math.min(initial, result + temp);
    }
    if (memory.deadline) {
      const deadline = Date.parse(memory.deadline);
      if (Number.isFinite(deadline) && now > deadline) {
        result *= Math.max(0, Math.min(1, Number(this.options.expiredPenalty) || 0.15));
      }
    }
    return result;
  }

  /**
   * Retrieve candidate memories for one person. Three classes are filtered
   * separately, each with a dynamic candidate cap, then ranked together and
   * capped at top-k. Only the selected entries get a retrieval boost.
   */
  recall({
    personId,
    query = '',
    emotion,
    topK,
    kind = null,
    topic = null,
    minRelevanceOverride = null,
    now = Date.now(),
  } = {}) {
    this.#touchTime(now);
    const person = this.getPerson(personId);
    if (!person) {
      return {
        personId: String(personId || this.options.defaultPerson || 'user'),
        known: false,
        state: 'unknown',
        totalAffinity: 0,
        priority: 0,
        priorityCap: 20,
        prioritySide: 'unknown',
        tier: attitudeOf(0, this.options.affinityMax),
        memories: [],
        cognition: [],
        testimonies: [],
        sideMemories: [],
        note: '记忆库里没有这个人；不要编造，直接说不认识/不记得。',
      };
    }
    if (this.#applyPersonDecay(person, now)) this.save();
    this.#settleMood(now, person);
    const clarity = this.#memoryClarity(person, now);
    const timeRange = parseTimeRange(query, now);
    const unique = [];
    const seenFingerprints = new Set();
    for (const memory of this.state.memories) {
      if (memory.personId !== person.id) continue;
      if (memory.memoryStatus === 'draft' || memory.memoryStatus === 'migrated') continue;
      const key = memory.fingerprint ?? memory.id;
      if (seenFingerprints.has(key)) continue;
      seenFingerprints.add(key);
      unique.push(memory);
    }
    for (const entry of this.#pendingZeroFor(person.id)) {
      const pendingMemory = this.#pendingZeroMemory(entry, person);
      const key = pendingMemory.fingerprint ?? pendingMemory.id;
      if (seenFingerprints.has(key)) continue;
      seenFingerprints.add(key);
      unique.push(pendingMemory);
    }
    // Pending recalls are only added for an actual query. An empty query is
    // the "recent context" grab bag and must not be padded with recall
    // bookkeeping rows.
    if (String(query ?? '').trim()) {
      for (const entry of this.#pendingRecallEntries(person.id)) {
        const pendingMemory = this.#pendingRecallMemory(entry, person);
        const key = pendingMemory.fingerprint ?? pendingMemory.id;
        if (seenFingerprints.has(key)) continue;
        seenFingerprints.add(key);
        unique.push(pendingMemory);
      }
    }
    const memories = unique;
    const wantedEmotion = String(emotion ?? '').trim()
      ? normalizeEmotionTags([emotion], '').tags[0] ?? String(emotion).trim()
      : null;
    const classes = { positive: [], negative: [], background: [] };
    for (const memory of memories) {
      if (memory.sourceType === 'background' || memory.delta === 0) classes.background.push(memory);
      else if (memory.delta > 0) classes.positive.push(memory);
      else classes.negative.push(memory);
    }

    const candidates = [];
    const candidateCounts = {};
    const idf = this.options.idfEnabled !== false && String(query ?? '').trim() && memories.length > 0
      ? idfWeight(query, memories.map((memory) => searchableMemoryText(memory)))
      : { factor: 1, average: 0, matched: 0 };
    for (const [kind, bucket] of Object.entries(classes)) {
      const cap = this.#candidateCapFor(bucket.length);
      const scored = bucket
        .map((memory) => ({
          kind,
          memory,
          relevance: relevanceOf(query, searchableMemoryText(memory)),
          timeMatch: (() => {
            if (!timeRange) return true;
            const span = this.#memoryTimeRange(memory);
            return Boolean(span && span.start <= timeRange.end && span.end >= timeRange.start);
          })(),
          priority: this._effectivePriority(memory, person, now),
          hitCount: this.#tagHitCount(query, memory),
          coherent: this.#coherentQueryFactor(query),
          idfFactor: idf.factor,
          emotionMatch: wantedEmotion
            ? (memory.emotionTags ?? []).includes(wantedEmotion)
            : false,
        }))
        .sort((a, b) => b.priority - a.priority);
      const limited = scored.slice(0, cap);
      candidateCounts[kind] = limited.length;
      for (const candidate of limited) {
        const boost = candidate.emotionMatch
          ? Math.max(1, Number(this.options.emotionRecallBoost) || 1.3)
          : 1;
        candidates.push({
          ...candidate,
          score: candidate.priority * (0.35 + 0.65 * candidate.relevance) * boost * idf.factor,
        });
      }
    }

    const minRelevance = timeRange
      ? 0
      : (String(query ?? '').trim() === ''
        ? 0
        : Number(minRelevanceOverride ?? this.options.relevanceThreshold));
    const relevant = candidates.filter((candidate) => (timeRange ? candidate.timeMatch : true)
      && (timeRange ? true : candidate.relevance >= minRelevance));
    relevant.sort((a, b) => b.score - a.score || Date.parse(b.memory.createdAt) - Date.parse(a.memory.createdAt));

    const rawLimit = clamp(Number(topK ?? this.options.injectTopK), 1, 12);
    const limit = clamp(Math.round(rawLimit * (0.45 + 0.55 * clarity)), 1, 12);
    const selected = relevant.slice(0, limit);
    for (const candidate of selected) {
      const memory = candidate.memory;
      const initial = Number(memory.initialImportance ?? memory.basePriority ?? 1);
      const temp = this.#tempImportanceOf(memory, now);
      const critical = candidate.hitCount >= (Number(this.options.criticalHitTagCount) || 3);
      const boost = (critical
        ? Number(this.options.criticalHitBoost) || 3
        : 1 / ((Number(memory.recallCount ?? 0)) + 1)) * candidate.coherent;
      memory.tempImportance = Math.min(initial, temp + boost);
      memory._criticalHit = critical;
      memory._viewStage = Number(memory.unlockStage ?? 0);
      const pendingZero = memory.settlementState === 'pending';
      const maxStage = (memory.zeroEvent || memory.maxUnlockLayer === 'L2') && !pendingZero ? 1 : 3;
      memory.unlockStage = Math.min(maxStage, Number(memory.unlockStage ?? 0) + 1);
      memory.recallCount = Number(memory.recallCount ?? 0) + 1;
      memory.lastRecalledAt = iso(now);
      memory.retrievedCount = (memory.retrievedCount ?? 0) + 1;
      memory.stabilityDays = stabilityDaysFor(memory.retrievedCount, {
        step: Number(this.options.memoryStabilityStep) || 0.25,
      });
      memory.lastRetrievedAt = iso(now);
      memory.updatedAt = iso(now);
      memory.decayPolicy = this.#policyOf(memory, person);
      if (memory.memoryType !== 'period_recall') {
        this.#bufferRecall(person.id, memory.id, memory.summary, now);
      }
    }
    if (selected.length > 0) this.save();
    const recallEventId = selected.length > 0
      ? `recall_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      : null;    if (recallEventId) {
      this.store.appendLog({
        log_id: recallEventId,
        timestamp: iso(now),
        person_id: person.id,
        source_type: 'recall',
        memory_type: 'recall_event',
        event_summary: `回忆了 ${selected.length} 条记忆`,
        delta: 0,
        effective_delta: 0,
        judge_source: 'recall',
        tags: ['回忆标签'],
        recalled_memory_ids: selected.map((candidate) => candidate.memory.id),
        session_id: null,
        message_seq: null,
      });
      this.save();
    }

    const knowledge = this.knowledgeList({
      personId: person.id,
      query,
      limit: 3,
      kind,
      topic,
      now,
    });
    for (const item of knowledge) {
      const record = (this.state.knowledge ?? []).find((row) => row.id === item.knowledgeId);
      if (!record) continue;
      record.useCount = Number(record.useCount ?? 0) + 1;
      record.lastUsedAt = iso(now);
      record.stabilityDays = knowledgeStabilityDays(record);
    }
    const clusters = this.clusterEvents(person.id, { now });
    const clusterByMemory = new Map();
    for (const cluster of clusters) {
      for (const memoryId of cluster.memoryIds) clusterByMemory.set(memoryId, cluster);
    }
    const view = selected.map((candidate) => {
      const memory = candidate.memory;
      const layers = this.#layersOf(memory);
      const priorityValue = candidate.priority;
      const detailCut = Number.isFinite(Number(this.options.detailPriorityThreshold))
        ? Number(this.options.detailPriorityThreshold)
        : 8;
      const headlineCut = Number.isFinite(Number(this.options.headlinePriorityThreshold))
        ? Number(this.options.headlinePriorityThreshold)
        : 3;
      const depth = priorityValue >= detailCut
        ? 'detail'
        : priorityValue >= headlineCut
          ? 'summary'
          : 'headline';
      const midCut = (detailCut + headlineCut) / 2;
      const pendingZero = memory.settlementState === 'pending';
      const zeroLocked = Boolean((memory.zeroEvent || memory.maxUnlockLayer === 'L2') && !pendingZero);
      const viewStage = Number(memory._viewStage ?? memory.unlockStage ?? 0);
      const originalLayer = pendingZero
        ? (memory._criticalHit ? 'L0' : 'L2')
        : zeroLocked
          ? (viewStage >= 1 ? 'L2' : 'L3')
          : memory._criticalHit
            ? (viewStage >= 1 ? 'L0' : 'L1')
            : depth === 'detail'
              ? 'L0'
              : candidate.kind === 'background'
                ? 'L2'
                : depth === 'headline'
                  ? 'L3'
                  : priorityValue >= midCut ? 'L2' : 'L1';
      const layer = this.#blurLayer(originalLayer, clarity);
      const blurred = layer !== originalLayer;
      const viewDepth = layer === 'L3' ? 'headline' : layer === 'L2' ? 'summary' : 'detail';
      // The title layer must read like a title, not like a pile of tags.
      // Older records stored tag lines in L3, so prefer the headline.
      const layerText = layer === 'L3'
        ? (layers.headline || layers.L3 || memory.summary)
        : (layers[layer] ?? memory.summary);
      const deadline = memory.deadline ?? null;
      const expired = Boolean(deadline && Number.isFinite(Date.parse(deadline)) && now > Date.parse(deadline));
      return {
        id: memory.id,
        memory_type: memory.memoryType
          ?? (candidate.kind === 'background' ? 'background_compression' : 'event'),
        background_id: memory.backgroundId ?? null,
        kind: candidate.kind,
        summary: layer === 'L3' ? layerText : memory.summary,
        text: layerText,
        depth: blurred ? viewDepth : (pendingZero
          ? (memory._criticalHit ? 'detail' : 'summary')
          : zeroLocked ? (layer === 'L2' ? 'summary' : 'headline') : (candidate.kind === 'background' ? 'summary' : depth)),
        zero_locked: pendingZero ? false : zeroLocked,
        critical_hit: Boolean(memory._criticalHit),
        time_match: Boolean(candidate.timeMatch),
        time_label: timeRange?.label ?? null,
        hit_count: Number(candidate.hitCount ?? 0),
        unlock_stage: Number(memory.unlockStage ?? 0),
        max_unlock_layer: pendingZero ? 'L0' : (memory.maxUnlockLayer ?? (zeroLocked ? 'L2' : 'L0')),
        layer,
        original_layer: originalLayer,
        blur_shift: this.#blurShiftFor(clarity),
        memory_clarity: Number(clarity.toFixed(3)),
        blurred,
        headline: layers.headline,
        detail: layer === 'L3' || blurred ? layerText : layers.detail,
        temp_importance: Number(this.#tempImportanceOf(memory, now).toFixed(3)),
        recall_count: Number(memory.recallCount ?? 0),
        delta: memory.delta,
        effective_delta: memory.effectiveDelta ?? memory.delta,
        quality_score: memory.qualityScore ?? null,
        coverage: memory.coverage ?? null,
        active_days: memory.activeDays ?? null,
        empty_days: memory.emptyDays ?? null,
        background_weight: memory.backgroundWeight ?? null,
        weekly_eligible: memory.weeklyEligible === true,
        saturation_applied: Boolean(memory.saturationApplied),
        emotion_saturation_applied: Boolean(memory.emotionSaturationApplied),
        emotion_saturation_factor: Number(memory.emotionSaturationFactor ?? 1),
        emotion_saturation_tags: memory.emotionSaturationTags ?? [],
        emotion_adaptation_applied: Boolean(memory.emotionAdaptationApplied),
        emotion_adaptation_count: Number(memory.emotionAdaptationCount ?? 0),
        emotion_adaptation_valence: memory.emotionAdaptationValence ?? null,
        emotion_adaptation_factor: Number(memory.emotionAdaptationFactor ?? 1),
        emotion_combined_factor: Number(memory.emotionCombinedFactor ?? 1),
        source_type: memory.sourceType,
        judge_source: memory.judgeSource ?? null,
        affinity_discount: memory.affinityDiscount ?? 1,
        emotion_tags: memory.emotionTags ?? [],
        member_count: memory.memberCount ?? (memory.members?.length ?? 0),
        source_count: memory.sourceCount ?? null,
        recall_content: memory.recallContent ?? null,
        member_summaries: (memory.members ?? []).map((member) => member.summary),
        layers: memory.layers ?? null,
        emotion_valence: memory.emotionValence ?? null,
        emotion_intensity: memory.emotionIntensity ?? null,
        emotion_match: Boolean(candidate.emotionMatch),
        importance: Number(memory.importance ?? 0),
        deadline,
        event_kind: memory.eventKind ?? 'normal',
        expired,
        valence: memory.valence,
        created_at: memory.createdAt,
        score: Number(candidate.score.toFixed(3)),
        priority: Number(candidate.priority.toFixed(3)),
        relevance: Number(candidate.relevance.toFixed(3)),
        idf_factor: Number(candidate.idfFactor ?? 1),
        cluster_id: clusterByMemory.get(memory.id)?.id ?? null,
        cluster_size: clusterByMemory.get(memory.id)?.size ?? 0,
        decay_policy: memory.decayPolicy,
        retrieved_count: memory.retrievedCount,
        interaction_count: memory.interactionCount,
        time_span: shortSpan(memory.timeSpanStart, memory.timeSpanEnd),
      };
    });

    // 时间必须一路传下去：不给 now，认知上下文会退回真实时钟，
    // 按「四十二天没联系」算清晰度，把这次回忆要用的层一起降掉。
    const cognition = this.cognitionContext(person.id, { query, limit: 2, now });
    const testimonies = this.testimonyContext({ query, limit: 3, now });
    const sideMemories = this.sideRecall({ personId: person.id, query, topK: 3, now });
    let note = null;
    if (view.length === 0 && knowledge.length === 0) {
      const sources = [];
      if (cognition.length > 0) sources.push('我目前的理解');
      if (testimonies.length > 0) sources.push('听来的证词');
      if (sideMemories.length > 0) sources.push('妹妹那边的侧面记忆');
      note = sources.length > 0
        ? `没有我自己的直接记忆；只有${sources.join('和')}，都不是事实，引用时要标明来源。`
        : (wantedEmotion
          ? `没有找到记忆；也没有带「${wantedEmotion}」标签的条目，不要编造。`
          : '没有达到相关性阈值的记忆；不要为了凑记忆而编造往事。');
    } else if (view.length === 0) {
      note = '没有匹配的事件记忆；下面是相关知识/理解，不要扩写成具体往事。';
    } else if (wantedEmotion && !view.some((memory) => memory.emotion_match)) {
      note = `没有带「${wantedEmotion}」标签的高分记忆；以下是其它相关回忆。`;
    }
    const { priority, cap, side } = this.#personPriority(person, now);
    return {
      personId: person.id,
      known: true,
      state: person.state,
      origin: person.origin ?? 'direct',
      totalAffinity: person.total,
      affinityEvent: Number(person.affinityEvent ?? person.total ?? 0),
      affinityBackground: Number(person.affinityBackground ?? 0),
      priority,
      priorityCap: cap,
      prioritySide: side,
      maxAffinity: this.options.affinityMax,
      tier: attitudeOf(person.total + Number(person.tempAffinity ?? 0), this.options.affinityMax),
      query: String(query ?? ''),
      emotion: wantedEmotion,
      recall_event_id: recallEventId,
      candidateCounts,
      memoryClarity: Number(clarity.toFixed(3)),
      recallBudget: limit,
      memoryCount: memories.length,
      sideMemoryCount: sideMemories.length,
      testimonyCount: testimonies.length,
      cognitionCount: cognition.length,
      knowledgeCount: knowledge.length,
      memories: view,
      clusters,
      cognition,
      testimonies,
      sideMemories,
      knowledge,
      note,
    };
  }

  #policyOf(memory, person) {
    if (memory.sourceType === 'background') return 'background';
    if (memory.delta < 0 && person.total < 0) return 'accelerated_negative';
    if (memory.delta < 0 && (memory.basePriority ?? 0) <= this.options.lowNegativePriority) return 'slow_release';
    return 'normal';
  }

  /**
   * Integrity check for the durable baseline: hash chain plus pointer
   * validation from compressed memories back to real log rows.
   */
  /**
   * Replay the append-only knowledge log. The log is authoritative because it
   * is written before state.json; a crash can therefore leave state behind
   * without losing the knowledge that was already evidence-backed.
   */
  /**
   * 一次性清理用：按 key 直接摘掉一条知识（含它的 superseded 旧版）。
   * 给「放错位置的条目」用——正常的知识淘汰仍走遗忘/取代流程。
   */
  dropKnowledgeByKey(key) {
    const target = String(key ?? '');
    if (!target) return 0;
    if (!Array.isArray(this.state.knowledge)) return 0;
    const before = this.state.knowledge.length;
    this.state.knowledge = this.state.knowledge.filter((row) => String(row?.key ?? '') !== target);
    const removed = before - this.state.knowledge.length;
    if (removed > 0) {
      try {
        this.store.saveState(this.state);
      } catch (error) {
        this.logger?.warn?.(`affinity-memory: dropKnowledgeByKey save failed: ${error?.message ?? error}`);
      }
    }
    return removed;
  }

  #loadKnowledgeLog() {
    if (!Array.isArray(this.state.knowledge)) this.state.knowledge = [];
    const rows = this.store.readKnowledge?.() ?? [];
    if (!Array.isArray(rows) || rows.length === 0) return;
    const byId = new Map();
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const id = String(row.knowledge_id ?? row.knowledgeId ?? row.id ?? '').trim();
      if (!id) continue;
      if (row.op === 'archive' || row.op === 'supersede') {
        const existing = byId.get(id)
          ?? this.state.knowledge.find((item) => item?.id === id);
        if (!existing) continue;
        byId.set(id, {
          ...existing,
          status: ['stale', 'dormant', 'archived', 'orphaned', 'superseded'].includes(row.status)
            ? row.status
            : (row.op === 'archive' ? 'archived' : 'superseded'),
          supersededBy: row.superseded_by ?? row.supersededBy ?? existing.supersededBy ?? null,
          lastSeenAt: row.last_seen_at ?? existing.lastSeenAt ?? null,
        });
        continue;
      }
      const prior = this.state.knowledge.find((item) => item?.id === id);
      byId.set(id, {
        id,
        scope: ['project', 'person', 'general'].includes(row.scope) ? row.scope : 'person',
        personId: row.person_id ?? row.personId ?? null,
        project: row.project ?? null,
        key: String(row.key ?? id),
        kind: KNOWLEDGE_KINDS.includes(row.kind)
          ? row.kind
          : inferKnowledgeKind(row.text, row.scope),
        topic: String(row.topic ?? '').trim().slice(0, 24)
          || inferKnowledgeTopic({
            scope: row.scope,
            project: row.project,
            key: row.key,
            tags: row.tags,
            text: row.text,
          }),
        text: String(row.text ?? '').trim().slice(0, 300),
        tags: Array.isArray(row.tags) ? row.tags.map(String).slice(0, 8) : [],
        aliases: Array.isArray(row.aliases) ? row.aliases.map(String).slice(0, 5) : [],
        confidence: clamp(Number(row.confidence ?? 0.2), 0, 1),
        evidenceCount: Math.max(0, Number(row.evidence_count ?? row.evidenceCount ?? 0)),
        sourceType: String(row.source_type ?? row.sourceType ?? 'event'),
        sourceEventId: row.source_event_id ?? row.sourceEventId ?? null,
        derivedFrom: Array.isArray(row.derived_from ?? row.derivedFrom)
          ? (row.derived_from ?? row.derivedFrom).map(String).filter(Boolean)
          : [],
        derivedFromEventIds: Array.isArray(row.derived_from_event_ids ?? row.derivedFromEventIds)
          ? (row.derived_from_event_ids ?? row.derivedFromEventIds).map(String).filter(Boolean)
          : ((row.source_event_id ?? row.sourceEventId)
            ? [row.source_event_id ?? row.sourceEventId]
            : []),
        evidence: Array.isArray(row.evidence) ? row.evidence : [],
        firstSeenAt: row.first_seen_at ?? row.firstSeenAt ?? null,
        lastSeenAt: row.last_seen_at ?? row.lastSeenAt ?? null,
        status: ['active', 'stale', 'dormant', 'archived', 'orphaned', 'superseded'].includes(row.status)
          ? row.status
          : 'active',
        supersedes: Array.isArray(row.supersedes) ? row.supersedes.map(String).slice(0, 20) : [],
        supersededBy: row.superseded_by ?? row.supersededBy ?? null,
        useCount: Math.max(0, Number(row.use_count ?? row.useCount ?? prior?.useCount ?? 0)),
        lastUsedAt: row.last_used_at ?? row.lastUsedAt ?? prior?.lastUsedAt ?? null,
        stabilityDays: Math.max(1, Number(row.stability_days ?? row.stabilityDays
          ?? knowledgeStabilityDays({ kind: row.kind, evidence: row.evidence }))),
        decayPolicy: ['none', 'slow', 'normal'].includes(row.decay_policy ?? row.decayPolicy)
          ? (row.decay_policy ?? row.decayPolicy)
          : (['rule', 'decision'].includes(row.kind) ? 'none' : 'slow'),
        revision: Math.max(1, Number(row.revision ?? 1)),
      });
    }
    for (const record of byId.values()) {
      if (!KNOWLEDGE_KINDS.includes(record.kind)) {
        record.kind = inferKnowledgeKind(record.text, record.scope);
      }
      if (['rule', 'decision'].includes(record.kind)) {
        record.decayPolicy = 'none';
      } else if (!['none', 'slow', 'normal'].includes(record.decayPolicy)) {
        record.decayPolicy = 'slow';
      }
      // Stability is deterministic from kind + evidence + useCount. Recompute
      // after the kind migration so old rows do not keep a fact-sized half-life
      // after being recognized as a project rule.
      record.stabilityDays = knowledgeStabilityDays(record);
    }
    if (byId.size > 0) this.state.knowledge = [...byId.values()];
  }

  /**
   * Forgetting propagates upward: if every source memory of a knowledge row
   * is gone, the conclusion loses its evidence and becomes stale. Zero-event
   * knowledge has no memory row (it points at log ids instead), so it is not
   * affected by this check.
   */
  #refreshKnowledgeStatus(now = Date.now()) {
    const memoryIds = new Set((this.state.memories ?? []).map((memory) => memory.id));
    const personIds = new Set(Object.keys(this.state.persons ?? {}));
    const close = (record, status, reason) => {
      record.status = status;
      record.statusChangedAt = iso(now);
      this.store.appendKnowledge?.({
        op: 'archive',
        knowledge_id: record.id,
        status,
        reason,
        last_seen_at: record.lastSeenAt ?? null,
        status_changed_at: record.statusChangedAt,
      });
    };
    for (const record of this.state.knowledge ?? []) {
      if (!record || record.status !== 'active') continue;
      // A person card is an independent object. Archiving it must not delete
      // knowledge; only a truly missing owner turns the fact into an orphan.
      if (record.scope === 'person' && !personIds.has(record.personId)) {
        close(record, 'orphaned', 'owner-card-gone');
        continue;
      }
      if (Array.isArray(record.derivedFrom) && record.derivedFrom.length > 0
        && !record.derivedFrom.some((id) => memoryIds.has(id))) {
        close(record, 'stale', 'source-memory-gone');
        continue;
      }
      if (record.decayPolicy === 'none') continue;
      const last = Date.parse(record.lastSeenAt ?? record.firstSeenAt ?? '');
      const ageDays = Number.isFinite(last) ? Math.max(0, (now - last) / 86_400_000) : 0;
      if (ageDays > 30 && effectiveKnowledgeConfidence(record, now) < 0.12) {
        close(record, 'dormant', 'time-decay');
      }
    }
  }

  #knowledgeKey({ scope, personId, project, key, text }) {
    const explicit = String(key ?? '').trim();
    if (explicit) return explicit.slice(0, 120);
    const normalized = String(text ?? '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .replace(/[，。！？、；：""''（）()【】\[\]]/g, '')
      .trim();
    return `auto:${fingerprintOf(`${scope}:${personId ?? ''}:${project ?? ''}:${normalized}`)}`;
  }

  #knowledgeConfidence(evidence) {
    const list = Array.isArray(evidence) ? evidence : [];
    const strong = list.filter((item) => Number(item?.weight ?? 0) >= 1).length;
    const weak = Math.max(0, list.length - strong);
    if (strong === 0) return Number(Math.min(0.45, 0.2 + Math.max(0, weak - 1) * 0.05).toFixed(3));
    return Number(Math.min(0.95, 0.55 + (strong - 1) * 0.12 + weak * 0.02).toFixed(3));
  }

  /**
   * Add or reinforce one durable fact. This never changes affinity: knowledge
   * is a derived index over evidence, not another source of points.
   */
  learnKnowledge({
    personId = null,
    text,
    scope = 'person',
    project = null,
    key = null,
    kind = null,
    topic = null,
    tags = [],
    sourceType = 'event',
    sourceEventId = null,
    sourceMemoryId = null,
    weight = null,
    now = Date.now(),
  } = {}) {
    const clean = String(text ?? '').trim().slice(0, 300);
    if (clean.length === 0) throw new Error('learnKnowledge requires a non-empty text');
    const normalizedScope = ['project', 'person', 'general'].includes(scope) ? scope : 'person';
    let owner = null;
    let projectKey = null;
    if (normalizedScope === 'person') {
      owner = this.getPerson(personId || this.options.defaultPerson);
      if (!owner) throw new Error(`unknown person: ${personId || this.options.defaultPerson}`);
    } else if (normalizedScope === 'project') {
      projectKey = String(project ?? '').trim().slice(0, 40) || 'general';
    }
    const explicitWeight = weight === null || weight === undefined ? null : Number(weight);
    const weak = sourceType === 'zero' || sourceType === 'background'
      || (Number.isFinite(explicitWeight) && explicitWeight <= 0.3);
    const evidenceWeight = weak ? 0.3 : 1;
    const evidenceKey = sourceEventId
      ? `event:${sourceEventId}`
      : sourceMemoryId
        ? `mem:${sourceMemoryId}`
        : `manual:${fingerprintOf(`${clean}:${now}`)}`;
    const evidence = {
      key: evidenceKey,
      eventId: sourceEventId ?? null,
      memoryId: sourceMemoryId ?? null,
      at: iso(now),
      weight: evidenceWeight,
    };
    const normalizedKind = KNOWLEDGE_KINDS.includes(kind)
      ? kind
      : inferKnowledgeKind(clean, normalizedScope);
    const normalizedTopic = String(topic ?? '').trim().slice(0, 24)
      || inferKnowledgeTopic({
        scope: normalizedScope,
        project: projectKey,
        key,
        tags,
        text: clean,
      });
    const knowledgeKey = this.#knowledgeKey({
      scope: normalizedScope,
      personId: owner?.id ?? null,
      project: projectKey,
      key,
      text: clean,
    });
    let existing = this.state.knowledge.find((item) => item.key === knowledgeKey
      && item.status !== 'superseded'
      && item.status !== 'orphaned');
    // Without a stable key, merge a close paraphrase so the same conclusion
    // does not accumulate as five near-identical rows.
    if (!existing && !String(key ?? '').trim()) {
      existing = this.state.knowledge.find((item) => item.status === 'active'
        && item.scope === normalizedScope
        && (item.personId ?? null) === (owner?.id ?? null)
        && (item.project ?? null) === (projectKey ?? null)
        && item.kind === normalizedKind
        && item.topic === normalizedTopic
        && similarKnowledgeText(item.text, clean));
    }
    const corrected = Boolean(existing) && (String(key ?? '').trim()
      ? normalizeText(existing.text) !== normalizeText(clean)
      : !similarKnowledgeText(existing.text, clean));
    const mergedEvidence = [...(existing?.evidence ?? [])];
    if (!mergedEvidence.some((item) => item.key === evidence.key)) mergedEvidence.push(evidence);
    const derivedFrom = [...new Set([
      ...(existing?.derivedFrom ?? []),
      ...(sourceMemoryId ? [sourceMemoryId] : []),
    ])];
    const derivedFromEventIds = [...new Set([
      ...(existing?.derivedFromEventIds ?? []),
      ...(sourceEventId ? [sourceEventId] : []),
    ])];
    const id = corrected || !existing
      ? `kb_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      : existing.id;
    const mergedTags = [...new Set([
      ...(existing?.tags ?? []),
      ...(Array.isArray(tags) ? tags : []),
    ].map((tag) => String(tag).trim()).filter(Boolean))].slice(0, 8);
    const mergedKind = KNOWLEDGE_KINDS.includes(kind)
      ? kind
      : (existing?.kind && existing.kind !== 'other' ? existing.kind : normalizedKind);
    const mergedTopic = String(topic ?? '').trim().slice(0, 24)
      || existing?.topic
      || normalizedTopic;
    const record = {
      id,
      scope: normalizedScope,
      personId: owner?.id ?? null,
      project: projectKey,
      key: knowledgeKey,
      kind: mergedKind,
      topic: mergedTopic,
      text: corrected || !existing ? clean : existing.text,
      tags: mergedTags,
      aliases: [...new Set([
        ...(existing?.aliases ?? []),
        ...(existing && existing.text !== clean ? [clean] : []),
      ])].slice(0, 5),
      confidence: this.#knowledgeConfidence(mergedEvidence),
      evidenceCount: mergedEvidence.length,
      sourceType: weak ? 'zero' : 'event',
      sourceEventId: sourceEventId ?? existing?.sourceEventId ?? null,
      derivedFrom,
      derivedFromEventIds,
      evidence: mergedEvidence,
      firstSeenAt: existing?.firstSeenAt ?? iso(now),
      lastSeenAt: iso(now),
      status: 'active',
      supersededBy: null,
      supersedes: [...new Set([
        ...(existing?.supersedes ?? []),
        ...(corrected ? [existing.id] : []),
      ])],
      useCount: Number(existing?.useCount ?? 0),
      lastUsedAt: existing?.lastUsedAt ?? null,
      revision: Number(existing?.revision ?? 0) + 1,
    };
    record.stabilityDays = knowledgeStabilityDays(record);
    record.decayPolicy = ['rule', 'decision'].includes(record.kind) ? 'none' : 'slow';
    if (corrected) {
      existing.status = 'superseded';
      existing.supersededBy = record.id;
      this.store.appendKnowledge?.({
        op: 'supersede',
        knowledge_id: existing.id,
        status: 'superseded',
        superseded_by: record.id,
        reason: 'text-changed',
        last_seen_at: iso(now),
      });
    }
    if (existing && !corrected) {
      const index = this.state.knowledge.indexOf(existing);
      this.state.knowledge[index] = record;
    } else {
      this.state.knowledge.push(record);
    }
    this.store.appendKnowledge?.({
      op: 'upsert',
      knowledge_id: record.id,
      source_event_id: record.sourceEventId,
      person_id: record.personId,
      scope: record.scope,
      project: record.project,
      key: record.key,
      kind: record.kind,
      topic: record.topic,
      text: record.text,
      tags: record.tags,
      aliases: record.aliases,
      confidence: record.confidence,
      evidence_count: record.evidenceCount,
      source_type: record.sourceType,
      derived_from: record.derivedFrom,
      derived_from_event_ids: record.derivedFromEventIds,
      evidence: record.evidence,
      first_seen_at: record.firstSeenAt,
      last_seen_at: record.lastSeenAt,
      status: record.status,
      supersedes: record.supersedes,
      stability_days: record.stabilityDays,
      decay_policy: record.decayPolicy,
      use_count: record.useCount,
      last_used_at: record.lastUsedAt,
      revision: record.revision,
    });
    this.save();
    return this.#knowledgeView(record, now);
  }

  #knowledgeView(record, now = Date.now()) {
    return {
      knowledgeId: record.id,
      scope: record.scope,
      layer: record.scope === 'person' ? 'person' : 'global',
      personId: record.personId,
      ownerState: record.scope === 'person'
        ? (this.getPerson(record.personId)?.state ?? 'orphaned')
        : null,
      project: record.project,
      kind: record.kind ?? 'other',
      topic: record.topic ?? '未分类',
      text: record.text,
      tags: record.tags,
      aliases: record.aliases ?? [],
      confidence: record.confidence,
      effectiveConfidence: effectiveKnowledgeConfidence(record, now),
      stabilityDays: record.stabilityDays ?? knowledgeStabilityDays(record),
      decayPolicy: record.decayPolicy ?? 'slow',
      useCount: Number(record.useCount ?? 0),
      lastUsedAt: record.lastUsedAt ?? null,
      evidenceCount: record.evidenceCount,
      weakEvidence: record.sourceType === 'zero',
      sourceEventId: record.sourceEventId,
      derivedFrom: record.derivedFrom,
      derivedFromEventIds: record.derivedFromEventIds ?? [],
      firstSeenAt: record.firstSeenAt,
      lastSeenAt: record.lastSeenAt,
      status: record.status,
      supersedes: record.supersedes ?? [],
      supersededBy: record.supersededBy ?? null,
    };
  }

  /**
   * Project view / person-related conclusions. Both are views over the same
   * rows; the person card itself (id/origin, affinity, priority, state,
   * energy, mood) lives in state.persons and is deliberately not created or
   * mutated here. Person cognition/portrait is not implemented in this layer.
   */
  knowledgeList({
    scope = null,
    personId = null,
    project = null,
    kind = null,
    topic = null,
    query = '',
    limit = 5,
    includeDormant = false,
    now = Date.now(),
  } = {}) {
    this.#refreshKnowledgeStatus(now);
    const owner = personId ? this.getPerson(personId) : null;
    const personKey = owner?.id ?? personId;
    const wantedScope = ['project', 'person', 'general'].includes(scope) ? scope : null;
    const wantedKind = KNOWLEDGE_KINDS.includes(kind) ? kind : null;
    const cleanQuery = String(query ?? '').trim();
    const capped = clamp(Number(limit ?? 5), 1, 20);
    const rows = (this.state.knowledge ?? [])
      .filter((item) => item && (item.status === 'active' || (includeDormant && item.status === 'dormant')))
      .filter((item) => !wantedScope || item.scope === wantedScope)
      .filter((item) => !wantedKind || item.kind === wantedKind)
      .filter((item) => !topic || item.topic === topic)
      .filter((item) => !project || item.project === project)
      .filter((item) => {
        if (!personKey) return true;
        if (item.scope === 'person') return item.personId === personKey;
        return item.scope === 'general' || item.scope === 'project';
      })
      .map((item) => {
        const haystack = `${item.text} ${item.kind ?? ''} ${item.topic ?? ''} ${(item.tags ?? []).join(' ')}`;
        const relevance = cleanQuery ? relevanceOf(cleanQuery, haystack) : 0.5;
        const ageDays = Math.max(0, (now - Date.parse(item.lastSeenAt ?? item.firstSeenAt ?? '')) / 86_400_000);
        const recency = 1 / (1 + ageDays / 30);
        const effective = effectiveKnowledgeConfidence(item, now);
        return {
          record: item,
          relevance,
          score: effective * 0.7 + relevance * 0.25 + recency * 0.05,
        };
      })
      .filter((item) => !cleanQuery || item.relevance >= 0.03)
      .sort((a, b) => b.score - a.score || String(b.record.lastSeenAt).localeCompare(String(a.record.lastSeenAt)))
      .slice(0, capped);
    return rows.map((item) => ({
      ...this.#knowledgeView(item.record, now),
      relevance: Number(item.relevance.toFixed(3)),
      score: Number(item.score.toFixed(3)),
    }));
  }

  /**
   * Group the same rows by scope/kind/topic for the "同类知识怎么用" view.
   * There is no second table: groups are only a projection of knowledgeList.
   */
  knowledgeGroups({ personId = null, scope = null, project = null, includeDormant = false, now = Date.now() } = {}) {
    const rows = this.knowledgeList({
      personId,
      scope,
      project,
      limit: 20,
      includeDormant,
      now,
    });
    const groups = new Map();
    for (const row of rows) {
      const key = `${row.scope}:${row.kind}:${row.topic}`;
      if (!groups.has(key)) {
        groups.set(key, {
          scope: row.scope,
          kind: row.kind,
          topic: row.topic,
          count: 0,
          items: [],
        });
      }
      const group = groups.get(key);
      group.count += 1;
      group.items.push(row);
    }
    return [...groups.values()].sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic));
  }

  worklog({ project = null, query = '', limit = 5 } = {}) {
    return this.knowledgeList({ scope: 'project', project, query, limit });
  }

  #knowledgeCounts() {
    const rows = this.state.knowledge ?? [];
    const counts = {
      total: 0, project: 0, person: 0, general: 0, weak: 0,
      stale: 0, dormant: 0, orphaned: 0, superseded: 0,
      byKind: Object.fromEntries(KNOWLEDGE_KINDS.map((kind) => [kind, 0])),
    };
    for (const item of rows) {
      if (!item) continue;
      if (['stale', 'dormant', 'orphaned', 'superseded'].includes(item.status)) {
        counts[item.status] += 1;
        continue;
      }
      if (item.status !== 'active') continue;
      counts.total += 1;
      if (item.scope === 'project') counts.project += 1;
      else if (item.scope === 'general') counts.general += 1;
      else counts.person += 1;
      const kind = KNOWLEDGE_KINDS.includes(item.kind) ? item.kind : 'other';
      counts.byKind[kind] = (counts.byKind[kind] ?? 0) + 1;
      if (item.sourceType === 'zero' || Number(item.confidence ?? 0) <= 0.45) counts.weak += 1;
    }
    return counts;
  }

  verifyIntegrity() {
    const log = this.store.verifyLog?.() ?? { ok: true, lines: 0, hashed: 0, legacy: 0, brokenAt: null };
    const entries = this.store.tailLog?.(50_000) ?? [];
    // compressedLogIds historically stored either an event log_id or an
    // event_fingerprint; accept both, otherwise every old row looks missing.
    const pointers = new Set();
    for (const entry of entries) {
      if (entry?.log_id) pointers.add(entry.log_id);
      if (entry?.event_fingerprint) pointers.add(entry.event_fingerprint);
    }
    const firstHashedAt = entries
      .filter((entry) => typeof entry?.hash === 'string')
      .map((entry) => Date.parse(entry.timestamp ?? ''))
      .filter(Number.isFinite)
      .sort((a, b) => a - b)[0] ?? null;
    const missingPointers = [];
    for (const memory of this.state.memories) {
      // A migrated source row is an audit alias; its pointers are now owned by
      // the substantive row. Counting both would double every legacy gap.
      if (memory.memoryStatus === 'migrated') continue;
      for (const pointer of memory.compressedLogIds ?? []) {
        if (!pointer || pointers.has(pointer)) continue;
        const created = Date.parse(memory.createdAt ?? '');
        // Old rows predate the hash chain and the log merge; their pointers
        // cannot be resolved anymore. Keep them visible, but do not report
        // them as active corruption of a chain that was never there.
        const legacy = Number.isFinite(created)
          && (!Number.isFinite(firstHashedAt) || created < firstHashedAt);
        missingPointers.push({ memoryId: memory.id, pointer, legacy });
      }
    }
    const activeMissing = missingPointers.filter((item) => !item.legacy);
    return {
      ...log,
      pointersOk: activeMissing.length === 0,
      pointerGaps: missingPointers.length,
      legacyPointerGaps: missingPointers.length - activeMissing.length,
      missingPointers: missingPointers.slice(0, 20),
    };
  }

  /** Compact, non-mutating status for a person. */
  status(personId, now = Date.now()) {
    this.#touchTime(now);
    this.#refreshKnowledgeStatus(now);
    const person = this.getPerson(personId);
    if (!person) {
      return {
        personId: String(personId || this.options.defaultPerson || 'user'),
        known: false,
        state: 'unknown',
        totalAffinity: 0,
        affinityEvent: 0,
        affinityBackground: 0,
        maxAffinity: this.options.affinityMax,
        tier: attitudeOf(0, this.options.affinityMax),
        memories: 0,
        sideMemories: 0,
        testimonies: 0,
        cognitions: 0,
        selfCount: this.options.selfProfileEnabled === false ? 0 : this.selfView({ now }).count,
        memos: 0,
        memoCounts: { total: 0, active: 0, expired: 0, done: 0, cancelled: 0, global: 0, person: 0 },
        counts: { positive: 0, negative: 0, background: 0 },
        knowledge: this.#knowledgeCounts(),
        priority: 0,
        priorityCap: priorityCapOf(0, this.options),
        prioritySide: 'unknown',
        zeroStreak: 0,
        todayGreetingCount: 0,
        dailyGreetingQuota: Number(this.options.dailyGreetingQuota),
        todayZeroCount: 0,
        dailyZeroQuota: Number(this.options.dailyZeroQuota),
        todayFallbackCount: 0,
        fallbackDailyQuota: Number(this.options.fallbackDailyQuota),
        backgroundGainToday: 0,
        backgroundGainCap: Math.max(0, Number(this.options.dailyBackgroundGainCap) || 0),
        eventCount: 0,
        updatedAt: null,
        note: '记忆库里没有这个人；不要编造，直接说不认识/不记得。',
      };
    }
    if (this.#applyPersonDecay(person, now)) this.save();
    this.#settleMood(now, person);
    const memories = this.state.memories.filter((memory) => memory.personId === person.id
      && memory.memoryStatus !== 'draft'
      && memory.memoryStatus !== 'migrated');
    const counts = { positive: 0, negative: 0, background: 0 };
    const emotionCounts = {};
    let latest = null;
    for (const memory of memories) {
      const kind = memory.sourceType === 'background' || memory.delta === 0
        ? 'background'
        : memory.delta > 0 ? 'positive' : 'negative';
      counts[kind] += 1;
      for (const tag of memory.emotionTags ?? []) {
        emotionCounts[tag] = (emotionCounts[tag] ?? 0) + 1;
      }
      if (!latest || Date.parse(memory.createdAt) > Date.parse(latest)) latest = memory.createdAt;
    }
    const streak = this.state.streaks[person.id];
    const today = this.#localDateKey(now);
    const daily = this.state.daily[person.id];
    const todayCounts = daily?.date === today && daily.counts ? daily.counts : { greeting: 0, zero: 0, fallback: 0 };
    const todayMemoryCount = memories.filter((memory) => {
      const created = Date.parse(memory.createdAt ?? '');
      return Number.isFinite(created) && this.#localDateKey(created) === today;
    }).length;
    const backgroundGainToday = Number(this.state.time?.dailyZeroGain?.[person.id] ?? 0);
    const backgroundGainCap = Math.max(0, Number(this.options.dailyBackgroundGainCap) || 0);
    const greetingCycle = this.#greetingCycle(person.id, now);
    const { priority, cap, side } = this.#personPriority(person, now);
    person.priority = priority;
    const moodState = this.#moodState(person);
    const moodEpisode = moodState.episode;
    const v2 = this.options.emotionV2Enabled ? this.#v2Status(person, now) : null;
    const memoryClarity = this.#memoryClarity(person, now);
    const contactAt = this.#contactTimeOf(person);
    const idleDays = contactAt ? Math.max(0, (now - contactAt) / 86_400_000) : null;
    const round1 = (value) => Number((Number(value) || 0).toFixed(1));
    return {
      personId: person.id,
      known: true,
      displayName: person.displayName ?? null,
      relation: person.relation ?? null,
      cardKind: person.cardKind ?? null,
      branch: person.branch ?? null,
      notes: person.notes ?? null,
      affinityTarget: person.affinityTarget !== false,
      createdAt: person.createdAt ?? null,
      state: person.state,
      origin: person.origin ?? 'direct',
      totalAffinity: round1(person.total),
      currentAffinity: round1(person.total + Number(person.tempAffinity ?? 0)),
      tempAffinity: round1(person.tempAffinity ?? 0),
      affinityEvent: round1(person.affinityEvent ?? person.total ?? 0),
      affinityBackground: round1(person.affinityBackground ?? 0),
      priority: round1(priority),
      priorityCap: cap,
      prioritySide: side,
      minAffinity: this.options.affinityMin,
      maxAffinity: this.options.affinityMax,
      tier: attitudeOf(person.total + Number(person.tempAffinity ?? 0), this.options.affinityMax),
      memories: memories.length,
      sideMemories: this.sideMemoryCount(person.id),
      testimonies: this.testimonyCount(now),
      cognitions: this.cognitionCount(person.id),
      selfCount: this.options.selfProfileEnabled === false ? 0 : this.selfView({ now }).count,
      memos: this.memoCounts(person.id, now).total,
      memoCounts: this.memoCounts(person.id, now),
      calendar: this.#calendarSummary(person.id, now),
      knowledge: this.#knowledgeCounts(),
      integrity: this.integrity ? {
        ok: Boolean(this.integrity.ok),
        pointersOk: Boolean(this.integrity.pointersOk),
        lines: Number(this.integrity.lines ?? 0),
        hashed: Number(this.integrity.hashed ?? 0),
        legacy: Number(this.integrity.legacy ?? 0),
        pointerGaps: Number(this.integrity.pointerGaps ?? 0),
        legacyPointerGaps: Number(this.integrity.legacyPointerGaps ?? 0),
        brokenAt: this.integrity.brokenAt ?? null,
        checkedAt: this.integrityCheckedAt ?? null,
      } : null,
      todayMemoryCount,
      backgroundGainToday: round1(backgroundGainToday),
      backgroundGainCap,
      backgroundScale: Number(this.options.backgroundScale ?? 0.5),
      backgroundSettlement: 'weekly',
      counts,
      emotionCounts,
      judgeCounts: person.judgeCounts ?? { local: 0, fallback: 0, model: 0 },
      learnedZeroCount: this.state.learnedZero.length,
      mood: this.#effectiveMoodFor(person, now),
      moodGlobal: this.#effectiveMoodFor(person, now),
      moodLabel: this.#moodProfile(person, now).label,
      moodParticipant: Boolean(moodEpisode?.participants?.[person.id]),
      moodNonParticipantFactor: Number(this.options.moodNonParticipantFactor),
      moodPeak: Number(moodEpisode?.peakAbs ?? 0),
      moodFixed: this.#moodFixedFor(person),
      moodTags: moodEpisode?.tags ?? [],
      moodStartedAt: moodEpisode?.startedAt ?? null,
      energy: Math.round(this.#touchEnergy(person, now, false)),
      energyMax: this.#energyCap(person, now),
      energyLow: this.#touchEnergy(person, now, false) < (Number(this.options.energyLowThreshold) || 30),
      pendingReview: this.reviews?.length ? { text: this.reviews[0].text, at: iso(this.reviews[0].at) } : null,
      pendingReviews: (this.reviews ?? []).map((review) => ({ text: review.text, at: iso(review.at) })),
      latestMemoryAt: latest,
      zeroStreak: streak?.count ?? 0,
      zeroStreakStartedAt: streak?.start ?? null,
      pendingZeroCount: this.#pendingZeroCount(person.id),
      pendingRecallCount: this.#pendingRecallCount(person.id),
      todayGreetingCount: Number(greetingCycle.count ?? 0),
      greetingResetAt: greetingCycle.blockedUntil ?? null,
      dailyGreetingQuota: Number(this.options.dailyGreetingQuota),
      todayZeroCount: todayCounts.zero ?? 0,
      todayZeroTotal: (todayCounts.zero ?? 0) + (todayCounts.fallback ?? 0),
      todayLocalZeroCount: todayCounts.zero ?? 0,
      todaySkippedCount: todayCounts.skipped ?? 0,
      dailyZeroQuota: Number(this.options.dailyZeroQuota),
      todayFallbackCount: todayCounts.fallback ?? 0,
      fallbackDailyQuota: Number(this.options.fallbackDailyQuota),
      zeroCooldownMinutes: Number(this.options.zeroCooldownMinutes),
      eventCount: person.eventCount,
      updatedAt: person.updatedAt,
      archivedAt: person.archivedAt ?? null,
      cyberIdleDays: person.cyberIdleDays ?? null,
      cyberVitality: person.cyberVitality ?? null,
      cyberHalfLifeDays: person.cyberHalfLifeDays ?? null,
      idleDays: idleDays == null ? null : Number(idleDays.toFixed(2)),
      memoryClarity: Number(memoryClarity.toFixed(3)),
      catchphrases: this.catchphraseList(person.id, { now }).slice(0, 6),
      clusters: this.clusterEvents(person.id, { now }).slice(0, 4),
      time: {
        logicalDayStart: this.state.time?.logicalDayStart ?? null,
        lastInteractionAt: this.state.time?.lastInteractionAt ?? null,
        lastSettledDay: this.state.time?.lastSettledDay ?? null,
      },
      ...(v2 ?? {}),
    };
  }

  /**
   * Recent audit rows for one person. The log is append-only and shared by all
   * persons in a session, so never return its raw tail to a per-person UI.
   */
  tailLog(personId, count = 500) {
    const id = String(personId || this.options.defaultPerson || 'user').trim() || 'user';
    const limit = Math.max(1, Number(count) || 500);
    const rows = this.store.tailLog?.(Math.max(limit * 10, 2000)) ?? [];
    return rows
      .filter((row) => String(row?.person_id ?? row?.personId ?? '') === id)
      .slice(-limit);
  }

  /** All known persons, positive side first, then the independent negative side. */
  persons() {
    return Object.values(this.state.persons)
      .map((person) => {
        const priority = this.#personPriority(person);
        return {
          personId: person.id,
          displayName: person.displayName ?? null,
          relation: person.relation ?? null,
          cardKind: person.cardKind ?? null,
          affinityTarget: person.affinityTarget !== false,
          state: person.state ?? 'active',
          origin: person.origin ?? 'direct',
          totalAffinity: person.total,
          currentAffinity: Number((Number(person.total) + Number(person.tempAffinity ?? 0)).toFixed(1)),
          affinityEvent: Number(person.affinityEvent ?? person.total ?? 0),
          affinityBackground: Number(person.affinityBackground ?? 0),
          priority: priority.priority,
          priorityCap: priority.cap,
          prioritySide: priority.side,
          tier: attitudeOf(person.total + Number(person.tempAffinity ?? 0), this.options.affinityMax),
          eventCount: person.eventCount,
          updatedAt: person.updatedAt,
        };
      })
      .sort((a, b) => (a.state === 'archived' ? 1 : 0) - (b.state === 'archived' ? 1 : 0)
        || (a.prioritySide === 'positive' ? 0 : 1) - (b.prioritySide === 'positive' ? 0 : 1)
        || b.priority - a.priority
        || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  // ---------------------------------------------------------------------
  // Memo layer and object profile view
  // ---------------------------------------------------------------------
  //
  // Memo rows live in state.memos, not in memories or knowledge. They are
  // intentionally cheap: lifecycle changes write a delta=0 audit row to the
  // same event log as ordinary events, but they never enter pendingZero,
  // affinity totals, or the ordinary recall budget.

  #memoState() {
    if (!Array.isArray(this.state.memos)) this.state.memos = [];
    return this.state.memos;
  }

  #memoLog(memo, action, now = Date.now(), contextPersonId = null) {
    const personId = memo.scope === 'person'
      ? memo.personId
      : (contextPersonId || memo.personId || this.options.defaultPerson);
    const person = personId ? this.getPerson(personId) : null;
    const total = Number(person?.total ?? 0);
    const labels = {
      created: '建立',
      updated: '改期或修改',
      completed: '完成',
      cancelled: '取消',
      expired: '过期',
      reminded: '提醒',
    };
    try {
      this.store.appendLog({
        log_id: `log_memo_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        timestamp: iso(now),
        person_id: personId ?? null,
        source_type: 'memo',
        memory_type: 'memo_event',
        memo_id: memo.id,
        memo_scope: memo.scope,
        memo_status: memo.status,
        event_summary: `备忘录${labels[action] ?? action}：${String(memo.text ?? '').slice(0, 80)}`,
        delta: 0,
        effective_delta: 0,
        affinity_discount: 1,
        delta_reason: '备忘录零事件',
        judge_source: 'memo_lifecycle',
        is_continuous: false,
        saturation_applied: false,
        total_affinity_before: total,
        total_affinity_after: total,
        valence: 'neutral',
        memory_priority: 0,
        session_id: null,
        message_seq: null,
        message_id: null,
      });
    } catch (error) {
      this.logger?.warn?.(`affinity-memory: memo audit write failed: ${error?.message ?? error}`);
    }
  }

  #refreshMemoStatus(now = Date.now(), { save = true } = {}) {
    let changed = false;
    for (const memo of this.#memoState()) {
      if (!memo || memo.status !== 'active' || !memo.dueAt) continue;
      const due = Date.parse(memo.dueAt);
      if (!Number.isFinite(due) || due > now) continue;
      memo.status = 'expired';
      memo.expiredAt = iso(now);
      memo.updatedAt = iso(now);
      this.#memoLog(memo, 'expired', now);
      changed = true;
    }
    if (changed && save) this.save();
    return changed;
  }

  #memoView(memo, now = Date.now()) {
    const score = memoScore(memo, now);
    return {
      memoId: memo.id,
      scope: memo.scope,
      layer: memo.scope === 'person' ? '对象' : '全局',
      personId: memo.personId ?? null,
      text: memo.text,
      memoKind: memo.memoKind ?? 'reminder',
      kindLabel: memoKindLabel(memo.memoKind),
      importance: Math.max(1, Math.min(5, Number(memo.importance) || 3)),
      dueAt: memo.dueAt ?? null,
      dueLabel: memoDueLabel(memo.dueAt, now),
      status: memo.status,
      statusLabel: memoStatusLabel(memo.status),
      sourceType: memo.sourceType ?? 'manual',
      sourceId: memo.sourceId ?? null,
      tags: Array.isArray(memo.tags) ? memo.tags : [],
      createdAt: memo.createdAt ?? null,
      updatedAt: memo.updatedAt ?? null,
      completedAt: memo.completedAt ?? null,
      lastRemindedAt: memo.lastRemindedAt ?? null,
      remindCount: Number(memo.remindCount ?? 0),
      score: Number.isFinite(score) ? Number(score.toFixed(2)) : null,
    };
  }

  #memoAccessible(memo, personId) {
    if (!memo) return false;
    if (memo.scope === 'global') return true;
    return memo.scope === 'person' && memo.personId === personId;
  }

  listMemos({ personId, includeDone = true, scope = null, now = Date.now() } = {}) {
    const person = this.getPerson(personId);
    const id = person?.id ?? String(personId || this.options.defaultPerson || 'user');
    this.#refreshMemoStatus(now, { save: true });
    return this.#memoState()
      .filter((memo) => this.#memoAccessible(memo, id))
      .filter((memo) => includeDone || (memo.status !== 'done' && memo.status !== 'cancelled'))
      .filter((memo) => !scope || memo.scope === scope)
      .sort((a, b) => {
        const scoreA = memoScore(a, now);
        const scoreB = memoScore(b, now);
        return scoreB - scoreA || Date.parse(b.updatedAt ?? '') - Date.parse(a.updatedAt ?? '');
      })
      .map((memo) => this.#memoView(memo, now));
  }

  memoCounts(personId, now = Date.now()) {
    const person = this.getPerson(personId);
    const id = person?.id ?? String(personId || this.options.defaultPerson || 'user');
    this.#refreshMemoStatus(now, { save: true });
    const counts = { total: 0, active: 0, expired: 0, done: 0, cancelled: 0, global: 0, person: 0 };
    for (const memo of this.#memoState()) {
      if (!this.#memoAccessible(memo, id)) continue;
      counts.total += 1;
      counts[memo.status] = (counts[memo.status] ?? 0) + 1;
      counts[memo.scope] = (counts[memo.scope] ?? 0) + 1;
    }
    return counts;
  }

  addMemo({
    personId,
    text,
    scope = 'person',
    sourceKnowledgeId = null,
    importance = 3,
    dueAt = null,
    tags = [],
    memoKind = 'reminder',
    now = Date.now(),
  } = {}) {
    const cleanText = normalizeMemoText(text);
    if (!cleanText) throw new Error('memo text is required');
    let source = null;
    let resolvedScope = scope === 'global' ? 'global' : 'person';
    let ownerId = personId ? String(personId).trim() : null;
    if (sourceKnowledgeId) {
      source = (this.state.knowledge ?? []).find((item) => item?.id === sourceKnowledgeId);
      if (!source) throw new Error(`knowledge not found: ${sourceKnowledgeId}`);
      resolvedScope = memoScopeOfKnowledge(source);
      if (resolvedScope === 'person') {
        if (!source.personId) throw new Error('person knowledge has no owner');
        ownerId = source.personId;
      }
    }
    if (resolvedScope === 'person') {
      if (!ownerId) throw new Error('person memo requires a person id');
      this.ensurePerson(ownerId, 'direct', now);
    } else {
      ownerId = null;
    }
    const duplicate = this.#memoState().find((memo) => memo
      && memo.scope === resolvedScope
      && (memo.personId ?? null) === (ownerId ?? null)
      && memo.text === cleanText
      && (memo.status === 'active' || memo.status === 'expired'));
    if (duplicate) {
      return { ...this.#memoView(duplicate, now), duplicate: true };
    }
    const due = dueAt ? Date.parse(dueAt) : null;
    if (dueAt && !Number.isFinite(due)) throw new Error('invalid memo due date');
    const kind = MEMO_KINDS.includes(memoKind) ? memoKind : (source?.kind === 'rule' ? 'rule' : 'reminder');
    const memo = {
      id: memoIdFor({ scope: resolvedScope, personId: ownerId, text: cleanText, now }),
      scope: resolvedScope,
      personId: ownerId,
      text: cleanText,
      memoKind: kind,
      importance: Math.max(1, Math.min(5, Math.trunc(Number(importance) || 3))),
      dueAt: Number.isFinite(due) ? iso(due) : null,
      status: 'active',
      sourceType: source ? 'knowledge' : 'manual',
      sourceId: source?.id ?? null,
      tags: Array.isArray(tags) ? tags.map(String).slice(0, 8) : [],
      createdAt: iso(now),
      updatedAt: iso(now),
      completedAt: null,
      expiredAt: null,
      lastRemindedAt: null,
      lastReminderDate: null,
      remindCount: 0,
    };
    this.#memoState().push(memo);
    this.save();
    this.#memoLog(memo, 'created', now, personId);
    return this.#memoView(memo, now);
  }

  updateMemo({
    personId,
    memoId,
    text,
    importance,
    dueAt,
    tags,
    memoKind,
    status,
    now = Date.now(),
  } = {}) {
    const person = this.getPerson(personId);
    const owner = person?.id ?? String(personId || this.options.defaultPerson || 'user');
    const memo = this.#memoState().find((item) => item?.id === memoId && this.#memoAccessible(item, owner));
    if (!memo) throw new Error('memo not found');
    if (text !== undefined) {
      const clean = normalizeMemoText(text);
      if (!clean) throw new Error('memo text is required');
      memo.text = clean;
    }
    if (importance !== undefined) memo.importance = Math.max(1, Math.min(5, Math.trunc(Number(importance) || 3)));
    if (memoKind !== undefined && MEMO_KINDS.includes(memoKind)) memo.memoKind = memoKind;
    if (tags !== undefined) memo.tags = Array.isArray(tags) ? tags.map(String).slice(0, 8) : [];
    if (dueAt !== undefined) {
      if (dueAt === null || dueAt === '') {
        memo.dueAt = null;
      } else {
        const due = Date.parse(dueAt);
        if (!Number.isFinite(due)) throw new Error('invalid memo due date');
        memo.dueAt = iso(due);
      }
      if (memo.status === 'expired') memo.status = 'active';
    }
    if (status !== undefined) {
      if (!['active', 'done', 'cancelled'].includes(status)) throw new Error('invalid memo status');
      memo.status = status;
      memo.completedAt = status === 'done' ? iso(now) : null;
    }
    memo.updatedAt = iso(now);
    this.save();
    const action = status === 'done' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'updated';
    this.#memoLog(memo, action, now, owner);
    return this.#memoView(memo, now);
  }

  completeMemo({ personId, memoId, now = Date.now() } = {}) {
    return this.updateMemo({ personId, memoId, status: 'done', now });
  }

  cancelMemo({ personId, memoId, now = Date.now() } = {}) {
    return this.updateMemo({ personId, memoId, status: 'cancelled', now });
  }

  memoRecall({ personId, min = null, max = null, now = Date.now(), wide = false } = {}) {
    const person = this.getPerson(personId);
    const id = person?.id ?? String(personId || this.options.defaultPerson || 'user');
    this.#refreshMemoStatus(now, { save: true });
    const minimum = Math.max(1, Math.min(4, Number(min ?? this.options.memoRecallMin ?? 3) || 3));
    const maximum = Math.max(minimum, Math.min(6, Number(max ?? this.options.memoRecallMax ?? 4) || 4));
    const candidates = this.#memoState()
      .filter((memo) => this.#memoAccessible(memo, id))
      .filter((memo) => memo.status === 'active' || memo.status === 'expired')
      .sort((a, b) => memoScore(b, now) - memoScore(a, now)
        || Date.parse(b.updatedAt ?? '') - Date.parse(a.updatedAt ?? ''));
    const active = candidates.filter((memo) => memo.status === 'active');
    const expired = candidates.filter((memo) => memo.status === 'expired');
    // 每轮都按整本备忘录的比例出（默认两成，封顶二十条），不再只在新启动
    // 的第一轮宽捞。这样冷门规矩不会因为三四条排前面就一直轮不到。
    let cap = maximum;
    {
      const share = Math.max(0.05, Math.min(1, Number(this.options.memoWideShare ?? 0.2) || 0.2));
      const whole = active.length;
      cap = Math.max(maximum, Math.ceil(whole * share));
      cap = Math.min(cap, Math.max(1, Math.min(30, Math.trunc(Number(this.options.memoWideCap ?? 20) || 20))));
    }
    const selected = active.slice(0, cap);
    if (selected.length < minimum) {
      selected.push(...expired.slice(0, minimum - selected.length));
    }
    return selected.map((memo) => this.#memoView(memo, now));
  }

  /** Log at most one "reminded" audit row per memo per local day. */
  #logMemoReminders(memos, personId, now = Date.now()) {
    if (!Array.isArray(memos) || memos.length === 0) return 0;
    const day = this.#localDateKey(now);
    let changed = 0;
    for (const view of memos) {
      const memo = this.#memoState().find((item) => item?.id === view.memoId);
      if (!memo || memo.lastReminderDate === day) continue;
      memo.lastReminderDate = day;
      memo.lastRemindedAt = iso(now);
      memo.remindCount = Number(memo.remindCount ?? 0) + 1;
      this.#memoLog(memo, 'reminded', now, personId);
      changed += 1;
    }
    if (changed > 0) this.save();
    return changed;
  }

  /** Compact profile aggregated from card, person knowledge, and cognition. */
  profileView(personId, { query = '', now = Date.now(), factLimit = 3, cognitionLimit = 2 } = {}) {
    const person = this.getPerson(personId);
    if (!person) {
      return { known: false, personId: String(personId ?? '') };
    }
    const card = this.getPersonCard(person.id);
    const clarity = this.#memoryClarity(person, now);
    const facts = this.knowledgeList({
      personId: person.id,
      scope: 'person',
      query,
      limit: Math.max(1, Math.round(Math.max(1, Math.min(100, Number(factLimit) || 3)) * (0.55 + 0.45 * clarity))),
      now,
    });
    const cognitions = this.cognitionContext(person.id, {
      query,
      limit: Math.max(1, Math.min(3, Number(cognitionLimit) || 3)),
      now,
    });
    const globalPrinciples = this.knowledgeList({
      scope: 'general',
      kind: 'rule',
      limit: 2,
      now,
    });
    return {
      known: true,
      personId: person.id,
      displayName: card.displayName ?? null,
      relation: card.relation ?? null,
      cardKind: card.cardKind ?? null,
      notes: card.notes ?? null,
      state: card.state,
      affinity: Number(person.total ?? 0),
      memoryClarity: Number(clarity.toFixed(3)),
      updatedAt: person.updatedAt ?? null,
      facts: facts.map((item) => ({
        knowledgeId: item.knowledgeId,
        layer: 'person',
        kind: item.kind,
        topic: item.topic,
        text: item.text,
        confidence: item.confidence,
        updatedAt: item.updatedAt ?? item.lastSeenAt ?? item.firstSeenAt ?? null,
      })),
      cognitions: cognitions.map((item) => ({
        cognitionId: item.id,
        key: item.key,
        kind: item.kind,
        text: item.text,
        confidence: item.confidence,
        coverage: item.coverage,
        evidenceCount: Array.isArray(item.evidence) ? item.evidence.length : 0,
        updatedAt: item.updated_at,
        notFact: true,
        blurred: item.blurred === true,
      })),
      globalPrinciples: globalPrinciples.map((item) => ({
        knowledgeId: item.knowledgeId,
        layer: 'global',
        kind: item.kind,
        text: item.text,
      })),
    };
  }

  /** Small text block; deliberately capped so it does not crowd the turn. */
  profileContext(personId, { query = '', now = Date.now() } = {}) {
    if (this.options.profileContextEnabled === false) return null;
    const profile = this.profileView(personId, { query, now });
    if (!profile.known) return null;
    const name = profile.displayName || profile.personId;
    const relation = profile.relation ? `（${profile.relation}）` : '';
    const factText = profile.facts.slice(0, 2).map((item) => item.text).join('；');
    const cognitionText = profile.cognitions.slice(0, 3)
      .map((item) => `[${Math.round(Number(item.confidence ?? 0) * 100)}%] ${item.text}`)
      .join('；');
    const principleText = profile.globalPrinciples.slice(0, 1).map((item) => item.text).join('；');
    const clarityText = Number(profile.memoryClarity ?? 1) < 0.85
      ? `记忆清晰度：${Math.round(Number(profile.memoryClarity) * 100)}%；久未联系，细节变模糊，回来后会一点一点恢复。`
      : null;
    return [
      '【对象画像·我目前的理解，不是事实；当前对话的明确说法优先】',
      `对象：${name}${relation}${profile.notes ? `；备注：${profile.notes}` : ''}`,
      clarityText,
      factText ? `可复用：${factText}` : null,
      cognitionText ? `我的理解：${cognitionText}` : null,
      principleText ? `全局原则：${principleText}` : null,
    ].filter(Boolean).join('\n');
  }

  memoContextText(memos = this.pendingMemos) {
    if (this.options.memoContextEnabled === false) return null;
    const rows = Array.isArray(memos) ? memos : [];
    if (rows.length === 0) return null;
    // 条数按两成出，但字数得封口：整段太长会挤掉当轮真正要看的话。
    // 超了就从末位开始丢整条，不切半句。
    const budget = Math.max(120, Math.min(6000, Number(this.options.memoContextMaxChars ?? 800) || 800));
    const all = rows.map((memo) => {
      const layer = memo.scope === 'person' ? '对象' : '全局';
      return `- [${layer}·${memo.kindLabel ?? '叮嘱'}][${memo.dueLabel ?? '无截止'}] ${memo.text}`;
    });
    // 超字数时保住末尾：从开头整条丢，留下的是排在后面的那几条。
    let used = 0;
    let start = all.length;
    while (start > 0 && used + all[start - 1].length <= budget) {
      start -= 1;
      used += all[start].length;
    }
    const kept = all.slice(start);
    if (kept.length === 0) kept.push(all[0]);
    return [
      '【本轮备忘录·强制召回】',
      ...kept,
      '备忘录只是背景提醒；当前对话里的明确要求优先，冲突时以当前要求为准。',
    ].join('\n');
  }

  /** The small runtime-context block injected on every step. */
  pendingZeroContext(personId, limit = 6) {
    const person = this.getPerson(personId);
    if (!person) return '';
    const entries = this.#pendingZeroFor(person.id);
    if (entries.length === 0) return '';
    const recent = entries.slice(-Math.max(1, Math.min(12, Number(limit) || 6))).reverse();
    const lines = recent.map((entry) => {
      const at = String(entry.at ?? '').slice(5, 16).replace('T', ' ');
      const summary = String(entry.summary ?? '').replace(/\s+/g, ' ').slice(0, 140);
      return `- ${at} ${summary}`;
    });
    return [
      `【QQ 未日结零事件】共 ${entries.length} 条，最近 ${recent.length} 条可读；这些还没日结，但可以当当天记忆用：`,
      ...lines,
      '要更多细节，直接调用 affinity_recall 检索。',
    ].join('\n');
  }

  contextText(personId, sessionId = null, { live = true } = {}) {
    const parts = this.contextParts(personId, sessionId);
    return [...parts.stable, ...(live ? parts.live : [])].filter(Boolean).join('\n');
  }

  /** 每轮都会变的那几行单独取出来：放到系统提示最末尾，前面那一大段才能命中缓存。 */
  contextLiveText(personId, sessionId = null) {
    return this.contextParts(personId, sessionId).live.filter(Boolean).join('\n');
  }

  contextParts(personId, sessionId = null) {
    const person = this.getPerson(personId);
    const status = person
      ? this.status(person.id)
      : {
          totalAffinity: 0,
          maxAffinity: this.options.affinityMax,
          tier: attitudeOf(0, this.options.affinityMax),
          memories: 0,
          counts: { positive: 0, negative: 0, background: 0 },
          zeroStreak: 0,
          priority: 0,
          priorityCap: priorityCapOf(0, this.options),
          prioritySide: 'unknown',
          state: 'unknown',
        };
    const id = person?.id ?? String(personId || this.options.defaultPerson || 'user');
    const others = Object.values(this.state.persons)
      .filter((entry) => entry.id !== id && entry.state !== 'archived').length;
    const otherText = others > 0 ? `；另有 ${others} 个人物各有独立好感度条` : '';
    const stateText = person ? `，状态 ${person.state ?? 'active'}，${status.prioritySide === 'negative' ? '负面' : '正面'}优先度 ${Number(status.priority ?? 0).toFixed(1)}/${Number(status.priorityCap ?? 20).toFixed(1)}` : '，尚未建立人物标签';
    const scopedReviews = sessionId
      ? (this.reviews ?? []).filter((review) => review.sessionId === String(sessionId))
      : (this.reviews ?? []);
    const visibleReviews = scopedReviews.slice(-3);
    const reviewLine = visibleReviews.length
      ? `[需要你判断] 队列 ${scopedReviews.length} 条，先看最近 ${visibleReviews.length} 条：\n${visibleReviews.map((review, index) => `${index + 1}. 「${review.text}」${review.context ? `\n   上下文：${review.context}` : ''}`).join('\n')}\n同一段上下文里的待判断消息可以一起判断，每条调用一次 affinity_observe；如果确实是 0，也调用 delta=0。`
      : null;
    const moodLine = status.mood
      ? `当前情绪 ${status.mood > 0 ? '+' : ''}${Number(status.mood).toFixed(1)}（${(status.moodTags ?? []).join('/') || (status.mood > 0 ? '愉快' : '不悦')}；峰值 ${Number(status.moodPeak ?? 0).toFixed(1)}，已固化 ${Number(status.moodFixed ?? 0).toFixed(1)}）。`
      : null;
    const understanding = person ? this.cognitionContext(person.id, { limit: 1 })[0] : null;
    const cognitionLine = understanding
      ? `我目前的理解（不是事实，可能受好感影响）：${understanding.text}`
      : null;
    // The profile is the compact object layer; cognition is included inside it.
    // If the profile is disabled, keep the older single-cognition fallback.
    const profileLine = person ? this.profileContext(person.id) : null;
    const selfLine = this.options.selfContextEnabled === false ? null : this.selfContext();
    const memoLine = this.memoContextText(this.pendingMemos);
    const queueGate = scopedReviews.length
      ? `【队列强制】队列有 ${scopedReviews.length} 条待判断。本轮必须先调用 affinity_observe 逐条处理；未处理完不得输出正文，也不得先回复用户。`
      : null;
    return {
      stable: [
        '[好感度记忆]',
        '回复前先判断：用户这句话如果改变了好感或情绪，先调用 affinity_observe，再按更新后的态度回复；如果只是普通事务/寒暄，可以跳过。',
        selfLine,
        profileLine ?? cognitionLine,
        memoLine,
        '只有真正改变好感度、或值得长期记住的事件，才调用 affinity_observe；档位只能是 -5/-3/-1/0/+1/+3/+5。回忆往事或需要判断态度时，先调用 affinity_recall；如果它返回 known:false，不要编造，直接说不认识/不记得。寒暄与纯应答由本地规则自动判零，不要为它们调用工具。',
      ],
      live: [
        queueGate,
        this.pendingRecall,
        `当前对象「${id}」：长期好感 ${Number(status.totalAffinity ?? 0).toFixed(1)} + 临时 ${Number(status.tempAffinity ?? 0).toFixed(1)} = 当前 ${Number(status.currentAffinity ?? status.totalAffinity ?? 0).toFixed(1)}/${Number(status.maxAffinity ?? 200)}（${status.tier.label}，${status.tier.hint}）${stateText}${otherText}。`,
        `精力 ${Math.round(Number(status.energy ?? 100))}/${Math.round(Number(status.energyMax ?? 100))}${status.energyLow ? '（偏低，正面好感减半）' : ''}；心情 ${status.moodLabel ?? '平静'}（${Number(status.mood ?? 0).toFixed(1)}）；情绪 正 ${Number(status.emotionPositiveShare ?? 0).toFixed(1)}% / 负 ${Number(status.emotionNegativeShare ?? 0).toFixed(1)}%；记忆库 ${status.memories} 条（正 ${status.counts.positive} / 负 ${status.counts.negative} / 背景 ${status.counts.background}），今日零事件待日结 ${status.pendingZeroCount ?? 0} 条，今日回忆待日结 ${status.pendingRecallCount ?? 0} 个来源。`,
        reviewLine,
        moodLine,
      ],
    };
  }

  /** Read one raw text block from a session event's content. */
  static messageText(content) {
    return readTextContent(content);
  }
}
