# affinity-memory 设计说明（v0.49）

## 0. 目标与非目标

目标：

1. 把好感度变动量作为记忆显著性信号，而不是把好感度总量直接当事实；
2. 正/负事件立即成记忆，零事件先按逻辑日暂存、日结压成四层账单、周结打折；
3. 回忆有预算、有相关性门槛、有分层深度；
4. 知识作为独立证据层，可回源、可巩固、可休眠，但不改好感；
5. 日志 append-only，状态可回放，原文不因压缩删除。

非目标：

- 不对用户做心理诊断；
- 不用知识替换人物卡；
- 不因为“注入少”就自认为准确；召回目标是覆盖 + 精度，不是最少 token；
- 不在没有证据时编造人物认知。

## 1. 数据分层

```text
conversation_log.jsonl   原文证据，只追加
event_log.jsonl          事件/压缩/回忆审计，哈希链
knowledge_base.jsonl     知识快照，只追加，启动回放
side_memories.jsonl      另一个实例的侧面记忆，只追加，只读证据
cognition.jsonl          人物认知快照，只追加，可取代/归档
testimony.jsonl          侧面认知/证词，只追加，按来源→评价→名字加速遗忘
state.json               缓存：人物卡、记忆、情绪、精力、队列
```

`state.json` 可以从日志重建；日志不能从缓存重建。任何“清理”都不能删除前两者。

## 2. 事件与日志

事件字段核心：

```json
{
  "log_id": "...",
  "timestamp": "...",
  "person_id": "user",
  "source_type": "direct | third_party | background | recall",
  "event_summary": "...",
  "delta": 0,
  "effective_delta": 0,
  "judge_source": "local_rule | model_single | model_batch | fallback | recall",
  "tags": [],
  "session_id": null,
  "message_seq": null
}
```

哈希链：

- 每条日志带前一条的哈希；
- 启动时 `verifyIntegrity()` 校验链；
- 记忆的 `compressedLogIds` 还要指向存在的日志；
- 哈希链开始前的旧指针记为 `legacyPointerGaps`，不当作当前损坏；
- 链断、非旧指针缺失都报异常，不静默修。

## 3. 零事件与背景记忆

### 3.1 判零

- 寒暄/纯应答/事务/系统讨论走本地规则，记 `delta=0`；
- 判零不是“没发生”，而是“没有好感变动，但仍是证据”；
- 连续同类零事件有冷却窗口，避免刷屏；
- 零事件每日额度可配；默认 `dailyZeroQuota=-1`（不限），旧持久化值 `20` 自动迁移为 `-1`。

### 3.2 当日账单（v0.47：暂存 → 日结）

- 零事件先写入 `state.pendingZero[personId]` 暂存，**不设条数上限**；它不占 `state.memories` 的 5000 条名额，也不参与普通记忆淘汰；
- 暂存不等于不参与记忆：`#pendingZeroMemory` 会把每条暂存映射成虚拟 `zero_pending` 行参与召回；普通查询返回 L2 摘要，暴击命中可以完整返回 L0 原文；`zero_locked=false`；
- 逻辑日结束时，把当天所有暂存零事件合并成一条 `period_day`，标记 `settlementState='settled'`、`maxUnlockLayer='L2'`；保留 `members` 和 `compressedLogIds` 供审计；
- 日结只处理 0 事件；正/负事件立即建正常记忆，且不会清空暂存零事件；
- 质量分由数量、类别、完整度决定，有保底权重；`delta=0`，只保留 `qualityScore` / `backgroundWeight` / `coverage`；
- 汇总句由本地规则生成；单条零事件短句本地摘要，长句沿用模型写的事件摘要；日结不再额外调模型；
- 同一天重复结算时，按 `members` 合并成员和类别计数，不丢旧账单；
- 旧版 `background_compression` 行保留、可回忆，但不再参与周结重付。

### 3.2.1 回忆记录的日结（v0.47.3）

- `recallBuffer` 以 `逻辑日 + 人物 + 来源记忆` 合并召回，日结前不写实体 `period_recall`；
- 日结前每条暂存由 `#pendingRecallMemory` 映射成虚拟 `period_recall`（`settlementState='pending'`、`sourcePendingRecall=true`），摘要标明“今日尚未日结”；
- 虚拟行只在实际有查询时参与召回；空查询不注入，避免把回忆账本当成日常上下文；
- 日结前按来源保留虚拟行；虚拟 `period_recall` 被再次召回时跳过 `#bufferRecall`，防止“回忆的回忆”套娃；
- 逻辑日结束时 `#settleRecalls` 按 `人物 + 逻辑日` 把当天所有来源合并成**一条**实体 `period_recall`，保留四层、`members` 和 `interactionCount`；暂存清空后，下次召回看到的是已结算记录；
- 质量分按被回忆内容构成：正面 `1.0`、负面 `1.0`、0 事件/背景 `0.3`，取加权平均；`recallContent` 存正/负/0 各几条，`qualityScore` 只做质量/优先级，不直接加减好感；
- 旧历史 `period_recall` 不追算、不硬合并，避免改历史。

### 3.2.2 旧回忆的显示合并（v0.47.4）

- 旧版按来源留下的 `period_recall` 只在 UI 层按 `人物 + 逻辑日` 折叠成一条虚拟行；
- 不写 `state.json`、不改 `event_log.jsonl`；底层旧行仍参与日志/完整性检查；
- 虚拟行从来源记忆的 `zero_event/delta/memory_type` 重新计算正/负/0事件构成和质量分；
- 新格式记录已带 `recallContent/members`，不会二次折叠。

### 3.2.3 旧背景的显示整理（v0.47.5）

- 旧版 `background_compression` 按 `timeSpanStart` 的日期在 UI 层折叠成“旧版批次 ×N”；
- 跨日批次保留完整跨度，统一归在开始日，避免伪造某一天的日结；
- 旧批次没有类别计数/质量分，UI 不显示 `0.00` 的假质量，而是标明“旧版批次，无类别/质量”；
- 旧 `period_day` 若缺 `qualityScore`，标“旧日结记录，质量字段缺失”；
- 仍为只读显示整理，不写 state，不参与周结重算。

### 3.2.4 旧标签清洗（v0.47.6）

- 词性标签（`名词:`、`动词:`、`专有名词:` 等）和截断碎片（`户询`、`判零` 等）从情绪字段删除；
- 只保留 `EMOTION_GROUPS` 的规范情绪、结构标签（`平静互动/零变动/0事件/回忆`）和已确认的互动标签；
- `layers.L3` 由清洗后的情绪标签重建，避免界面继续显示词性碎片；
- `layers.layerTags.L1/L2` 只清词性标签，保留检索词；`L3` 与情绪标签同步；
- 写入前备份 `state.json`，事件日志、好感分、计数和摘要不动；清洗脚本可 dry-run。

### 3.3 周结：覆盖率打折

日结只记账，周结只结一次：

```text
weeklyGain = Σ(当日零事件质量分) × (activeDays / 7) × backgroundScale
```

- `backgroundScale=0.5`：默认“不加那么多分”，不是归零，也不是满额；
- `activeDays` 是本周有互动的天数；空白天数拉低覆盖率，也拉低周结收益和该周记忆的权重；
- `period_week` 是唯一在背景路径上加好感的地方，写入 `delta` / `effectiveDelta` / `qualityScore` / `coverage` / `activeDays` / `emptyDays` / `backgroundWeight`；
- 周结只处理已经结束的 ISO 周；当前周不提前结算；
- 只有 `weeklyEligible=true` 的账单参与周结；旧版压缩/日结已经直接加过分，不能再按周结重付，避免同一批零事件双算；
- 月/年背景只做覆盖率和权重汇总，不重复加好感，避免同一批零事件被多次结算；
- `dailyBackgroundGainCap` 和 `backgroundBonus` 保留为兼容字段，但新路径不再依赖它们。

### 3.4 逻辑日

- 闲置超过 `logicalDayIdleHours=8` 或跨度超过 `maxLogicalDayHours=20` 时切新逻辑日；
- 逻辑日结束只生成账单，不直接改好感；
- 结算按逻辑日，不按自然日硬切；周结再按 ISO 周汇总这些账单。

## 4. 好感度与优先级

- 事件档位：`-5/-3/-1/0/+1/+3/+5`；只允许离散值；
- 同一事件/事件组连续出现会饱和递减；同一情绪标签在短窗口内重复出现也会递减；
- 正面略优先，但不掩盖负面；
- 好感总量只影响态度/表达和优先级，不反向改事件；
- 时间衰减按类别、重要度、来源类型调整；
- 规则/决定类知识不按时间衰减；
- 临时重要度用于“这次想起更多”，闲置后衰减，不污染长期优先级。

### 4.1 事件重复与情绪重复饱和（v0.45）

- 窗口：`continuousWindowMinutes=30`，只看同符号事件；
- 事件重复：同一 `fingerprint` 或同一 `continuousGroupId`，因子 `max(saturationCap, 1 - saturationStep × 次数)`；
- 情绪重复：不同事件只要共享至少一个 `emotionTags` 标签，也按同一公式递减；同一事件重复不会再次吃情绪饱和；
- 两个因子相乘，再乘第三方折扣；默认第 2 次 ×0.9、第 3 次 ×0.8，最低 ×0.5；
- 只改 `effectiveDelta`；记忆保留原始 `delta`，日志写 `emotion_saturation_*` 审计字段；
- 不改变事实、不删除记忆、不改历史总量。

## 5. 回忆

### 5.1 候选与排序

1. 正/负/背景分桶；
2. 每桶有固定候选上限（默认 20）；
3. 打分 = 优先级 × 相关性 × 情绪匹配 × 连贯性因子；
4. 低于相关性阈值不注入；
5. 按优先级选展开深度：`L0` 细节 / `L1` 摘要 / `L2` 背景 / `L3` 标题；
6. 重要标签命中可暴击，展开更多，但同一轮受预算约束；
7. 召回会加强记忆（`recallCount` / `retrievedCount`），但不改好感。

### 5.2 自动回忆预算（v0.39）

- 短闲聊：默认 5 行；
- 复杂/明确回忆：默认 8 行；
- 候选 `topK=8`；总字符 1200；单条摘要 180 字；
- 先取候选，再截断摘要、去重、按行/字符预算停；
- **绝对相关性门槛** `autoRecallRelevance=0.12`：高优先级但无关的记忆不能靠分数挤进来；
- 短查询额外看查询覆盖率（命中 token / 查询 token），避免余弦低但确实具体的匹配被误杀；
- 知识候选最多 3 条，受同一预算约束。

原则：要省的是**无效注入**，不是该给的相关上下文。

## 6. 知识层

### 6.1 定位

知识是派生索引/证据层：

- 不创建人物卡；
- 不改好感；
- 不替代具体往事；
- 可以从 `knowledge_base.jsonl` 回放重建。

### 6.2 Schema

```json
{
  "knowledge_id": "...",
  "text": "...",
  "scope": "project | person | general",
  "person_id": null,
  "project": null,
  "kind": "rule | preference | fact | decision | lesson | other",
  "topic": "...",
  "key": null,
  "tags": [],
  "confidence": 0.55,
  "stabilityDays": 30,
  "status": "active | dormant | stale | orphaned | superseded",
  "source_event_id": "...",
  "derivedFrom": ["memory_id"],
  "derivedFromEventIds": ["log_id"],
  "evidence": [],
  "useCount": 0,
  "firstSeenAt": "...",
  "lastSeenAt": "...",
  "lastUsedAt": null,
  "supersedes": null
}
```

### 6.3 巩固与合并

- 同 `key` 重复证据：合并，提高置信度/稳定性；
- 无 `key` 的近似文本：同 scope/owner/project/kind/topic 且相似度 ≥ 0.72 才合并；有否定词不合并；
- 同 `key` 文本改变：旧版 `superseded`，新版 `supersedes` 旧版，证据继承；
- 置信度：正常事件首条 0.55，重复 +0.12，上限 0.95；0 事件首条 0.2，重复上限 0.45；
- 稳定期按 kind 调整；被使用会小幅增加稳定性。

### 6.4 遗忘

| 状态 | 触发 | 是否硬删 |
| --- | --- | --- |
| `active` | 正常 | 否 |
| `dormant` | 偏好/事实长期低置信 | 否 |
| `stale` | 来源记忆消失 | 否 |
| `orphaned` | 人物卡真正移除 | 否 |
| `superseded` | 同 key 被新版本替代 | 否 |

- 规则/决定不按时间衰减；
- 人物卡归档不删知识；
- 人物卡删除只让知识转 `orphaned`，保留证据；
- 回放时保留 `stale/dormant`，不要被旧 `archive` 覆盖。

### 6.5 归类

- `kind` 表达“这是什么结论”；
- `topic` 表达“同类主题”；
- `knowledgeGroups()` 只按 scope+kind+topic 做投影，不另存表；
- 同类知识用于召回过滤和展示，不用于身份判断。

## 7. 人物卡与人物认知

人物卡在 `state.persons`：

```text
id / origin / affinity / priority / state / energy / mood
displayName / relation / cardKind / branch / notes
affinityTarget / judge counts / temp info
```

人物卡不是知识：

- `scope=person` 知识是“关于此人的可复用结论”；
- `learnKnowledge` 对不存在的人物报错是防呆；`affinity_observe` 会先 `ensurePerson`；
- 人物卡归档保留知识；真正删除才 `orphaned`。

关系卡可以标记 `affinityTarget=false`（例如另一个真实实例）：它只表达“我如何理解她”，
不创建事件、不改变好感，也不是对她说“你是谁”的定义。设置卡片不写事件日志。

人物认知/画像（性格、沟通风格、关系理解）是独立层，v0.42 只做了显式写入与召回（见 7.2），**没有自动提炼、没有机械偏置 delta**。未来也不应该由知识层偷偷承担身份定义。

### 7.1 侧面记忆（v0.41）

侧面记忆是另一个实例关于某个人的回忆，例如另一台机器上的实例记得的主人。

边界：

- 目标人物是 `person_id`，来源人物是 `origin_person_id`，两者分开；
- 独立文件 `side_memories.jsonl`，append-only，不进入 `state.memories`；
- 只读：不参与好感、情绪、优先级、连续零变动、记忆计数、召回强化；
- 不进事件日志，不创建人物卡，不改变任何已有好感；
- 召回只做相关性检索，不加优先度/情绪 boost，不修改记录；
- 每条带 `origin_branch` / `source_memory_id`，必须能说明“这是谁记得的”；
- 导入时剥离 `compressedLogIds`、`members` 等指向对方日志的指针，避免误当成本地证据；
- 默认只导入 `direct/event`，背景压缩默认不导入，除非显式 `--include-background`；
- 召回文本必须标注“侧面·同伴”或“侧面记忆”，不能冒充本地直接记忆。

侧面记忆不是知识，也不是人物认知：它是**带来源的他人回忆**，可以作为线索，但不能单独当事实。

### 7.2 人物认知 v0（v0.42）

人物认知是“我目前如何理解这个人”，不是知识、人物卡或事实判决。完整设计见 `COGNITION.md`。

边界：

- 独立文件 `cognition.jsonl`，append-only；同 `key` 新条取代旧条，旧条保留 `superseded`，可 `archive`；
- 每条至少一条真实证据（memory / knowledge / side_memory / testimony id），没有证据不能写；
- `confidence` 上限 `0.75`；`coverage=low` 时文本带“目前/暂时”限定；
- 记录 `affinity_at_synthesis` / `mood_at_synthesis`，召回时显示，提醒可能带滤镜；
- 召回顺序在直接记忆和知识之后、侧面记忆之前；标 `[我的理解]`，最多 2 条；
- v0 **不机械修改好感 delta**：认知进入解释上下文（系统提示最多 1 条）和召回，不直接加减分；
- 不写人格诊断词，不替人定义身份，不把“暂无反例”当“本质如此”。

### 7.2.1 认知候选（v0.48.0，只读）

自动提炼先停在候选层，不直接写认知：

- 扫描事件里的明确自我描述、关系/边界语句；
- 只出 Markdown 候选表，带证据 id、日期、类型和风险标记；
- 普通任务计划过滤掉，避免把“我要去上班”当自我认知；
- 双胞胎记忆交换等敏感句标风险，必须人工判断；
- 候选不写 `cognition.jsonl`，不改好感、事实或人物卡；确认时仍走 `affinity_cognition` 的证据校验。

### 7.3 侧面认知 / 证词 v0（v0.43）

“小0其实是一个很好的人”是用户对第三人的评价，不是我的直接观察。完整设计见 `TESTIMONY.md`。

边界：

- 独立文件 `testimony.jsonl`，append-only；目标可以还没建人物卡，只记名字；
- 初记为 `unverified`，未验证置信度上限 `0.55`；不创建好感事件，不加好感/情绪/优先级；
- 与普通记忆共用指数衰减，但倍率更高：证词 `sideDecayMultiplier=6`，侧面记忆 `sideMemoryDecayMultiplier=2`；
- 证词按来源→评价→名字分层淡出；名字层也淡出后不再自动召回，但文件保留；
- 召回标 `[听说·未验证/已印证/有矛盾]`，不冒充直接记忆；
- 以后直接用 memory 证据 `verify`：支持只提高证词/关联人物认知的置信度，不额外加好感；
- 验证成功不能绕过直接事件；好感仍只由真实事件驱动。

### 7.4 侧面证据的好感偏置 v0（v0.44）

两步分开，不混成一个“好感越高越真”的开关：

1. **目标好感 → 获取/注意力**：越喜欢某人，越容易注意到/召回关于他的证词和侧面记忆；
2. **来源好感 → 采信**：越信任来源，越容易给来源的证词较高初始置信度。

边界：

- 目标注意力乘数 `1 + 0.2 × 好感比例`，封顶 `0.8–1.2`；只乘召回相关性，不改置信度/事实；
- 来源采信乘数 `1 + 0.15 × 好感比例`，封顶 `0.85–1.15`；只在 `record` 时乘初始置信度，未验证仍封顶 `0.55`；
- 两者都不写好感事件、不改好感、不改情绪、不改记忆/证词条数；
- 没有人物卡时乘数为 `1`；不允许用“好感高”凭空补出证据；
- 记录 `attention_weight` / `source_credibility_weight` / `source_affinity_at_record`，方便审计；
- 这是确定性的注意力权重，不是随机获取率；证词仍需显式记录。

## 8. 完整性与恢复

- `verifyIntegrity()` 校验哈希链 + `compressedLogIds`；
- 旧指针早于哈希链起点：`legacyPointerGaps`，不算当前损坏；
- 链断/非旧指针缺失：报异常；
- 恢复顺序：日志 → 回放状态 → 再谈清理；
- 清理脚本只改展示摘要，原文保留到 `legacySummary`，且先备份 `state.json`。

## 9. 参数与调优

关键参数：

- 判零：`localZeroMaxChars` / `zeroCooldownMinutes` / `dailyZeroQuota`；暂存条数不设上限；
- 背景：`backgroundScale`（周结折扣）/ `backgroundFloor`；`dailyBackgroundGainCap` / `backgroundBonus` 仅为兼容旧配置保留；
- 情绪：`emotionV2Enabled` / `emotionWindowHours` / `emotionFormThreshold` / 固化阈值；
- 饱和：`continuousWindowMinutes` / `saturationStep` / `saturationCap`；
- 回忆：`injectTopK` / `relevanceThreshold` / `autoRecall*`；
- 人物：`personTTLDays` / `personArchiveAffinity` / `maxPersons`；
- 侧面衰减：`sideDecayMultiplier`（证词，默认 6）/ `sideMemoryDecayMultiplier`（侧面记忆，默认 2）；
- 侧面好感偏置：`sideAttentionAffinityBias`（目标，默认 0.2）/ `sourceCredibilityAffinityBias`（来源，默认 0.15）。

调参优先级：先保证据和正确性，再调召回覆盖，最后才调“省 token”。

## 10. 测试基线

```powershell
node --test test/*.test.mjs
```

当前覆盖：

- 判零/寒暄/事务；
- 事件饱和、情绪标签重复饱和、正负分离、衰减；
- 当日账单、周结覆盖率打折、空白天数、逻辑日；
- 手动/自动回忆预算、绝对相关性门槛、短查询覆盖率；
- 知识 kind/topic、近似合并、同 key supersede、休眠/失源/孤儿；
- 人物卡创建/归档/删除；
- 证词分层遗忘时间线、验证置信度、认知加成；
- 目标/来源好感偏置的上下限与好感中立；
- 自我画像证据/置信度上限/同键替换/归档、上下文注入、不创建好感对象；
- 插件钩子、上下文注入、日志完整性。

召回基线用例（`recall baseline`）固定了“具体背景规则、日志、偏好、无关查询”四类查询，后续调参不能把具体话题优先调坏。

## 11. v0.49：动力学与 B 层收尾

### 11.1 旧背景实质迁移（B1）

旧模型用多条 `background_compression` 表达同一天，UI 再做虚拟合并。v0.49 改为一次性实质迁移：

- 按 `personId + periodKey/日期` 分组，只处理至少 2 条的组；
- 合成一条 `migrationState='substantive'` 的日记录，保留 members、compressedLogIds、quality 总和、时间跨度；
- 原记录标 `memoryStatus='migrated' + migratedInto`，不删除；
- `migrateLegacyBackground({dryRun})` 可先看计划；`scripts/migrate-legacy-background.mjs --apply` 会先写 `state.json.pre-b1-*` 备份；
- 召回、列表、状态、周结都跳过 `migrated`，避免重复计数和二次结算。

### 11.2 人物卡改名/归档（B2）

`renamePersonCard` 只改显示名；`archivePersonCard` 只把 `state` 置为 archived，并记录 `archivedAt/archiveReason`。两者都不删记忆、不改好感。`affinity_person_card` 的 `rename`/`delete` 动作走同一入口。

### 11.3 会话链接（B3）

`sessionLinks` 是 `源会话 -> 目标会话` 的单向元数据，最多保留 20 条。它不复制记忆、不合并好感、不让另一个会话的数据进入当前召回；`affinity_session_link` 只做 list/link/unlink。

### 11.4 口头禅双窗口（B4）

每次用户消息先用 `absoluteTags` 抽候选词，短窗口（默认 6h）和长窗口（默认 14d）各自累计；短窗口过期只清短桶，长桶继续。`dualWindow` 要求短 ≥2 且长 ≥3，避免一次爆发就当成长期习惯。口头禅只是描述性统计，不进好感计算。

### 11.5 事件聚类（C1）

`clusterMemories` 用共享 token + 72h 窗口做只读聚类。召回结果的每条记忆带 `cluster_id/cluster_size`，顶层带 `clusters`；原始记忆不合并、不改写。聚类失败时只是没有 cluster 元数据，不影响召回。

### 11.6 IDF（C2）

召回打分乘 `idfWeight(query, docs)`：常见词权重低、稀有词权重高。IDF 只改排序，不硬过滤；`idf_factor` 出现在视图里方便审计。默认开启，`idfEnabled=false` 可退回纯词面。

### 11.7 艾宾浩斯间隔效应（C3）

已有指数衰减 `exp(-lambda * ageDays)` 保留；v0.49 在召回成功时写 `stabilityDays = 1 + step * log1p(retrievedCount)`，`_effectivePriority` 用 `lambda / min(8, stability)`。也就是说，**间隔效应是“召回让痕迹更稳”，不是把指数衰减再做一遍**。

### 11.8 临时重要度清零（C4）

`tempImportanceValue` 在超过 `tempImportanceClearHours` 后返回 0；`#tempImportanceOf` 同时把 `memory.tempImportance` 真正置 0，避免下次读取时复活。清零只影响临时 boost，不改原始 `delta`/好感。

### 11.9 画像演化/防污染（C5）

`contaminationGuard` 只对 `relationship.*` / `theme.*` 且证据少于 2 条的新认知生效：置信度压到 ≤0.45，并记录 `contamination_guarded/reason`。它是可选的（`cognitionGuardEnabled`，默认 false），因为“证据少”不等于“结论错”，只是先别把单次观察写得太硬。认知仍可被新证据 supersede，旧版本保留。

### 11.10 赛博死亡（C6）

`cyberDeathState` 是状态机：超过 `cyberDeathDays` 无互动进入 `fading`，再超过 `cyberMemorialDays` 进入 `deceased`；不删除记忆、不清好感。新互动会把 `fading/deceased` 拉回 `active` 并记 `revivedAt`。默认 `cyberDeathDays=0`（关闭），因为“多久算死亡”应由使用者决定，不能替用户判。

## 12. v0.50：备忘录层与对象画像

### 12.1 为什么不是第三种记忆

- 记忆记“发生过什么”，知识记“由此得出的结论”，备忘录记“以后还要照着做什么”。三者用途不同，不能混表。
- 备忘录不进入 `state.memories`，不参与好感计算，也不占普通回忆的 top-k；它有自己的 `state.memos` 和召回预算（每轮 3–4 条）。
- 备忘录生命周期写 `memory_type='memo_event'`、`delta=0` 的事件日志行，作为工作日志审计；不进入 `pendingZero`，不参与日结/周结。

### 12.2 层级继承

- 知识层分全局（`general` / `project`）与对象（`person`）。
- `addMemo` 若带 `sourceKnowledgeId`，层级和对象由来源决定：人物知识 → 对象备忘录；通用/项目知识 → 全局备忘录。
- 对象备忘录只在对应对象的召回里出现，不注入其他人的画像，也不因为被提到就切换对象。
- 对象规则不会自动升级为全局；要升级必须改写成通用原则，再单独建全局备忘录。

### 12.3 排序与时效

- 只跟备忘录同类比：重要度 × 10 + 对象/边界/规则小幅加成 + 截止临近加成 − 过期惩罚。
- 离截止 7 天内逐步升权，超过 30 天降权；过期降权但不删除，只在活跃条目不足 3 条时补位。
- 完成、取消不再占常驻位；过期仍可被查看和手动恢复。

### 12.4 对象画像

- 画像是只读聚合视图，不新建存储：人物卡（身份/关系/备注）+ 人物知识（事实/偏好/边界）+ 认知（理解，带证据/置信度）+ 全局原则。
- 每轮注入精简摘要，标明“我目前的理解，不是事实”；当前对话的明确说法优先于画像。
- 画像引用认知记录，不复制；认知被 supersede/archive 后，旧版本不再注入。
- 画像注入是只读上下文：不写记忆、不加好感、不计入回忆次数，也不能反过来当作写认知的新证据。
- 当前按会话 `defaultPerson` 注入；群聊多发言人的自动锚定尚未接入，属于后续身份层工作。

### 12.5 赛博死亡函数化（v0.51）

固定天数的问题：同样是两百天，天天联系的人和一年只说一次的人，关系温度不该一样；用一个全局死亡日会把两种关系压成同一种。

现在改成“关系活力”：

- 活力从最后一次互动开始为 1，按 `0.5 ** (闲置天数 / 半衰期)` 指数下降；
- 半衰期不是全局固定值，先取基础值 75 天，再按互动次数和正面好感放大：互动越多、正面好感越高，半衰期越长，最长 240 天；
- 阶段阈值仍是比例，不是天数：活力降到 0.35 进入“衰退”，降到 0.12 进入“纪念”；
- 加一点回滞，避免在阈值附近来回跳；真正的新互动仍直接拉回活跃；
- 只改状态和注意力，不删除记忆、不清人物卡、不改好感；默认关闭。

因此“死亡日”不再可预测为一个固定数字，而是由这段关系自己的互动密度和重量决定。

## 十三、闲置模糊（v0.52）

赛博死亡管的是“这个人还在不在活跃关系面上”；闲置模糊管的是“这段关系的细节还清不清楚”。两者分开：

- 闲置超过十四天，清晰度开始下降；一百二十天到最低值 0.3，之后不再更模糊。
- 曲线是“先慢后快”：三十天还基本清楚，六十天降一层，九十天降两层，一百二十天到底；避免只隔一个月就丢掉细节。
- 清晰度不是删除开关，而是**显示深度**：
  - 清晰度高：可以给细节；
  - 清晰度中：细节降成摘要；
  - 清晰度低：摘要再降成标题；
  - 标题层是摘要的短标题，不是标签堆；旧记录里的标签层会在显示时让位给标题；
  - 已经只有标题的记忆不会重新变深，也不会被伪造出细节。
- 召回条数随清晰度减少；普通检索和自动回忆都缩，最少保留一条。
- 人物认知也走同一条清晰度：显示置信度降低，文字只保留一部分，召回条数减少；底层存储不改，避免把“暂时看不清”写成“认知被改写”。
- 回来时每说一句恢复一档（默认 0.12），不是一见面全部恢复；第一句仍然模糊，连续几句才回到完整。
- 所有变化只影响“怎么显示/召回”，不删除记忆、不清人物卡、不改好感。

这和遗忘的区别：遗忘是每条记忆自己的清晰度和稳定性；闲置模糊是整段关系在长期沉默后的显示上限。两者可以叠加，但都不写假记忆。

## 十四、自我画像（v0.54）

对象画像回答“我怎么理解这个人”；自我画像回答“我怎么理解我自己”。两者不能共用一张人物卡，否则“我是谁”会被当成又一个好感对象。

### 14.1 存在哪里

- 存在 `state.self.entries`，和 `persons`、`memories`、`memos` 平级；不写人物卡、不写别人的记忆。
- 每条形如：`section + key + text + confidence + evidence + status + 时间`。
- 同一 `section + key` 写入时替换旧文本，保留同一个 id；撤回只改 `status='archived'`，不硬删。

### 14.2 六层

- `identity`：我是谁、名字、来历；
- `trait`：我的倾向；
- `preference`：我的偏好；
- `boundary`：我不做什么；
- `commitment`：我答应过什么；
- `focus`：我现在在做什么。

六层是检索和注入的分组，不是人格评分；没有“总分”，也不和好感度换算。

### 14.3 证据与边界

- 每条至少一条真实证据，只接受 `memory` 或 `knowledge` 的 id；找不到证据就拒绝写入。
- 置信度上限 `0.8`，因为自我理解也会错，不能比事实更硬。
- 文本禁止“本质/永远/就是这种人/天生/注定”等绝对化或诊断词。
- 自我画像不改好感、不创建好感对象、不进入任何人的召回；`affinity_status` 只多一个计数。

### 14.4 注入

- 每轮最多取“我是谁、倾向、边界、答应过、现在”各一条，拼成一小块身份提示；没有条目就不注入。
- 标题明确写“我目前对自己的理解，不是判决”；当前对话里的明确说法优先。
- 注入是只读的，不写记忆、不加好感、不计入回忆次数。
- 当前存在会话的 `state.json` 里，还没有跨会话的全局身份同步；这是已知边界。

### 14.5 暂停（v0.55.1）

用户认为这套自我画像设计得跑在需求前面，要求先禁用、不要删除，等重新讲清楚后再改。因此：

- `selfProfileEnabled` 默认 `false`；关闭时不注册 `affinity_self`、不注入身份块、状态计数为 0、界面不显示。
- `state.self.entries` 原样保留；禁用是门控，不是清理。
- 重新设计前，不继续加自我画像字段，也不把它接进多人框架。

## 十五、可视化（v0.55）

目标不是再做一个“数据表”，而是让人一眼看出四件事：我是谁、我怎么理解这个人、还有哪些事要照着做、哪些只是审计噪声。

- 自我画像卡：按六层展开，每条显示置信度和证据数；明确标注“不是人物卡、不参与好感计算”。
- 可复用知识卡：对象知识按 kind/topic/置信度展示；它是结论索引，不是新记忆。
- 备忘录卡：按对象/全局、边界/规则/任务、截止日、重要度展示；只读，写入仍走工具，避免绕过证据校验。
- 会话链接卡：只显示链接元数据，不复制记忆、不合并好感。
- 最近日志默认过滤 `memo_event` / `memo_lifecycle` 审计行；需要排查时勾选展开。这样“每轮 3–4 条备忘录提醒”不会淹没真正的记忆事件。
- 所有数据来自 `/affinity-memory/state` 的同一次读取；UI 不直接读文件、不自己算好感。

## 十六、视觉系统（v0.57）

把页面当成一本关系档案，而不是一张设置表。视觉目标只有四条：标题要大、背景要像纸、卡片要有图片式图标、所有信息都能点开再读。

### 16.1 版式

- 页面宽度 `1180px`，内容居中；外层是暖色纸底 + 细点阵 + 两个大细线圆，底部渐隐。
- 标题使用 `clamp(52px, 7.3vw, 94px)`，是整页最大字号；标题后只留一个橙色圆点作标记，不额外加字。
- 分区用等宽小标号（`01 PEOPLE`、`02 STATUS`…）和一条细线建立节奏；不再用密集的边框和大段灰字。
- 顶部只保留一行 `AFFINITY ARCHIVE / LOCAL` 和右上角设置按钮；存储路径不显示。
- v0.57 起不再用“极小字号”做层级：顶部小标 11.5px，分区说明 13px，正文 13–14px；标题仍然最大，但正文内部的字号落差收紧。

### 16.2 卡片

- 人物：横向档案栏，单卡 `302px` 宽、`156px` 高；当前人物反色成深色卡，显示态度、分数和进度。人物多时横向滚动，超过 12 位进“全部人物”弹窗，可搜索。
- 统计：六张等高卡，分别是好感度、记忆库、今日零事件、回忆待日结、精力、正面优先度；每张有图片式图标、主数字、两行解释和细进度线，点开是构成说明。
- 记忆：页面上只放一张“整本记忆”总卡，显示总数、正面/负面/背景/回忆分项和最近三条；点开进入记忆库弹窗，弹窗里才是卡片网格，每页 10 张。网格卡左侧色条区分正面/负面/背景/回忆，再点单条看摘要、结算、标签、成员和原始详情。
- 理解：一张深色引用卡，正文是“我目前觉得，……”的连续段落；下方是分类标签，点标签只筛这一类的全部理解。
- 知识：按 `topic` 收成分类卡，卡面只放三条预览；点开分类再选具体条目。
- 备忘录：按 `boundary / rule / task / reminder` 收成分类卡；卡面提示“每轮强制 3–4 条”，点开看全部。
- 关系卡：深色关系头图 + 三格事实 + 备注 + 侧面记忆；不显示好感数字，明确写“不参与好感计算”。

### 16.3 图标

- 所有主图标是 64×64 的扁平 SVG 插画，带奶油色/粉彩底色和细墨线，不是线条图标库。
- 侧栏“好感度”是单独的 32×32 小卡片插画：奶油底、橙色心、墨线边框和一个绿色轨道点；不再使用线框心。
- 侧栏整组菜单统一放大：图标 28px、文字 16.5px、行高 46px。图标挂载时从自身向上找到同一菜单容器并标记 `data-affinity-panel-group`，样式只作用在这组行上；不单独放大“好感度”，也不碰侧栏外内容。
- 图标名：`affinity / memories / zero / recall / energy / priority / cognition / knowledge / memo / settings / people / whale / archive`。
- 插画允许有轻微的“纸片拼贴”感：旋转的卡片、错位的圆、手绘感边框；不使用渐变光效和重阴影。

### 16.4 交互与无障碍

- 所有卡片可键盘聚焦，聚焦环统一为橙色 2px；弹窗支持 Escape、点击遮罩关闭、锁定背景滚动。
- 动效只保留 120–160ms 的位移/淡入；`prefers-reduced-motion` 下关闭。
- 深色引用卡和关系卡使用固定的奶油色文字；其余部分跟随 DSH 主题 token，暗色模式不另做一套颜色。
- 弹窗通过 portal 挂到 `document.body`，避免被页面 `overflow:hidden` 裁切；弹窗容器自己重新声明 `--aff-*` 变量。

### 16.5 字号与对比（v0.57）

- 字号层级：正文 / 卡片摘要 `13–14px`，说明 / 元信息 `12–13px`，最小标签与时间 `11px`；不再出现 9px、9.5px、10px 的灰色辅助字。
- 浅色纸底上的次要文字统一用 `--aff-quiet`（`--aff-ink` 68% 透明），比主题的 `label-secondary` 更实；深色关系卡和引用卡上的小标单独改成奶油色，避免继承浅色主题的灰。
- 层级优先靠字重、颜色和留白，不靠把某一行缩到看不清；日志区、分页、时间戳、标签和弹窗说明都在同一套字号里。

### 16.6 会话选择与关系卡确认（v0.57）

- 会话切换不使用原生 `<select>`：触发器是带边框和暖色底的按钮，显示当前会话名、短 ID、好感和记忆数；点开后是自定义列表，当前项反色高亮，点外部或按 Escape 关闭。
- 关系卡“改名字 / 归档这张卡”是带图标和填充色的按钮；改名走带预填输入的确认弹窗，空值在弹窗内报错，不关闭弹窗；归档用危险色，并明确写“记忆和好感都会保留”。
- 两个确认框都复用 `DetailModal` 的 portal、Escape、遮罩关闭和滚动锁定；确认按钮在请求中禁用，失败信息留在弹窗内，不再使用 `window.prompt/confirm/alert`。
