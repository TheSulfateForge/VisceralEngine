// ============================================================================
// ENGINE_CONFIG.TS — Centralized Tuning Constants
// v1.13: Gathered from simulationEngine.ts, contentValidation.ts,
//        characterDelta.ts, bioEngine.ts, promptUtils.ts
// ============================================================================

import type { CalendarConfig } from '../types';

// ---------------------------------------------------------------------------
// Entity Status Lifecycle (v1.14)
// ---------------------------------------------------------------------------

/** Turns without mention before NEARBY → DISTANT. */
export const ENTITY_NEARBY_DECAY_TURNS = 3;
/** Turns without mention before DISTANT → MISSING. */
export const ENTITY_DISTANT_DECAY_TURNS = 8;

// ---------------------------------------------------------------------------
// Location Proximity Graph (v1.14)
// ---------------------------------------------------------------------------

/** Triangle inequality tolerance factor (1.2 = 20% slack). */
export const TRIANGLE_INEQUALITY_TOLERANCE = 1.2;
/** Maximum travel time (minutes) for instant NPC presence. */
export const MAX_INSTANT_TRAVEL_MINUTES = 30;
/** Default minutes per turn for distance→ETA conversion. */
export const DEFAULT_MINUTES_PER_TURN = 15;

// ---------------------------------------------------------------------------
// Calendar (v1.23) — 360-day year, 12×30-day months, 4×90-day seasons.
// `totalMinutes` remains the canonical substrate; calendar fields are derived
// from it. World seeds may override via an optional `calendar` field on the
// world state (GameWorld.calendar); otherwise this default applies.
// ---------------------------------------------------------------------------

export const DEFAULT_CALENDAR: CalendarConfig = {
    daysPerYear: 360,
    monthsPerYear: 12,
    daysPerMonth: 30,
    seasonsPerYear: 4,
    daysPerSeason: 90,
    seasonNames: ['spring', 'summer', 'autumn', 'winter'],
    minutesPerDay: 1440,
};

// ---------------------------------------------------------------------------
// Threat Seed Pipeline
// ---------------------------------------------------------------------------

/** Maximum concurrent emerging threat seeds. */
export const THREAT_SEED_CAP = 3;

/** Turns at ETA ~1 before auto-expiry triggers. */
export const MAX_CONSECUTIVE_ETA_ONE = 3;

/** v1.47: Sleep is not a safe zone. A threat ETA normally advances one per
 *  turn, and a whole night of sleep is ONE turn — so a hostile three turns out
 *  could never reach a sleeper; it arrived three turns after they woke. On a
 *  sleep turn the countdown instead advances one tick per this many minutes
 *  slept (an 8-hour night = 8 ticks). */
export const SLEEP_MINUTES_PER_ETA_TICK = 60;

/** v1.47: Ticks in a full night (TIME_CAPS.SLEEP_MAX / SLEEP_MINUTES_PER_ETA_TICK,
 *  rounded down). A live threat at or under this ETA when the player goes to
 *  sleep reaches them during the night; the prompt names it so the narrator can
 *  cut the sleep short, and the engine accepts ETA 0 for it on that turn. */
export const SLEEP_ETA_WINDOW_TICKS = 9;

/** Minimum turns a lore entry must exist before threats can cite it. (v1.12 SE-6) */
export const LORE_MATURATION_TURNS = 3;

/** Maximum threat-tier points allowed per sliding window. (v1.12 SE-10)
 *  Tier points: Individual=1, Professional=2, Faction=3, Elite=5. */
export const ESCALATION_BUDGET_MAX = 8;

/** Sliding window size (in turns) for escalation budget. */
export const ESCALATION_WINDOW_TURNS = 10;

/** Minimum turns for information propagation between entities. (v1.12 SE-7) */
export const INFO_PROPAGATION_MIN_TURNS = 3;

/** Probability that a hostile NPC traversing hazardous area suffers attrition. (v1.12 SE-9) */
export const NPC_ATTRITION_CHANCE = 0.35;

/** Consequent hooks generated when a hook is consumed. (v1.12 SE-4) */
export const CONSEQUENT_HOOKS_PER_CONSUMPTION = 2;

// ---------------------------------------------------------------------------
// v1.17: Threat Denial Suppression + Global Cooldown
// ---------------------------------------------------------------------------

/** Origin Gate denials before an entity is auto-suppressed from future threats. // v1.19: Raised from 3 → 6 to prevent premature permanent suppression of factions */
export const DENIAL_SUPPRESSION_THRESHOLD = 6;

/** Maximum entries in the denial tracker before oldest are pruned. */
export const DENIAL_TRACKER_MAX_ENTRIES = 50;

/** v1.19: Turns before a re-seed block expires. Lowered from 10 to allow faster faction reuse. */
export const RESEED_BLOCK_TURNS_V19 = 5;

/** Turns of global threat cooldown after a threat arc concludes (all threats → 0). */
export const THREAT_ARC_COOLDOWN_TURNS = 5;

/** Cumulative Origin Gate denials in a sliding window that trigger a global cooldown. */
export const DENIAL_COOLDOWN_TRIGGER = 12; // v1.19: Raised from 8 — prevents premature engine shutdown

/** Turns of global cooldown triggered by cumulative denials. */
export const DENIAL_COOLDOWN_TURNS = 3; // v1.19: Lowered from 5 — cooldown is shorter but triggers later

/** Extra cooldown turns added when player input contains downtime keywords during active cooldown. */
export const DOWNTIME_COOLDOWN_EXTENSION = 2;

/** Maximum global cooldown duration (prevents runaway extension). */
export const THREAT_COOLDOWN_MAX = 20;

// ---------------------------------------------------------------------------
// Faction Exposure
// ---------------------------------------------------------------------------

/** Minimum exposure score required for a faction to seed threats. */
export const EXPOSURE_THRESHOLD_FOR_THREAT = 20;

/** Exposure earned when a faction NPC directly observes the player. */
export const EXPOSURE_DIRECT_OBSERVATION = 15;

/** Exposure earned when the player takes a notable public action. */
export const EXPOSURE_PUBLIC_ACTION = 10;

/** Exposure decay per turn when no new observations occur. */
export const EXPOSURE_DECAY_PER_TURN = 2;

// ---------------------------------------------------------------------------
// v1.28: Exposure is ADVERSARIAL intelligence, not attention
// ---------------------------------------------------------------------------
// Exposure exists to answer one question: "has this party learned enough about
// the player to credibly move against them?" It was previously awarded to ANY
// NPC whose world_tick action contained a watching verb ("watches", "observes",
// "notices"...), with no relationship check at all. The practical result was
// inverted targeting: allies who share the most screen time with the player —
// family, protectors, love interests — accumulated exposure fastest and became
// the only entities in the world legally permitted to source a threat, while
// genuine antagonists operating offscreen stayed below the threshold and were
// gate-blocked from ever acting.
//
// A mother watching her son with concern is not intelligence-gathering.
// Exposure accrual is now scaled by disposition.

/** Exposure multiplier for NEMESIS / HOSTILE observers — full rate. */
export const EXPOSURE_WEIGHT_HOSTILE = 1.0;

/** Exposure multiplier for COLD observers — they may yet turn. */
export const EXPOSURE_WEIGHT_COLD = 0.6;

/** Exposure multiplier for NEUTRAL / unknown observers — ambient awareness. */
export const EXPOSURE_WEIGHT_NEUTRAL = 0.35;

/**
 * Exposure multiplier for WARM / ALLIED / DEVOTED observers.
 * Zero by design: an ally's attention is not surveillance, and letting it
 * accrue is what made the player's own family the highest-scoring threat
 * source in the world.
 */
export const EXPOSURE_WEIGHT_ALLIED = 0;

/** Relationship levels treated as allied for exposure and reminder gating. */
export const ALLIED_RELATIONSHIP_LEVELS = ['WARM', 'ALLIED', 'DEVOTED'] as const;

/** Relationship levels treated as adversarial for reminder gating. */
export const ADVERSARIAL_RELATIONSHIP_LEVELS = ['HOSTILE', 'NEMESIS'] as const;

// ---------------------------------------------------------------------------
// v1.28: Unvalidated threat retention
// ---------------------------------------------------------------------------

/** Maximum concurrent 'unvalidated' continuity anchors retained. */
export const UNVALIDATED_THREAT_CAP = 3;

/** Turns an 'unvalidated' threat is retained before it self-expires. */
export const UNVALIDATED_THREAT_MAX_TURNS = 6;

// ---------------------------------------------------------------------------
// v1.28: relationship_level ratchet
// ---------------------------------------------------------------------------
// relationship_level was fully model-owned: re-declared from scratch every turn
// with no engine anchor, so long-established allies silently reverted to
// NEUTRAL whenever the model omitted or mis-guessed the field. Movement is now
// capped so a bond has to be walked down, not teleported.

/** Maximum steps along RELATIONSHIP_LEVELS a single turn may move an entity. */
export const RELATIONSHIP_MAX_STEPS_PER_TURN = 1;

// ---------------------------------------------------------------------------
// Hidden Registry
// ---------------------------------------------------------------------------

/** Maximum lines retained in the hidden registry before trimming. */
export const MAX_REGISTRY_LINES = 60;

// ---------------------------------------------------------------------------
// Time Caps (minutes per turn)
// ---------------------------------------------------------------------------

export const TIME_CAPS = {
    AWAKE_MAX: 120,
    SLEEP_MAX: 540,
    COMBAT_MAX: 30,
    SOCIAL_MAX: 15,       // v1.19.1: Hard cap for SOCIAL scene mode dialogue turns
} as const;

// v1.21: Per-mode time caps for the orthogonal time-velocity ladder. When a
// turn's time_mode is known, calculateTimeDelta uses these caps instead of the
// scene-mode-derived TIME_CAPS above. MONTAGE is calendar-bounded (one 360-day
// year) rather than truly uncapped, to avoid runaway clock advances.
export const TIME_MODE_CAPS: Record<string, number> = {
    TICK: 30,
    SCENE: 120,
    ACTIVITY: 1440,    // one day
    REST: 540,         // sleep window
    MONTAGE: 518400,   // 360 days (one calendar year)
};

/** v1.19.1: Default time when AI returns 0 or undefined during non-sleep turns. */
export const TIME_FLOOR_MINUTES = 1;

// ---------------------------------------------------------------------------
// Memory & Lore
// ---------------------------------------------------------------------------

/** Maximum memory fragments retained in storage.
 *  v1.22: Raised from 40 → 200. Storage is local; only ~20 memories ever get
 *  injected into a given prompt (see MODEL_CONTEXT_PROFILES.memoryLimit).
 *  A larger pool means RAG has more material to draw from for niche callbacks
 *  ("the priest mentioned 60 turns ago") without inflating per-turn tokens.
 *  When the pool fills, autoConsolidateMemory clusters near-duplicates first;
 *  evictBySalience is the fallback when consolidation can't free enough room.
 */
export const MEMORY_CAP = 200;

/** v1.22: Tags on a MemoryItem that flag it as "always-pinned" — these are
 *  injected into context regardless of relevance or recency. Keep this list
 *  short; over-tagging defeats the purpose. */
export const PINNED_MEMORY_TAGS: readonly string[] = [
    'vow', 'oath', 'debt', 'reveal', 'death',
    'identity', 'betrayal', 'romantic', 'kill',
] as const;

/** v1.22: Default salience when the model omits the field on a new memory. */
export const DEFAULT_MEMORY_SALIENCE = 2;

/** v1.22: Salience at or above this counts as "pinned" even without a tag. */
export const PINNED_MEMORY_SALIENCE_THRESHOLD = 4;

/** Jaccard similarity threshold for memory deduplication. */
// v1.20: Lowered from 0.55 to 0.42. The AI frequently rephrases the same event
// with varied vocabulary (e.g. "shattered a Golem with Kinetic Resonance" vs
// "used Kinetic Resonance to disintegrate a Golem's arm"), producing Jaccard
// scores of 0.45-0.55 that slip past the old threshold. 0.42 catches these
// while remaining above the 0.40 consolidation cluster threshold.
export const MEMORY_SIMILARITY_THRESHOLD = 0.42;

/** Jaccard similarity threshold for lore deduplication. */
export const LORE_SIMILARITY_THRESHOLD = 0.60;

/** Tighter threshold when two lore entries share a topic prefix. (v1.5 FIX 8) */
export const LORE_SAME_TOPIC_SIMILARITY_THRESHOLD = 0.45;

// ---------------------------------------------------------------------------
// Bio Engine
// ---------------------------------------------------------------------------

/** Hard ceiling multipliers — AI cannot set bio modifiers above these values. */
export const BIO_MODIFIER_CEILING = {
    calories: 3.0,
    hydration: 3.0,
    stamina: 3.0,
    lactation: 5.0,
} as const;

/** Rate at which bio modifiers decay toward baseline (1.0) per tick. */
export const BIO_MODIFIER_DECAY_RATE = 0.05;

// ---------------------------------------------------------------------------
// Character Delta (Condition Management)
// ---------------------------------------------------------------------------

/** Condition count above which the prune gate activates. */
export const CONDITION_PRUNE_THRESHOLD = 25;

/** Minimum removals this turn before any additions when above prune threshold. */
export const MIN_REMOVALS_BEFORE_ADD = 3;

/** Hard cap — no condition additions whatsoever at or above this count. */
export const CONDITION_HARD_CAP = 40;

/** Jaccard threshold for condition semantic deduplication. */
export const CONDITION_SIMILARITY_THRESHOLD = 0.50;

// ---------------------------------------------------------------------------
// RAG Engine
// ---------------------------------------------------------------------------

/** Default max lore entries injected into prompt context. */
export const RAG_LORE_LIMIT = 8;

/** Default max entity entries injected into prompt context. */
export const RAG_ENTITY_LIMIT = 6;

// ---------------------------------------------------------------------------
// v1.27: Mention Sentinel + World Roster (dormant-tier NPC/lore recall)
// ---------------------------------------------------------------------------

/** Max dormant entities the sentinel may hydrate to full blocks per turn.
 *  Caps token blowup when the model name-drops half the cast in one scene. */
export const SENTINEL_ENTITY_HYDRATION_LIMIT = 4;

/** Max lore entries an exact keyword hit may force-inject per turn,
 *  over and above the RAG-selected set. */
export const SENTINEL_LORE_FORCE_LIMIT = 3;

// ---------------------------------------------------------------------------
// Summarization
// ---------------------------------------------------------------------------

/** Summarize history every N turns. */
export const SUMMARIZATION_INTERVAL = 20;

// ---------------------------------------------------------------------------
// v1.21: Model-Adaptive Context Profiles
// ---------------------------------------------------------------------------
// Lite models have reduced instruction-following capacity and shorter effective
// attention spans. Sending 30 messages of history + 63KB system instructions
// overwhelms them, causing context drift by turn 10-15. These profiles scale
// context aggressively based on model capability.

export interface ModelContextProfile {
  /** Max chat messages retained in history sent to the API. */
  maxHistory: number;
  /** Turns between automatic history summarization. */
  summarizationInterval: number;
  /** Max memory items injected into prompt (others dropped by recency). */
  memoryLimit: number;
  /** Override RAG lore retrieval limit. */
  loreLimitOverride?: number;
  /** Override RAG entity retrieval limit. */
  entityLimitOverride?: number;
  /** How many recent messages to keep at full length (older ones get compressed). */
  recentFullMessages: number;
  /** Max characters for compressed (older) history messages. */
  compressedMessageLength: number;
  /** RAG lookback: how many recent model responses to analyze for relevance. */
  ragLookback: number;
}

export const MODEL_CONTEXT_PROFILES: Record<string, ModelContextProfile> = {
  'gemini-3-flash-preview': {
    maxHistory: 30,
    summarizationInterval: 20,
    memoryLimit: 40,
    recentFullMessages: 10,
    compressedMessageLength: 500,
    ragLookback: 5,
  },
  'gemini-3.1-flash-lite': {
    maxHistory: 30,
    summarizationInterval: 20,
    memoryLimit: 40,
    loreLimitOverride: 6,
    entityLimitOverride: 5,
    recentFullMessages: 10,
    compressedMessageLength: 500,
    ragLookback: 6,
  },
  'gemini-2.5-flash': {
    maxHistory: 30,
    summarizationInterval: 20,
    memoryLimit: 40,
    recentFullMessages: 10,
    compressedMessageLength: 500,
    ragLookback: 5,
  },
  // v1.49: OpenRouter — 1M context, full-strength model; same budget as
  // gemini-3-flash-preview.
  // v1.58: 30 → 50 messages (25 exchanges), the newest 20 at full length
  // (was 10). Est. +8–10K prompt tokens per turn, mostly cached; at 2026-11
  // usage (~$0.03/M blended) about +$2/month.
  'deepseek/deepseek-v4.1-flash': {
    maxHistory: 50,
    summarizationInterval: 20,
    memoryLimit: 40,
    // v1.67: 20 → 50 — the whole window at full length. Older messages were
    // cut to 500 characters, which removed the terms an NPC had stated from
    // the prompt exactly when the player quoted them back.
    recentFullMessages: 50,
    compressedMessageLength: 500,
    ragLookback: 5,
  },
  'gemini-2.5-flash-lite': {
    maxHistory: 14,
    summarizationInterval: 10,
    memoryLimit: 15,
    loreLimitOverride: 6,
    entityLimitOverride: 5,
    recentFullMessages: 6,
    compressedMessageLength: 300,
    ragLookback: 6,
  },
};

/** Default profile when model name is unknown. */
export const DEFAULT_CONTEXT_PROFILE: ModelContextProfile = {
  maxHistory: 20,
  summarizationInterval: 15,
  memoryLimit: 25,
  recentFullMessages: 8,
  compressedMessageLength: 400,
  ragLookback: 5,
};

/** Resolve the context profile for a given model name. */
export const getContextProfile = (modelName: string): ModelContextProfile =>
  MODEL_CONTEXT_PROFILES[modelName] ?? DEFAULT_CONTEXT_PROFILE;

// ---------------------------------------------------------------------------
// Prompt Construction
// ---------------------------------------------------------------------------

/** v1.19: Keywords that signal explicit sleep intent (not just rest).
 *  Used to trigger the dream/nightmare sequence system when trauma ≥ 60. */
export const SLEEP_KEYWORDS: readonly string[] = [
    'sleep', 'pass out', 'bed down', 'go to bed', 'doze off',
    'drift off', 'fall asleep', 'turn in', 'lay down for the night',
    'close my eyes', 'rest through the night', 'sleep through',
];

/** v1.19: Minimum trauma value required to trigger a dream/nightmare. */
export const DREAM_TRAUMA_THRESHOLD = 60;

/** Keywords that indicate player downtime intent (slow/social pacing).
 *  v1.47: 'sleep' removed — sleeping is checked first against SLEEP_KEYWORDS and
 *  gets its own vulnerable-state pacing block, not the no-combat downtime one. */
export const DOWNTIME_KEYWORDS = [
    'rest', 'wait', 'camp', 'hide',
    'relax', 'craft', 'recover', 'read', 'eat',
    'drink', 'bath', 'wash', 'clean', 'sit',
    'meditate', 'heal', 'study', 'walk', 'travel',
    'say', 'ask', 'tell', 'shout', 'whisper', 'talk', 'kiss', 'hug',
    'masturbate', 'pleasure', 'touch myself', 'jerk', 'orgasm',
    'cook', 'sew', 'repair', 'sharpen', 'whittle', 'carve',
    'pray', 'contemplate', 'think', 'ponder', 'reflect',
    'undress', 'dress', 'change', 'groom', 'shave',
    'stretch', 'exercise', 'train', 'practice', 'spar',
    'write', 'draw', 'sketch', 'journal', 'sing', 'hum',
    'pet', 'feed', 'tend', 'water', 'garden',
    'browse', 'shop', 'haggle', 'barter', 'trade',
    'lock', 'bar the door', 'close the door', 'stay inside',
] as const;

/** v1.17: Keywords that indicate the player is actively seeking trouble.
 *  These BREAK an active global threat cooldown. */
export const AGGRESSION_KEYWORDS = [
    'attack', 'fight', 'hunt', 'ambush', 'stalk', 'pursue', 'confront',
    'challenge', 'provoke', 'threaten', 'raid', 'assault', 'charge',
    'kill', 'murder', 'steal', 'rob', 'pickpocket', 'break in',
    'trespass', 'infiltrate', 'sabotage', 'destroy', 'burn',
    'draw my weapon', 'draw my sword', 'draw my knife', 'draw my gun',
    'look for trouble', 'looking for a fight', 'pick a fight',
] as const;

// --- Stream 4: Trauma Narrative Effects ---
export const TRAUMA_TIERS = {
  STABLE:       { min: 0,  max: 29, label: 'Stable' },
  STRESSED:     { min: 30, max: 49, label: 'Stressed' },
  UNSTABLE:     { min: 50, max: 69, label: 'Unstable' },
  DISSOCIATING: { min: 70, max: 84, label: 'Dissociating' },
  BREAKING:     { min: 85, max: 100, label: 'Breaking' },
} as const;

export type TraumaTier = keyof typeof TRAUMA_TIERS;

export const TRAUMA_EFFECT_CHANCE: Record<TraumaTier, number> = {
  STABLE: 0,
  STRESSED: 0,
  UNSTABLE: 0.15,
  DISSOCIATING: 0.35,
  BREAKING: 0.60,
};

export const TRAUMA_EFFECT_COOLDOWN_TURNS = 2;

// ---------------------------------------------------------------------------
// Stream 5: Skill Advancement Thresholds
// ---------------------------------------------------------------------------

export const SKILL_ADVANCEMENT_THRESHOLD: Record<string, number> = {
  untrained: 3,
  familiar: 8,
  trained: 20,
  expert: 50,
  master: Infinity,
};

// ---------------------------------------------------------------------------
// Montage System (v0.13 — Steps 5–9)
// ---------------------------------------------------------------------------

/** Minutes per declared-action unit. weeks/months/years use the 360-day
 *  calendar (30-day months, 7-day weeks). Used by the duration resolver to
 *  convert the player's unit × quantity pick into totalMinutes. */
export const DECLARED_ACTION_UNIT_MINUTES: Record<string, number> = {
    hours: 60,
    days: 1440,
    weeks: 10080,        // 7 × 1440
    months: 43200,       // 30 × 1440 (calendar month)
    years: 518400,       // 360 × 1440 (calendar year)
};

/** A declared duration of at least this many minutes (1 day) routes a
 *  `montage:*` action into MONTAGE mode; below it, sub-day declared actions
 *  resolve to ACTIVITY/REST. */
export const MONTAGE_MIN_MINUTES = 1440;

/** Max times the player may regenerate a montage proposal before being forced
 *  to accept/edit/veto what's on offer (token-cost guard). */
export const MONTAGE_MAX_REGENERATES = 2;

/** Max proficiency tiers a single skill may advance in ONE montage, regardless
 *  of declared duration. Duration gates whether advancement is earned, it is
 *  not a multiplier. */
export const MONTAGE_MAX_SKILL_ADVANCE_PER_SKILL = 1;

/** Default salience applied to a proposed montage memory when the AI omits it. */
export const MONTAGE_DEFAULT_MEMORY_SALIENCE = 3;

// ---------------------------------------------------------------------------
// Stream 6: Faction Conflict Configuration
// ---------------------------------------------------------------------------

export const FACTION_CONFLICT_TRIGGER_CHANCE = 0.15;
export const FACTION_CONFLICT_MIN_INFLUENCE = 30;
export const FACTION_CONFLICT_RESOLUTION_THRESHOLD = 80;
export const FACTION_MOMENTUM_SHIFT_RANGE = 15;
export const FACTION_MAX_CONFLICTS = 3;

// ---------------------------------------------------------------------------
// v1.34: The Social Web (NPC↔NPC standing)
// ---------------------------------------------------------------------------
// See VRE_SOCIAL_WEB_DESIGN.md. These are structural limits; the one knob that
// changes play-feel (`socialContention`) lives in config/tuning.ts.

/**
 * Standing toward the PLAYER at or above which two co-located NPCs start
 * competing rather than finding common cause (force F2). Expressed on the
 * shared RELATIONSHIP_LEVELS ladder.
 */
export const SOCIAL_CONTENTION_FLOOR = 'ALLIED' as const;

/** Turns without contact before a tie starts drifting back toward NEUTRAL. */
export const SOCIAL_TIE_DECAY_TURNS = 25;

/**
 * Salience at or above which a tie keeps drifting even when the pair is apart —
 * an established relationship survives distance; an incidental one does not.
 */
export const SOCIAL_TIE_PERSIST_SALIENCE = 30;

/**
 * Max entities considered for pair evaluation in a turn. Pair enumeration is
 * O(n²), so a crowded room is ranked (canonical first, then distance from
 * NEUTRAL with the player) and truncated rather than allowed to blow the budget.
 */
export const MAX_SOCIAL_ACTORS = 8;

/** Hard cap on retained ties; the lowest-salience ties are pruned past it. */
export const MAX_SOCIAL_TIES = 64;

/** Max ties rendered into the per-turn [SOCIAL WEB] prompt block. */
export const SOCIAL_WEB_PROMPT_LIMIT = 6;
