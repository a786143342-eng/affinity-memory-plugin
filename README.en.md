[中文](README.md) | English

# affinity-memory

> A layer of memory for an AI assistant that "remembers emotions": what it remembers is not the chat log, but **which sentence changed the relationship**.

- **In one sentence**: treat the size of an affinity change as a memory-salience signal; only words that actually land emotionally settle into long-term memory, everything else is settled per day.
- **Where it lives**: a local plugin for DSH (DeepSeek Harness), package name `@local/dsh-affinity-memory`; the data only ever lands on your own machine.
- **Status**: single-user private use, `0.58.1`, `node --test test/*.test.mjs` 156 passing.
- **Read this first**: it cannot fix a context blow-up or an oversized session → see "What it cannot fix" below.

How it looks in a freshly opened session: data is split per session, and that window has not accumulated anything yet, so it starts as an empty profile. All three screenshots below are from this newly opened window.

![Affinity panel in a freshly opened session](assets/shot-hero.webp)

What one session accumulates is split into several blocks, each of which can be browsed on its own:

![Metrics: affinity, memories, zero events in this session](assets/shot-metrics.webp)

![Memory store, my understanding, reusable knowledge, things to remember](assets/shot-blocks.webp)

## Thirty-second setup

```bash
git clone https://github.com/a786143342-eng/affinity-memory-plugin.git
cd affinity-memory-plugin
pnpm install
```

Then let DSH know about it: link this directory into the profile's `node_modules/@local/dsh-affinity-memory`, and insert an entry in `cordis.patch.yml`

```yaml
- insert:
    - id: affinity-memory
      name: '@local/dsh-affinity-memory'
```

Restart DSH; once `affinity_observe` / `affinity_recall` show up in the tool list, it is installed.
The default data directory is `affinity-memory/` under the current profile, and can be changed with `dataDir`.

## What it does

1. Local rules first classify obvious greetings, pure acknowledgements, and transactional messages, so not every message calls a model;
2. Only suspected events are handed to the model to judge `delta`, and only `-5/-3/-1/0/+1/+3/+5` are allowed;
3. `delta != 0` becomes a normal memory immediately; `delta = 0` is buffered by logical day first, then scored in one pass at day settlement and compressed into a single four-layer background ledger entry; within the same day L0 is not locked, so a critical hit can recall it in full;
4. Recall draws data by relevance, priority, emotion, and layer depth, and does not stuff the whole store into the context;
5. Knowledge exists as an independent "conclusion index"; it only serves as evidence and never changes the affinity score;
6. The event log is append-only, state can be replayed, and the raw conversation log is never deleted because of compression.

Principle: **affinity is the assistant's long-term attitude toward the user, not the user's rating of the assistant.** A user being confused, urging, or criticising your expression must not be recorded as a drop in affinity toward the user.

## What it cannot fix (important, read this first)

This plugin is a **memory layer**; it only handles "what gets remembered, and which few entries go into the context". It is **not responsible** for the context window or for host memory, and it cannot save you from either of the two failure modes below; those have to be fixed inside DSH itself.

### 1. Context blow-up (CONTEXT_WINDOW_EXCEEDED)

Real case: the request at 2026-12-01 07:59 asked for **1,825,049 tokens** against a window cap of **1,048,576**, and the server rejected it outright.

The root cause is not in the memory layer but in **estimation** and **thresholds**:

- DSH's built-in token estimate treats **4 characters as 1 word** (an English rule of thumb); Chinese is roughly **1 character per word**, which means Chinese content gets undercounted by two or three times. Measured once: at 1.03 million of real server usage, the estimate had not yet reached 419,000.
- The compression threshold defaults to **0.8** of the window: a 524,000-token window → compression only triggers once the estimate reaches 419,000.
  Since the estimate never gets there, messages go all the way past the limit and compression never triggers even once.

So a "context blow-up" is not the memory layer being badly managed; it is the estimation density being hardcoded to English characters, and the threshold sitting too close to the cap.
**The only thing the memory layer can do** is not stuff the whole store into the context — that much it does, but window size is not its business.

### 2. Large session files, memory-hungry loading

Session material is append-only; compression only decides "which part goes into the context" and does not delete the log, so the log keeps growing.
Measured: this session reached **82 MB** (over 800 MB uncompressed, 270,000 events), and both cold reads and loading got slower and more memory-hungry.

This is likewise not the memory layer's business; it belongs to **session storage and cold reads**: either make large logs read in segments on demand, or move cold data out of the main log. The memory layer does not touch your raw log, and it should not.

> In one sentence: **the memory layer governs "what gets remembered", DSH proper governs "how much fits".** A real fix means changing those two places in DSH itself, not changing this plugin.

## Data files

Default directory: `affinity-memory/` under the current profile, configurable with `dataDir`.

| File | Purpose |
| --- | --- |
| `state.json` | Current cache: person cards, memories, memos, emotion, energy, judgment queue, etc.; can be rebuilt from the logs |
| `event_log.jsonl` | Event log, append-only, with a hash chain; the basis for audit and replay |
| `conversation_log.jsonl` | Raw user/assistant log, the evidence layer; compression must not delete it |
| `knowledge_base.jsonl` | Knowledge log, append-only; replayed at startup, not stored separately in `state.json` |
| `side_memories.jsonl` | Side memories about a person from another instance, append-only; read-only evidence, does not enter `state.memories`, changes neither affinity nor statistics |
| `cognition.jsonl` | Person cognition snapshots, append-only; can be superseded/archived, carry evidence and an affinity filter, and do not change affinity directly |
| `testimony.jsonl` | Side cognition / testimony, append-only; records "what someone else said about a person", forgets faster along source → assessment → name, and does not change affinity directly |
| `log_manifest.json` | Manifest of log chain heads/counters |

`state.json` is a cache, not the single source of truth. When a log is corrupted, repair the log first; do not just overwrite it with an old cache.

## Affinity model

- The total range defaults to `-200..200`, and attitude tiers scale proportionally;
- Events fall into positive / negative / background, with a slight preference for positive;
- Repeated appearances of the same event/group, or the same emotion tag repeated within a short window, decay by saturation, so one event or one emotion cannot farm the score to full;
- Time and idleness decay memories; rule/decision knowledge is not forgotten over time;
- Day settlement only records quality, coverage, and active days, and does not add affinity directly; week settlement is discounted by active-day coverage and `backgroundScale`.

### How priority and importance take part (v0.58.0)

Priority is not mysticism; all three steps are explicit:

1. Base priority, see `basePriorityOf()` in `engine.js`:

```
priority = (baseWeight + |Δ| × deltaWeight) × (Δ > 0 ? 1 + positiveBias : 1) × clamp(saturation, 0.5, 1)
```

2. Multiply by importance, see the part of `engine.js` that writes memories:

```
priority = basePriority × (1 + importance × importanceWeight)
```

3. Time decay only applies at recall:

```
score = max(base × boost × exp(-λ × days), floor)
```

Defaults: `baseWeight 1`, `deltaWeight 1`, `positiveBias 0.05`, `importanceWeight 0.2`, `saturationStep 0.1`, `saturationCap 0.5`, `continuousWindowMinutes 30`.

So "zero affinity change" and "no memory value" are not the same thing: zero events still enter the `pendingZero` buffer and take part in recall; while **long-lived content such as rules, decisions, and commitments goes through the knowledge layer**, whose stability is computed from `KNOWLEDGE_STABILITY_DAYS` (3650 days for rules/decisions, 365 for facts, 180 for preferences) and does not decay by memory priority. The two layers have different jobs; do not use the importance weight to make up for the memory layer's position.

### Zero events and background memory (v0.47)

- Zero events are not written into the real `state.memories` before day settlement; they first enter the `pendingZero` buffer queue; the buffer size is **uncapped**, and a day is not chopped up just because it exceeds 10 entries;
- But buffering does not mean "out of memory": each buffered entry takes part in recall as a virtual `zero_pending` row — a normal query gets the L2 summary, a critical hit can return the full L0 original text, `zero_locked=false`;
- When the logical day ends (8 hours idle or 20 hours elapsed), all buffered zero events of that day are merged into a single four-layer `period_day` ledger entry, which is locked at L2 after settlement;
- The summary line of the day-settlement ledger is generated by local rules; a short zero-event line is summarised locally, a long one reuses the event summary the model produced; day settlement no longer calls a model;
- Only zero events take this path; positive/negative events become normal memories immediately;
- Legacy `background_compression` rows are kept and can still be recalled, but week settlement no longer scores them again, so the same batch of zero events is not counted twice.

### Day settlement of recall records (v0.47.3)

- A manual recall is first written into `recallBuffer`, merged by `logical day + person + source memory`; no real `period_recall` is produced before day settlement;
- Recalls not yet settled are mapped to a virtual `period_recall` with `settlementState='pending'` and marked "not yet settled today", so the next round can still remember "what was just recalled";
- Virtual rows only take part in recall when there is an actual query; an empty query is the daily context fetch and does not stuff the recall ledger;
- Before settlement, one virtual row is still kept per source; when a virtual `period_recall` is recalled again it is not written back into `recallBuffer`, so a "recall of a recall" nesting never appears;
- At the end of the logical day `#settleRecalls` merges all sources of that day into **one** real `period_recall` (per person + logical day), keeping the four layers, the member list, and `interactionCount` (the count for that day), then clears the buffer;
- The quality score is computed from the makeup of the recalled content: positive `1.0`, negative `1.0`, zero-event/background `0.3`, as a weighted average; so a day of purely empty interactions does not score the same as real events;
- A recall record also stores `recallContent` (how many positive/negative/zero-event entries), `qualityScore`, and `members`; legacy history rows are neither recalculated nor force-merged.

### Display-level merging of legacy recalls (v0.47.4)

- Legacy `period_recall` rows left per source are folded in the UI into a single **virtual display row** by `person + logical day`;
- Display only; `state.json` is not changed; the underlying legacy rows remain and settlement/recall behavior is unchanged;
- The folded row carries "virtual merge of N legacy records", the positive/negative/zero-event makeup, and a recomputed quality score;
- New-format `period_recall` rows are already one per day and are never folded again.

### Display-level tidying of legacy background (v0.47.5)

- Legacy `background_compression` (10 zero events per batch) is folded in the UI by **start day** into "legacy batches";
- A batch spanning several days keeps `start day ~ end day` and is annotated "grouped by start day";
- Legacy records have no category counts or quality score, so they display "no category/quality", and no numbers are invented;
- Display only; `state.json` is not written; a legacy `period_day` missing the quality field is marked "legacy day-settlement record, quality field missing".

### Legacy tag cleanup (v0.47.6)

- `emotionTags` / `emotionSaturationTags` keep only genuine emotions, structural tags, and confirmed interaction tags;
- Part-of-speech tags such as `名词:` / `动词:` (the Chinese noun/verb tag prefixes) are removed, along with truncated fragments such as `户询`;
- `layers.L3` is rebuilt from the cleaned emotion tags; `layerTags.L1/L2` only drop part-of-speech tags and keep the words used for retrieval;
- The state file is backed up before writing; the event log and the affinity score are left untouched;
- Migration script: `node scripts/cleanup-tags.mjs <state.json> [--apply]`.

## Recall

`affinity_recall` is manual recall: given a person and a question, it returns relevant memories, knowledge, attitude, and priority.

Recall is not "the less the better". The goal is **the information that should be used gets in, and information that is not relevant does not**:

1. First bucket by positive/negative/background, each bucket has a candidate cap;
2. Score by relevance, priority, time range, emotion tags, and tag hits;
3. Anything below the relevance threshold is not injected;
4. Priority decides expansion depth: `L0` detail / `L1` summary / `L2` background / `L3` title;
5. Important events can expand as a "critical hit", but each round has a budget.

### Auto-recall budget (v0.39)

Auto-recall injects a short "what comes to mind" block before each round of user messages, with a budget based on question complexity:

- Short small talk: at most 5 lines by default;
- Complex questions, explicit recall ("do you remember", "what we settled before"): at most 8 lines by default;
- Candidates are first taken at `autoRecallTopK=8`, then compressed to budget and deduplicated;
- The total character budget defaults to 1200, and a single summary is truncated to 180 characters by default;
- Auto-recall passes an **absolute relevance gate** (`autoRecallRelevance=0.12`) first, then looks at the score;
- A high-priority but irrelevant old memory cannot use its "high score" to squeeze out genuinely relevant knowledge;
- Short queries may fall back to query coverage, so that a short and specific match like "project rule #7" is not missed just because cosine similarity is low.

Related config: `autoRecallThreshold` / `autoRecallRelevance` / `autoRecallTopK` / `autoRecallMaxLines` / `autoRecallSimpleLines` / `autoRecallMaxChars` / `autoRecallSummaryChars`.

## Knowledge system

Knowledge is a **derived index**, not a second affinity score, and not a person card.

- Separate log: `knowledge_base.jsonl`, one entry per line, append-only;
- Each entry carries a `source_event_id` / `derivedFrom` evidence chain that leads back to the source memory;
- `scope`: `project` (project rules/decisions), `person` (reusable conclusions about a person), `general` (general facts);
- `kind`: `rule` / `preference` / `fact` / `decision` / `lesson` / `other`;
- `topic`: the grouping topic for the same kind of knowledge; `knowledgeGroups()` is only a projection and is not stored as a separate table;
- A recurring `key` merges and raises confidence; if the text changes, the old version is `superseded` and the new version inherits the evidence;
- Near-identical texts without a `key` merge by similarity; when negation words are present, no wrong merge is made;
- Lifecycle: rules/decisions do not decay over time; preferences/facts can become `dormant`; a vanished source memory makes them `stale`; a genuinely deleted person card makes them `orphaned`; normal knowledge is never hard-deleted;
- Knowledge never changes the affinity score; recalling knowledge only raises `useCount` / stability, and never pushes affinity up in return.

### A person card is not knowledge

Person cards live in `state.persons` and store: ID/source, display name, relation, card type, source branch, notes, affinity-target flag, affinity score, priority, status, judgment count, temporary information.

- `scope=person` knowledge is "a conclusion about this person", not a person card;
- Creating knowledge does not automatically create a person card; `learnKnowledge` reports `unknown person` when it meets someone who does not exist, which is a guard against mistakes;
- A normal `affinity_observe` ensures the person card exists before writing knowledge, so the tool flow never hits that error;
- Archiving a person card does not delete knowledge; only a genuine removal from `state.persons` turns the knowledge `orphaned`;
- A relationship card can be set `affinityTarget=false` (another instance, for example); it only means "how I understand her", takes no part in affinity computation, and is not her self-definition;
- **Person cognition/profile (personality, communication style, understanding of the relationship) is an independent layer**, with explicit writes and recall since v0.42; do not conflate it with `scope=person` knowledge.

## Side memory (v0.41)

Side memory is another instance's recall about a person — for example, an instance on another machine that remembers its master.

- Separate file `side_memories.jsonl`, append-only;
- Each entry carries `origin_person_id` / `origin_branch` / `source_memory_id`, so its source can be traced;
- `source_type=sister`, `read_only=true`, does not enter `state.memories`;
- Takes no part in affinity, emotion, priority, continuous zero-change, or memory counts;
- On recall it is marked `[side · companion]` or "side memory", and cannot pass itself off as a local direct memory;
- By default only the other instance's `direct/event` memories are imported, and background compression is not imported, to avoid dozens of duplicated daily entries;
- Import script `scripts/import-twin-side-memories.mjs` is dry-run by default, writes only with `--apply`, and backs up `state.json` and `side_memories.jsonl` before writing.

## Person cognition v0 (v0.42)

Person cognition is "how I currently understand this person"; it is not knowledge, not a person card, and not a factual verdict.

- Separate file `cognition.jsonl`, append-only; a new version under the same `key` replaces the old one, the old one is kept as `superseded`, and it can be withdrawn with `archive`;
- Each entry needs at least one piece of real evidence (the id of a memory / knowledge / side_memory / testimony);
- `confidence` is capped at 0.75; when `coverage=low` the text must carry a "currently/temporarily" qualifier;
- It records the affinity and mood at generation time (`affinity_at_synthesis` / `mood_at_synthesis`), a reminder that it may carry a filter;
- On recall it is marked `[my understanding]`, and the runtime context carries at most 1 entry; it is not treated as fact and does not override direct memory;
- v0 **does not mechanically change the affinity delta**: cognition affects interpretation, not direct scoring;
- See `COGNITION.md` for the detailed design.

## Cognition candidates v0 (v0.48.0, read-only)

The first step of automatic extraction is not writing cognition automatically, but producing **candidates** first:

- The script `scripts/extract-cognition-candidates.mjs` scans events for explicit self-descriptions and relationship/boundary statements;
- It only produces a Markdown candidate table, with evidence id, date, type, and risk marker;
- It does not write `cognition.jsonl`, change affinity, or change facts; ordinary task plans ("I am going to work") are filtered out;
- Candidates still need a human/model to confirm them with `affinity_cognition` and supply evidence before they enter the cognition layer;
- Sensitive sentences such as twin memory exchange are flagged as risky and are not taken as conclusions automatically.

## Side cognition / testimony v0 (v0.43)

"Xiao 0 is actually a very good person" is not my direct memory, it is **an assessment someone else made**. It is recorded as testimony first, not treated as fact outright, and not added to affinity directly.

- Separate file `testimony.jsonl`, append-only; the target may not have a person card yet, in which case only the name is recorded;
- Each entry carries source, basis (seen with my own eyes / impression / also hearsay), direction, and initial confidence; unverified confidence is capped at 0.55;
- It shares exponential decay with ordinary memories, but at a higher multiplier: testimony defaults to `sideDecayMultiplier=6`, side memory defaults to `sideMemoryDecayMultiplier=2`;
- Testimony fades out in three layers, **source → assessment → name**:
  - Days 1–2: remember "heard you say Xiao 0 is a good person";
  - Day 3: only remember "Xiao 0 should be a good person", the source is forgotten;
  - Day 4: all that is left is "Xiao 0? Don't know them, don't remember hearing about them";
  - Day 5: only a blurred name remains; after that it is no longer recalled automatically;
- On recall it is marked `[hearsay · unverified]` / `confirmed` / `contradicted`, and does not pass itself off as direct memory;
- Later direct evidence allows `verify`: support only raises the confidence of the testimony and of the related person cognition, **it does not add affinity**;
- Testimony/side-memory decay only affects recall visibility; it does not delete files and does not change affinity, emotion, or priority;
- See `TESTIMONY.md` for the detailed design.

## Affinity bias v0 (v0.44)

Side evidence is affected by two layers of affinity at once, but both are only **weights**: not facts, and never a direct affinity gain.

### Target affinity → acquisition/recall attention

The more you like someone, the more easily you notice and recall side evidence about them.

- Attention multiplier: `1 + sideAttentionAffinityBias × affinity ratio`;
- Default `sideAttentionAffinityBias=0.2`, clamped to the range `0.8–1.2`;
- It only affects the relevance of testimony recall and side-memory recall; it does not change testimony confidence and does not change facts;
- When the target has no person card yet, the multiplier is `1`, and no affinity is granted out of thin air.

### Source affinity → testimony acceptance

The more you trust the person telling you something, the more seriously you take what they say.

- Initial confidence multiplier: `1 + sourceCredibilityAffinityBias × source affinity ratio`;
- Default `sourceCredibilityAffinityBias=0.15`, clamped to the range `0.85–1.15`;
- It is written at `record` time, and later changes in source affinity do not retroactively change that testimony;
- Unverified confidence is still capped at `0.55`; verification still only raises cognition/testimony confidence and adds no affinity;
- When the source has no person card, the multiplier is `1`.

> The "acquisition rate" here is a deterministic attention/recall weight, not a random draw; testimony still has to be recorded explicitly, the system does not scrape it from chats on its own.

## Emotion repetition saturation v0.45

When the same emotion tag repeats within a short window, later events of the same kind decay, and not every one of them counts affinity at full value.

- The window defaults to `continuousWindowMinutes=30` minutes;
- Only events of the same sign are considered, positive and negative separately;
- Repetition of the same event still goes through the original "event saturation" and does not also take an emotion-saturation hit;
- Different events count as one emotion repetition as long as they share an emotion tag;
- Factor: `max(saturationCap, 1 - saturationStep × count)`, default `max(0.5, 1 - 0.1 × count)`;
- 2nd time ×0.9, 3rd time ×0.8 … capped at ×0.5 from the 6th time on;
- Only `effectiveDelta` is affected; no memory is deleted and no history is changed;
- The log carries `emotion_saturation_*` fields, and `affinity_observe` shows "emotion tag repeated in short window ×0.8";
- The memory list shows the original `+1 → effective +0.9` and "emotion saturation ×0.9 (anticipation)", instead of only the original tier;
- `affinity_status` now also shows "today's background +X/10", to make the background quota easy to check.

> This is not the emotion itself becoming fake; it is that when the same emotion recurs within a short time, its marginal weight goes down.

### Memos and target profile (v0.50)

- Memos are stored separately in `state.memos`, and are not stuffed into ordinary memories or the work log; each carries `scope` (global/person), `personId`, importance, due time, status, and source knowledge.
- When derived from person knowledge they can only produce **person memos**; only derivation from general/project knowledge can produce **global memos**. Person memos do not automatically escalate to global, which keeps a "for the user" rule from being applied to other people.
- Every round of user messages additionally force-recalls 3–4 of them, ordering only within the memos: importance, boundary/rule, and imminent deadline first; ones far from their deadline are down-weighted, expired ones are heavily down-weighted but kept, and completed/cancelled ones no longer hold a slot.
- Creating, updating, completing, cancelling, and expiring a memo each write a `delta=0` `memo_event` audit row into the event log; reminders are recorded at most once a day. It does not enter `pendingZero`, adds no affinity, and takes no part in ordinary memory recall.
- The target profile is a read-only view: person card + person knowledge + person cognition + current state, with no new storage copied. A condensed summary is injected each round, explicitly labelled "my current understanding, not fact", and explicit statements in the current conversation take precedence.
- The profile only injects the currently configured target, never other people's profiles; automatic anchoring for multiple speakers in group chats is not wired up yet, and the session's `defaultPerson` is still what is used.

### Self profile (v0.54)

- The target profile is "how I understand others"; the self profile is "how I understand myself". The two do not share a store and do not share a set of evidence.
- The self profile has six sections: who I am, my tendencies, my preferences, my boundaries, what I have promised, and what I am doing now.
- Each entry must carry real evidence (the id of a `memory` or `knowledge`), and confidence is capped at `0.8`; absolutist or diagnostic words such as "essentially/always/is that kind of person" are not allowed.
- Writing the same `section + key` replaces the old text instead of adding a new entry; withdrawal is archival, not a hard delete.
- The self profile is **not a person card**: it does not create an affinity target, does not change affinity, and does not write into anyone's memory; `affinity_status` merely gains a `selfCount`.
- A small identity block is injected each round, taking at most one entry each from "who I am, tendencies, boundaries, promised, now"; nothing is injected when there are no entries. It is explicitly labelled "my current understanding of myself, not a verdict", and explicit statements in the current conversation take precedence.

## Tools

| Tool | Purpose |
| --- | --- |
| `affinity_observe` | Record one affinity event; can carry knowledge entries, emotion tags, importance, and a deadline |
| `affinity_recall` | Recall events/knowledge/cognition/testimony/side memory; supports `kind` / `topic` filtering |
| `affinity_memo` | Manage memos: list/add/update/done/cancel; when derived from knowledge it inherits level and target |
| `affinity_profile` | View the target profile: person card, person knowledge, my understanding (cognition), global principles |
| `affinity_self` | View/write/withdraw the self profile; not registered by default (currently disabled), data kept |
| `affinity_status` | View affinity, energy, mood, memory/knowledge/cognition/testimony/memo counts, log integrity |
| `affinity_person_card` | View/set a person's relationship card; can mark `affinity_target=false`, creates no event and changes no affinity |
| `affinity_cognition` | View/write/withdraw person cognition; must carry real evidence, confidence capped at 0.75 |
| `affinity_testimony` | Record/view/verify/archive side-cognition testimony; recorded as unverified first, verification only raises confidence |

The knowledge entries of `affinity_observe` support `text` / `scope` / `kind` / `topic` / `project` / `key` / `tags` / `source_event_id` / `derivedFrom`. Person knowledge requires the person card to exist already; the ordinary event flow creates the card automatically.

## Configuration

Config lives in `cordis.patch.yml`; the common keys:

| Key | Default | Description |
| --- | --- | --- |
| `defaultPerson` | `user` | Default person |
| `affinityMax` / `affinityMin` | `200` / `-200` | Affinity upper/lower bounds |
| `dailyZeroQuota` | `-1` | Daily cap on non-greeting zero events; `-1` means unlimited |
| `dailyGreetingQuota` | `3` | Daily cap on greeting zero events |
| `backgroundScale` | `0.5` | Week-settlement discount: quality × active days/7 × this value |
| `dailyBackgroundGainCap` | `10` | Legacy field, kept for compatibility; the new path no longer adds points per day |
| `backgroundBonus` | `1` | Legacy field, kept for compatibility; compression no longer adds affinity on the spot |
| `greetingBonus` | `0.5` | A small bonus within the greeting quota |
| `emotionV2Enabled` | `true` | Emotion v2 |
| `dailyMinEvents` | `3` | Related to the judgment source quota |
| `candidateCap` | `20` | Candidate cap per bucket |
| `injectTopK` | `5` | Final number of entries injected by manual recall |
| `relevanceThreshold` | `0.08` | Relevance threshold for manual recall |
| `autoRecallThreshold` | `0.22` | Score threshold for auto-recall |
| `autoRecallRelevance` | `0.12` | Absolute relevance gate for auto-recall |
| `autoRecallTopK` | `8` | Number of auto-recall candidates |
| `autoRecallMaxLines` / `autoRecallSimpleLines` | `8` / `5` | Line counts for complex/short auto-recall |
| `autoRecallMaxChars` / `autoRecallSummaryChars` | `1200` / `180` | Total character / per-summary cap |
| `memoRecallMin` / `memoRecallMax` | `3` / `4` | Number of memos force-recalled extra every round |
| `memoContextEnabled` | `true` | Whether to inject the memo block |
| `profileContextEnabled` | `true` | Whether to inject the target profile block |
| `selfProfileEnabled` | `false` | Master switch for the self profile; currently off at the user's request, data kept |
| `selfContextEnabled` | `true` | When the master switch is on, whether to inject the self-profile block |
| `sideAttentionAffinityBias` | `0.2` | Max shift of the attention weight for side evidence from target affinity |
| `sourceCredibilityAffinityBias` | `0.15` | Max shift of a testimony's initial confidence from source affinity |
| `continuousWindowMinutes` | `30` | Window for event/emotion repetition saturation |
| `saturationStep` | `0.1` | How much weight each repetition removes |
| `saturationCap` | `0.5` | Lower bound of the saturation factor |
| `personDecayPerDay` | `0.002` | Idle decay for a person |
| `personTTLDays` / `personHeardTTLDays` | `60` / `14` | Idle lifetime of a person card |
| `maxPersons` | `50` | Person card cap |
| `memorySpacingEnabled` / `memoryStabilityStep` | `true` / `0.25` | Ebbinghaus spacing effect: stability grows and decay slows after a recall |
| `idfEnabled` | `true` | Recall scoring uses IDF, so rare query words take priority |
| `tempImportanceClearHours` | `24` | Hours after which temporary importance is really zeroed |
| `eventClusterEnabled` / `eventClusterWindowHours` / `eventClusterMinShared` | `true` / `72` / `2` | Event cluster view (does not merge raw memories) |
| `cognitionGuardEnabled` | `false` | Profile anti-pollution: lower relationship/theme cognition confidence when there is only one piece of evidence |
| `cyberDeathEnabled` | `false` | Whether to enable relationship vitality decay; off by default |
| `cyberHalfLifeDays` | `75` | Base number of days for relationship vitality to halve; the actual half-life is scaled by interaction count and positive affinity, up to 240 days |
| `cyberFadingThreshold` / `cyberMemorialThreshold` | `0.35` / `0.12` | Where vitality must fall to enter "fading"/"memorial"; proportional, not a fixed number of days |
| `cyberDeathDays` | `0` | Legacy switch; above 0 it still enables the feature, but the number itself is no longer used as a death day count |
| `idleBlurEnabled` | `true` | The longer the idle time, the blurrier memories and cognition; on by default |
| `idleBlurStartDays` / `idleBlurDeepDays` | `14` / `120` | After how many days blurring starts, and after how many days it reaches the lowest clarity |
| `idleBlurMinClarity` / `idleBlurRecoveryStep` | `0.3` / `0.12` | Lowest clarity, and how much each sentence restores after coming back |
| `catchphraseShortHours` / `catchphraseLongDays` | `6` / `14` | Short/long dual windows for catchphrases |
| `catchphraseMinShort` / `catchphraseMinLong` | `2` / `3` | The thresholds the dual windows must pass |

See `DEFAULT_OPTIONS` in `engine.js` for the complete defaults.

## Integrity

- `event_log.jsonl` is a hash chain, and `verifyIntegrity()` checks both the chain and the `compressedLogIds` pointers of memories;
- Old pointers from before the hash chain began are recorded separately as `legacyPointerGaps` and do not count as current corruption;
- Deleting or rewriting `event_log.jsonl` or `conversation_log.jsonl` destroys evidence and is not allowed;
- When a historical summary has to be changed, the original text is kept in `legacySummary` and only the display layer is changed.

## Development

```powershell
node --test test/*.test.mjs
```

Test coverage: zero judgment, event saturation, emotion tag repetition saturation, zero-event buffering/day-settlement merging/no count cap, logical day, week-settlement coverage, recall budget/relevance gate, knowledge lifecycle/merging/orphans, side-memory isolation, person cognition evidence/confidence/supersede/archive, testimony layered forgetting and affinity bias, person cards, catchphrase dual windows, event clustering, IDF, spacing effect, temporary importance zeroing, profile anti-pollution, self-profile evidence/cap/replacement/archive, cyber death, plugin hooks, log integrity.

## Session boundaries (v0.58.0)

Three words written plainly as they are, so no promo copy leads you astray:

- `session`: **one session, one set of data**. Each session directory has its own `state.json`, `event_log.jsonl`, `knowledge_base.jsonl`, and so on (see the `store.js` constructor), so switching to another session reads a different set of memories.
- `branch`: for now it is only a source label on the person card, marking which branch the card came from; it does not constitute a shareable memory namespace.
- `global`: **there is no global layer yet**. The self profile is stored in the current session's `state.json` and is not inherited automatically by a new session; `affinity_session_link` only stores the metadata "these two sessions are linked", it does not copy memories and does not merge affinity.

Building a global layer would mean doing identity mapping, concurrent writes, transactional consistency, conflict merging, and permission boundaries together; merely pointing two paths at the same file is not multi-session sharing.

## Known boundaries

- Auto-recall is still local lexical relevance plus rule-based scoring, not a semantic model; short queries fall back to coverage, long sentences can still miss recalls;
- Person cognition still only supports explicit writes; v0.48.0 added a read-only candidate scan, but it does not commit automatically and there is no mechanical bias on the affinity delta;
- Catchphrase dual windows are implemented as short 6 hours / long 14 days, but they only accumulate from user messages and do not change affinity in return;
- Legacy tag cleanup has been run once and the script is kept, but it is not part of automatic migration;
- The substantive B1 migration of legacy background has been run once: 38 legacy batches were compressed into 8 substantive day records + 1 ungrouped record, and the original 37 rows are kept marked `migrated`; the backup is at `state.json.pre-b1-*`.
- Profile anchoring for multiple speakers in group chats is not wired up yet; injection currently follows the session's `defaultPerson` and never injects other people's profiles.
- The self profile lives in the current session's `state.json` and is not inherited automatically by a new session; cross-session global identity sync has not been done.

## Changes in v0.58.0

- The hero visual is replaced by a character reference image: a full-body portrait profile card on the right, a chibi sticker and a one-line profile note in the lower left; the warm paper background, dot grid, editorial typography, and bento cards are kept.
- The portrait and the chibi sticker are cropped locally from the reference image and embedded into `client.js` as data URIs; no network, no external generation model; the white-background portrait blends into the light-blue profile card with a blend mode.
- A whale blue `#4e5fc2` joins the single orange: the eyebrow rule, identity pill, heading dots, body left rule, portrait card, and archive stamp all become blue; orange is kept only for "relationship profile" and a few accents.
- The copy moves to an archive tone: the eyebrow reads "Relationship Profile", the identity bar reads "Resident Archive Room", and the body reads "Every approach, every silence, is filed into this blue-covered archive".
- The chibi sticker keeps its hover and click bounce; the cropped right hand fades out through a soft mask to avoid a hard edge. Below 980px the hero is hidden and the body returns to a single column.
- Version 0.57.1 → 0.58.0; engine tests still 155 passing.

## Changes in v0.57.1

- The sidebar menu now uses one uniform scale for the whole group: Plugins, Automated Tasks, Affinity, WorkBuddy, More all become 28px icons, 16.5px text, 46px row height; the "Affinity" item is no longer the only one enlarged.
- On mount the icon walks up from itself to the shared menu container, marks it `data-affinity-panel-group`, and enlarges the whole group with scoped CSS; this cleans up the single-row enlargement skew from 0.57.0.
- Version 0.57.0 → 0.57.1; engine tests still 155 passing.

## Changes in v0.57.0

- Session switching no longer uses the native select: it is a button with a background and a border, opening a custom session list that highlights the current session and shows each session's short ID, affinity, and memory count; clicking empty space or pressing Escape closes it.
- The relationship card's "Rename / Archive this card" changes from underlined text to two clear buttons; both open a confirmation dialog first, rename can prefill the input, and archive uses a danger color and states that "memories and affinity are both kept".
- Type sizes are re-calibrated: log times, pagination, notes, and tags no longer use 9–10.5px small text; body text is 13–14px, secondary text 11.5–13px, the smallest labels 11px. The gap between headings and body is reduced, with hierarchy carried by weight and color rather than extreme sizes.
- Secondary text on the light paper background now uses a firmer `--aff-quiet` (72% of the main text color), fixing the greyish, hard-to-read look on the dot grid; small labels on the dark relationship card are separately changed to cream.
- The sidebar "Affinity" icon changes from a small outline heart to a 32-viewport little card illustration: cream base, orange heart, ink line, and a green track dot, the same visual language as the picture-style icons in the page.
- Version 0.56.0 → 0.57.0; engine tests still 155 passing.

## Changes in v0.56.0

- Full visual rework of the page: oversized headings, paper dot-grid background, thin-line large circles, warm editorial typography; the storage path is no longer shown.
- Person cards widen into a horizontal profile rail, with search and an "all people" dialog; many people can still be scrolled horizontally.
- Each of the six statistic cards is a picture-style icon card, click to see the breakdown; the memory store collapses into one summary card (positive/negative/background/recall breakdown), click to enter the full list, then click a single entry to see summary, settlement, tags, and raw detail.
- Understanding becomes a dark quote card, nested by kind; reusable knowledge is collected into category cards by topic and memos by type, click to open and choose.
- Parameter settings move from an inline long list to a top-right button plus dialog; recent logs stay in an appendix, with memo audits collapsed by default.
- The relationship card (companion) shows no affinity number and takes no part in affinity computation; only the statement "how I understand the other person" is kept.
- Version 0.55.1 → 0.56.0; engine tests still 155 passing.

## Changes in v0.55.1

- The user asked for the self profile to be disabled first, not deleted; `selfProfileEnabled` now defaults to off.
- While it is off: the `affinity_self` tool is not registered, "who I am" is not injected, `selfCount` is 0 in status, and the UI shows no "who I am" card.
- The existing 5 self-profile entries remain intact in `state.self.entries` and have not been deleted; they will be redesigned once the user says how it should be changed.
- Added two tests, "disabled but data kept" and "tool not registered by default"; all 155 pass.

## Changes in v0.55

- Four visualization pieces added: self profile, reusable knowledge, memos, session links; all read from the same status endpoint, with no extra copy stored.
- The self profile expands by six sections and shows confidence and evidence count; reusable knowledge shows kind/topic/confidence; memos show person/global, boundary/rule/task, due time, and importance.
- Recent logs collapse `memo_event` audit rows by default; tick "show memo audits" to expand them, so memo reminders no longer drown out memory events.
- All new cards are read-only; writes still go through tools such as `affinity_self` / `affinity_memo`, so the UI cannot bypass evidence validation.
- Version 0.54.0 → 0.55.0; engine tests still 153 passing.

## Changes in v0.54

- New self profile: six sections (who I am, tendencies, preferences, boundaries, promised, what I am doing now), stored separately from your own target profile and not sharing the person card.
- Each entry must have real evidence (the id of a `memory` or `knowledge`), confidence capped at `0.8`; absolutist or diagnostic words such as "essentially/always/is that kind of person" are forbidden.
- Writing the same `section + key` replaces the old text; withdrawal is archival, not a hard delete.
- The self profile does not change affinity, does not create a person, and does not write anyone else's memory; `affinity_status` merely gains a `selfCount`.
- A small identity block is injected each round, at most five short sentences; nothing is injected when there are no entries. It is explicitly labelled "my current understanding of myself, not a verdict".
- Added the `affinity_self` tool (tools 11 → 12) and three self-profile tests; all 153 pass.

## Changes in v0.53

- Ran an ageing drill on the current real memories and found two problems: dropping a layer within one month was too abrupt; the title layer showed a pile of tags ("moved / being seen") rather than a title.
- Slowed the curve: it starts at fourteen days and only reaches the lowest clarity at one hundred and twenty days; at thirty days it is basically clear, at sixty days it drops one layer, at ninety two layers, and at one hundred and twenty it bottoms out.
- The title layer becomes a real title: it takes the first part of the event summary instead of using tags as a title; something like "my things, he won't change them" is what counts as a recallable clue.
- Added a "the title layer is not a pile of tags" test; all 150 pass.

## Changes in v0.52

- New "idle blur": after more than fourteen days without contact, memory detail starts to blur; at one hundred and twenty days it reaches the lowest clarity. It is not deletion — the same thing is just given a shallower layer.
- Layers drop one at a time: what could give detail now gives only a summary, what could give a summary now gives only a title; zero events and background were shallow to begin with and do not become deep again.
- The number of recalled entries shrinks with clarity: both ordinary retrieval and auto-recall shrink, keeping at least one entry.
- Person cognition blurs the same way: displayed confidence goes down, only part of the text is kept, and the number of recalled entries shrinks too; the cognition in storage is unchanged.
- Coming back does not suddenly remember everything: each sentence restores one step, going from the lowest clarity gradually back to full; the first sentence is still blurry.
- On by default; turn it off if you do not want it. Four new config keys: start days, minimum days, minimum clarity, and recovery per sentence.
- Added two engine tests: recall layer/count/recovery per sentence, and cognition blurring; all 149 pass.

## Changes in v0.51

- Cyber death no longer uses "a fixed number of days" as the death line: relationship vitality starts at 1 and decays exponentially by half-life, and active, fading, and memorial are vitality ranges, not calendar days.
- The half-life lengthens with the relationship's own strength: the more interactions and the higher the positive affinity, the longer the half-life, up to 240 days. This way a frequently contacted person and an occasional one do not share the same death day.
- Thresholds remain proportions: vitality falling to 0.35 enters fading, falling to 0.12 enters memorial; it is non-linear and does not bounce around the threshold.
- New interactions still pull the state back to active; no memory is deleted, no person card is cleared, no affinity is changed.
- Off by default; turn it on with `cyberDeathEnabled: true`. Legacy `cyberDeathDays > 0` is still accepted as an on switch, but the value is no longer used as a threshold.
- Added an engine test, "a strong relationship has a longer half-life"; all 147 pass.

## Changes in v0.50

- New memo layer: `state.memos`, `affinity_memo`, 3–4 force-recalled memos per round, due/expiry down-weighting, and completion/cancellation leaving the permanent slot.
- The memo layer inherits from its source knowledge: person knowledge can only produce person memos, while general/project knowledge is what can produce global memos; there is no automatic escalation.
- The memo lifecycle writes `delta=0` `memo_event` audit rows, which do not enter zero-event buffering and do not change affinity.
- New read-only target profile view: aggregates the person card, person knowledge, person cognition, and global principles; a condensed summary is injected each round, with no copied storage, no memory writes, and no recall counts.
- Both the profile and memos explicitly say "the current conversation comes first"; there is no self-pollution: a profile cannot serve as new evidence.
- Tools 9 → 11: added `affinity_memo`, `affinity_profile`; 146 tests passing.

## Changes in v0.49

- B2: person cards support `rename` / `delete` (archival, memories are not hard-deleted); `affinity_person_card` gains the corresponding actions.
- B3: `affinity_session_link` supports list/link/unlink for session links; a link is only metadata, it does not copy memories and does not merge affinity.
- B4: `affinity_catchphrase` and the status page expose the catchphrase dual windows; the short window looks at recent usage, the long window at long-term habit, and only passing both makes it `dual_window`.
- C1: event clustering is only a view for recall/status, `clusters` does not merge raw memories.
- C2: recall scoring is multiplied by IDF, so rare words are no longer drowned out by common ones; `idf_factor` is visible in the results.
- C3: a successful recall writes `stabilityDays`, and decay slows according to stability (the spacing effect) rather than repeating exponential decay.
- C4: temporary importance actually zeroes once it passes `tempImportanceClearHours`, and does not come back to life on the next read.
- C5: `cognitionGuardEnabled` prevents pollution from a single piece of evidence; off by default, so existing cognition is not quietly pushed down.
- C6: `cyberDeathDays` cyber-death state machine; off by default, fading/memorial are configurable, and no memory is ever deleted.
