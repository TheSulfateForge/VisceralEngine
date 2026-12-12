import { resolveCharacterBody, describeBodyState, vaginalVirginity, analVirginity } from './engine/bodyModel';
import { contentPolicyLines, effectiveContentPolicy } from './engine/contentPolicy';
import { selectLedgerForPrompt, selectWitnessedForPrompt } from './engine/npcMemory';
import { renderRegisterForPrompt, registerBrief } from './engine/npcRegister';
import { describePregnancy, pcPregnancy, pcPostpartum, describePostpartum, childrenOf, describeChild } from './reproductionSystem';
import { GameHistory, GameWorld, Character, SceneMode, MemoryItem, LoreItem, KnownEntity, BioMonitor, ActiveThreat, DormantHook, FactionExposure, ThreatDenialTracker, ChatMessage, SummarySegment, Role, PlayerCanonEntry, Pregnancy } from '../types';
import { retrieveRelevantContext, retrieveRelevantMemories, retrieveRelevantSegments, findAliasMatchedEntities, RAGResult } from './ragEngine';
import {
  buildHybridContext,
  retrieveRelevantContextHybrid,
  retrieveRelevantMemoriesHybrid,
  HybridContext,
} from './hybridRagEngine';
import { AUTOSAVE_ID } from '../idUtils';
// v1.19: Section reminders moved to trailing position on user message (useGeminiClient.ts)
// import { getSectionReminders } from '../sectionReminders';
import { partitionConditions } from './contentValidation';
import { applyExistingMap } from './nameResolver';
import {
    DOWNTIME_KEYWORDS, DENIAL_SUPPRESSION_THRESHOLD, getContextProfile,
    SLEEP_KEYWORDS, SLEEP_ETA_WINDOW_TICKS,
    PINNED_MEMORY_TAGS, PINNED_MEMORY_SALIENCE_THRESHOLD, DEFAULT_MEMORY_SALIENCE,
    SENTINEL_ENTITY_HYDRATION_LIMIT, SENTINEL_LORE_FORCE_LIMIT,
} from '../config/engineConfig';
import {
    findNarrativeMentionedEntities,
    findExactKeywordLore,
    buildWorldRoster,
    buildLoreTopicIndex,
} from './mentionSentinel';
import { getTuning } from '../config/tuning';
import { buildTraumaPromptBlock } from './traumaSystem';
import { buildSkillPromptBlock } from './skillSystem';
import { buildFactionPromptBlock } from './factionSystem';
import { buildSeedBrief } from './seedBrief';
import { buildSocialWebBlock } from './engine/socialGraph';
import { isNarrativeMessage } from './engine/oocDetection';
import { capSheetBySections, describeSheetSections } from './engine/sheetSections';
import { isFigurativeVoiceSample } from './engine/npcRhetoric'; // v1.46
import { splitVoice, renderVoiceLine, voiceSampleForPrompt, stripDeliveryFromImpression } from './engine/npcVoice'; // v1.63
import {
    splitPrivateBackstory,
    buildPrivateKnowledgeBlock,
    NPC_KNOWLEDGE_RULE,
} from './engine/privateKnowledge';
import {
    buildSceneLedgerBlock,
    buildPlayerCanonBlock,
    buildOocDirectivesBlock,
    buildSinceLastTurnBlock,
} from './engine/sceneContinuity';
import { deriveTimePhase, getAmbientCue } from './engine/timeUtils';
import { findOverusedPhrases, buildOverusedPhrasesBlock } from './engine/ticTracker';
import {
    beginPromptProfile,
    endPromptProfile,
    formatPromptProfile,
    type PromptProfile,
} from './promptProfiler';
import { db } from '../db';

/**
 * Phase 2 kill-switch. When true, lore/entity/memory retrieval uses the
 * hybrid scorer (0.55 semantic + 0.25 lexical + 0.10 salience + 0.05
 * recency + mandatory/pinned overrides). When false, everything routes
 * through the legacy lexical-only ragEngine.
 *
 * The query embedding is computed off-thread; if the embedder is cold,
 * unavailable, or fails, hybrid retrieval gracefully degrades to
 * lexical-only for that turn instead of failing the prompt.
 *
 * Segment retrieval stays lexical-only — segments lack stable IDs in the
 * in-memory shape, so wiring them up needs a separate id-resolution pass.
 *
 * Set to `false` for an instant rollback to pre-Phase-2 behavior.
 */
const USE_HYBRID_RAG = true;

export interface PromptResult {
    prompt: string;
    /** v1.52: ids of entities whose record (looks + personality) is in this prompt. */
    groundedEntityIds?: string[];
    /**
     * v1.26: Campaign-static context — character identity, world tags, world
     * rules. Changes rarely (hash-detected), so geminiClient folds it into
     * the explicit-cached prefix alongside SYSTEM_INSTRUCTIONS instead of
     * paying full price for it every turn.
     */
    staticContext: string;
    /**
     * v1.37: the player's standing OOC directives, rendered but deliberately
     * NOT included in `prompt`.
     *
     * Through v1.36 this block lived mid-prompt, ahead of [CONTEXT], while the
     * section reminders are appended to the very END of the user message under
     * [SYSTEM REFRESH — MANDATORY COMPLIANCE]. On a recency-biased model that
     * put the ENGINE's standing rules structurally above the PLAYER's, and the
     * 2026-09-07 Carissa save is what that looks like: the player ordered
     * escalation over OOC, the directive was extracted, persisted and injected
     * exactly as designed — and the last thing the model read that turn was
     * PHYSICAL_RECIPROCATION's "Hold here or withdraw."
     *
     * The caller appends this AFTER the reminders so the player has the last
     * word. See `useGeminiClient`.
     */
    oocDirectivesBlock: string;
    /**
     * v1.43: where the ~20s of prompt-construction time actually went this turn.
     * The caller logs it; see utils/promptProfiler for why this is measured in
     * the app rather than benchmarked in Node.
     */
    profile: PromptProfile;
    /** One-line, cost-ordered rendering of `profile`, ready for the debug log. */
    profileLine: string;
    /** v1.26: Char count per dynamic block — token-diet instrumentation. */
    blockSizes: Record<string, number>;
    ragDebug: RAGResult['debugInfo'];
}

// --- Builder Functions ---

/**
 * v1.22: Tiered memory injection.
 *
 * Splits the available `limit` budget into three tiers:
 *   1. PINNED — memories tagged with one of PINNED_MEMORY_TAGS or with
 *      salience ≥ PINNED_MEMORY_SALIENCE_THRESHOLD. These are always
 *      injected regardless of recency or relevance. Capped at ~25% of
 *      budget (min 3 / max 5) so long-running campaigns don't crowd out
 *      the other tiers.
 *   2. RAG-SCORED — relevant to the current user input, scored via
 *      retrieveRelevantMemories. Capped at ~50% of remaining budget.
 *   3. RECENT — most-recent memories not already selected. Fills the rest.
 *
 * Tagging in the output ([P]/[R]/recent unmarked) is deliberately minimal —
 * the model gets the fact, not the metadata.
 */
/**
 * v1.52: header for the memory bullets. Until now they sat under [CONTEXT]
 * unlabelled. In the 2026-11-07 Westcross save "Filed the Westcross entail with
 * the Crown chancery" and "The marriage contract is signed" were both in the
 * prompt (memory=5.6k chars) while the narration had the entail drafted again
 * and a fair copy of the same contract signed again.
 */
export const ESTABLISHED_EVENTS_HEADER =
    `[ESTABLISHED — these already happened. They are settled history: never stage them again, `
    + `re-sign, re-file, re-decide or re-discover them, and never contradict them. Build on them.]`;

const buildMemoryContext = (
    memory: MemoryItem[],
    userInput: string,
    recentHistory: ChatMessage[],
    currentTurn: number,
    limit?: number,
    hybridCtx?: HybridContext | null,
): string => {
    if (memory.length === 0) return "";

    const totalLimit = limit && limit > 0 ? limit : memory.length;
    if (memory.length <= totalLimit) {
        // Pool fits in the budget — just emit all of them, no need to tier.
        return memory.map(m => `• ${m.fact}`).join('\n');
    }

    const pinTagSet = new Set((PINNED_MEMORY_TAGS as readonly string[]).map(t => t.toLowerCase()));
    const isPinned = (m: MemoryItem): boolean => {
        const sal = m.salience ?? DEFAULT_MEMORY_SALIENCE;
        if (sal >= PINNED_MEMORY_SALIENCE_THRESHOLD) return true;
        const tags = m.tags ?? [];
        return tags.some(t => pinTagSet.has(t.toLowerCase()));
    };

    // Tier 1 — Pinned (most recent first, capped). The most-recent N is the
    // right slice when the campaign has a long pinned trail (vows accrue).
    const pinSize = Math.min(5, Math.max(3, Math.floor(totalLimit * 0.25)));
    const pinned = memory.filter(isPinned).slice(-pinSize);
    const pinnedIds = new Set(pinned.map(m => m.id));

    const remaining = memory.filter(m => !pinnedIds.has(m.id));
    const remainingBudget = Math.max(0, totalLimit - pinned.length);

    // Tier 2 — RAG-scored against current input
    const ragSize = Math.max(0, Math.floor(remainingBudget * 0.6));
    const ragSelected = hybridCtx
        ? retrieveRelevantMemoriesHybrid(
            hybridCtx,
            userInput,
            recentHistory,
            remaining,
            ragSize,
            5,
            currentTurn,
        )
        : retrieveRelevantMemories(
            userInput,
            recentHistory,
            remaining,
            ragSize,
            5,
            currentTurn,
        );
    const ragIds = new Set(ragSelected.map(m => m.id));

    // Tier 3 — Recent (not already selected by tiers 1 or 2)
    const recentSize = Math.max(0, remainingBudget - ragSelected.length);
    const recent = remaining.filter(m => !ragIds.has(m.id)).slice(-recentSize);

    // Re-merge in storage order so the bullet list reads chronologically;
    // this preserves narrative flow for the model.
    const selectedIds = new Set([
        ...pinned.map(m => m.id),
        ...ragSelected.map(m => m.id),
        ...recent.map(m => m.id),
    ]);
    const ordered = memory.filter(m => selectedIds.has(m.id));

    return ordered.map(m => `• ${m.fact}`).join('\n');
};

/**
 * v1.22: Build the [PREVIOUSLY ON…] block from segmented summaries.
 *
 * Always includes the most recent segment (closest narrative continuity).
 * For older segments, RAG-rank against the current input and include the
 * top 1 by default (top 2 for the desktop profile via `extraSlots`).
 *
 * Falls back to a legacy single-string `historicalSummary` when no segments
 * are present — ensures save files written before v1.22 still render.
 */
const buildSegmentedSummaryBlock = (
    segments: SummarySegment[] | undefined,
    legacySummary: string | undefined,
    userInput: string,
    recentHistory: ChatMessage[],
    extraSlots: number = 0,
): string => {
    if ((!segments || segments.length === 0) && legacySummary) {
        return `[PREVIOUSLY ON...]\n${legacySummary}\n`;
    }
    if (!segments || segments.length === 0) return '';

    const sorted = [...segments].sort((a, b) => a.endTurn - b.endTurn);
    const mostRecent = sorted[sorted.length - 1];
    const older = sorted.slice(0, -1);

    const ragSlots = 1 + Math.max(0, extraSlots);
    const relevantOlder = retrieveRelevantSegments(userInput, recentHistory, older, ragSlots);
    // De-dupe in case retrieval returns the same segment as `mostRecent`
    // (shouldn't happen since we excluded it, but be defensive).
    const seen = new Set<string>([mostRecent.timestamp]);
    const ordered: SummarySegment[] = [];
    for (const s of relevantOlder) {
        if (seen.has(s.timestamp)) continue;
        ordered.push(s);
        seen.add(s.timestamp);
    }
    ordered.push(mostRecent);

    const formatted = ordered
        .map(s => `[Turns ${s.startTurn}–${s.endTurn}]\n${s.summary}`)
        .join('\n\n');

    return `[PREVIOUSLY ON...]\n${formatted}\n`;
};

/**
 * v1.21: Situation Recap — a concise anchor block injected at the TOP of dynamic
 * context. Gives the model a clear snapshot of "what is happening right now"
 * without requiring it to reconstruct this from scattered context blocks.
 * Critical for lite models that lose the thread when context is large.
 */
const buildSituationRecap = (
    character: Character,
    world: GameWorld,
    recentHistory: ChatMessage[]
): string => {
    const locGraph = world.locationGraph;
    const location = locGraph?.playerLocationId
        ? (locGraph.nodes?.[locGraph.playerLocationId]?.displayName ?? locGraph.playerLocationId)
        : 'Unknown';
    const presentEntities = (world.knownEntities || [])
        .filter(e => !e.status || e.status === 'present')
        .map(e => `${e.name} (${e.role})`)
        .slice(0, 5)
        .join(', ');
    const activeThreats = (world.emergingThreats || [])
        // v1.28: 'unvalidated' anchors are engine bookkeeping for threats the
        // Origin Gate rejected. Surfacing one here would announce a rejected
        // threat to the model as imminent — and invite it to write the very
        // scene the gate refused to authorise.
        .filter(t => t.status !== 'unvalidated')
        .filter(t => (t.turns_until_impact ?? 99) <= 3)
        .map(t => t.description.slice(0, 60))
        .slice(0, 2);
    const threatLine = activeThreats.length > 0
        ? `\nImminent: ${activeThreats.join('; ')}`
        : '';
    // v1.30: The previous `Last:` line pasted the first 120 characters of the
    // last model turn verbatim at the TOP of dynamic context. In the reviewed
    // save the next turn opened with a 104-character exact copy of that
    // snippet — the block meant to anchor continuity was functioning as a
    // "resume typing here" prompt, and the model obliged.
    //
    // The full previous turn is already in the history window, so a verbatim
    // excerpt adds no information the model lacks. What it adds is a copy
    // seed. Replace it with a NON-COPYABLE structured beat descriptor: who
    // spoke, who touched whom, whether the scene moved. Derived from the
    // turn's worldTick metadata, never from its prose.
    const lastModelMsg = recentHistory
        .filter(m => m.role === Role.MODEL && isNarrativeMessage(m))
        .slice(-1)[0];
    const lastActors = (lastModelMsg?.worldTick?.npc_actions ?? [])
        .filter(a => a.player_visible)
        .map(a => a.npc_name)
        .slice(0, 3);
    const lastBeatLine = lastModelMsg
        ? `Just happened: ${lastActors.length > 0 ? `${lastActors.join(' and ')} acted toward ${character.name}` : 'no NPC acted'}`
          + ` — that beat is CLOSED. Do not restage it, restate it, or reopen it.`
        : `Opening beat — nothing has happened yet.`;

    return `[SITUATION RECAP — Read this first]
${character.name} is at: ${location}
Present: ${presentEntities || 'No one nearby'}
Scene: ${world.sceneMode || 'NARRATIVE'} | Tension: ${world.tensionLevel ?? 0}/100${threatLine}
${lastBeatLine}`;
};

const buildLoreContext = (lore: LoreItem[]): string => {
    if (lore.length === 0) return "";
    return lore.map(l => `[${l.keyword}]: ${l.content}`).join('\n');
};

/**
 * v1.36: truncate at a sentence boundary, never mid-word.
 *
 * Returns the text unchanged when it is already within `cap`.
 */
const trimToSentence = (text: string, cap: number): string => {
    const t = text.trim();
    if (t.length <= cap) return t;
    const window = t.slice(0, cap);
    const lastStop = Math.max(window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '));
    const cut = lastStop > cap * 0.5 ? window.slice(0, lastStop + 1) : window.slice(0, window.lastIndexOf(' '));
    return `${cut.trim()} […]`;
};

/**
 * v1.36: cap a personality field WITHOUT losing its second layer.
 *
 * §10 encodes dual-layer characters as "Performed surface: [...]. Actual core
 * (surfaces when [trigger]): [...]" and the whole conditional-personality
 * machinery depends on the core half being present. A naive head-truncation
 * would silently delete it and turn every layered NPC into their own mask,
 * which is the exact bug v1.24 spent effort fixing. So keep the opening, and
 * if a second-layer marker exists, keep that clause too.
 */
// v1.40 — REPLACED by `capSheetBySections` (utils/engine/sheetSections).
//
// v1.36's `capPersonality` cut by character count and special-cased the "Actual
// Core" marker so the core half survived. It still emitted HALF of whichever
// sections it touched, and silently dropped every section after the one it
// kept — so a record could arrive reading "The Kinks: Severe genital and breast
// torture, whipping to blood […]" and be read as the whole list. A truncated
// record is not a shorter record, it is a wrong one, and the model has no way
// to tell the difference.
//
// The replacement admits sections WHOLE, core first, and names anything it had
// to leave out.

/** v1.36 — how much of an entity renders, by why it is in the prompt. */
const MENTIONED_PERSONALITY_CAP = 460;
const MENTIONED_IMPRESSION_CAP = 200;
/**
 * `impression` is specified as the PC's situational read THIS SCENE — mood,
 * stance, what the NPC wants right now. Across the 2026-08-31 saves it
 * averaged 631 characters and ran as high as 955: it is being written as an
 * essay. Capped at render so one over-long field cannot crowd the prompt, and
 * the schema description has been tightened to match.
 */
const ACTIVE_IMPRESSION_CAP = 420;

/**
 * v1.52: an NPC's stored physical description reaches the prompt. Until now
 * `appearance` (v1.48) was written by seed hydration and read by nothing on
 * the narrative path — the only physical description the model ever saw was
 * the seed text copied into `impression`, which the first scene overwrites
 * with mood. In the 2026-11-07 Westcross save the archivist Elowen Sarath
 * (record: an elf of thirty-three) was written as a grey-furred hare-kin of
 * sixty. Clothed description only: anything from "Naked" on is the bodies
 * block's business (intimate scenes), not every scene's.
 */
const ACTIVE_APPEARANCE_CAP = 420;
const MENTIONED_APPEARANCE_CAP = 220;
export const appearanceForPrompt = (appearance: string | undefined, cap: number): string => {
    const raw = (appearance ?? '').trim();
    if (!raw) return '';
    const naked = raw.search(/\bNaked\b/);
    const clothed = (naked >= 0 ? raw.slice(0, naked) : raw).trim();
    return clothed ? trimToSentence(clothed, cap) : '';
};

/** Exported for tests — the tiering here is load-bearing on prompt size. */
export const buildEntityContext = (
    entities: KnownEntity[],
    forceActiveIds: Set<string> = new Set(),
    /**
     * v1.36: entities force-active ONLY because the mention sentinel saw them
     * named in the last narrative — not because the player addressed them.
     * These render in a middle tier: enough to keep the model from
     * contradicting who they are, without the full in-scene block.
     */
    mentionedOnlyIds: Set<string> = new Set(),
    /** v1.58: the player's input — ranks which older ledger/witnessed entries to show. */
    query: string = '',
    /** v1.61: in-game minute, for a child's age. */
    nowMinute: number = 0,
): string => {
    if (entities.length === 0) return "";

    // v1.23: An entity the player just named (forceActiveIds) is rendered with
    // its full canonical block even if its lifecycle status is still 'distant'.
    // Seed NPCs hydrate as 'distant', so without this the player's first
    // interaction with them showed only a name/role one-liner — the model never
    // saw their personality and improvised (the "Aster is an elf" symptom).
    const isActive = (e: KnownEntity) =>
        forceActiveIds.has(e.id) || !e.status || e.status === 'present' || e.status === 'nearby';

    // Only inject full context for present/nearby/just-named entities.
    // v1.27: 'missing' entities join the not-present bucket — previously they
    // fell through EVERY bucket and vanished from the prompt even when RAG
    // retrieved them as relevant (the "missing black hole" that got premade
    // NPCs silently written out and then killed).
    // v1.36: an entity that is force-active ONLY because the sentinel saw it
    // NAMED in the last narrative is not in the scene — it is being referenced.
    // In save A of 2026-08-31 this path rendered eleven entities at full detail
    // into an alley scene that contained two people: the whole Bellwether cast,
    // all marked 'missing', at 2.0-3.6k characters each, because the narrative
    // had mentioned them. `entities` peaked at 24,716 chars that way.
    //
    // v1.23's guarantee is preserved exactly: an entity the PLAYER named still
    // renders in full, because alias matches are never in `mentionedOnlyIds`.
    const isMentionedOnly = (e: KnownEntity) =>
        mentionedOnlyIds.has(e.id) &&
        !(e.status === 'present' || e.status === 'nearby' || !e.status);

    const active = entities.filter(e =>
        e.status !== 'dead' && e.status !== 'retired' && isActive(e) && !isMentionedOnly(e)
    );
    const mentioned = entities.filter(e =>
        e.status !== 'dead' && e.status !== 'retired' && isMentionedOnly(e)
    );
    const notPresent = entities.filter(e =>
        (e.status === 'distant' || e.status === 'missing' || e.status === 'retired') &&
        !forceActiveIds.has(e.id)
    );
    const dead = entities.filter(e => e.status === 'dead');

    let context = '';

    if (active.length > 0) {
        const activeStrings = active.map(e => {
            // Personality gets its own line — canonical traits, model must
            // honor these over its default characterization impulses.
            // v1.63: an authored `Voice:` section is lifted out of the record
            // and rendered as its own line, directly under the personality.
            const { voice, rest: personalityRest } = splitVoice(e.personality);
            const personalityLine = personalityRest
                ? ` Personality (CANONICAL — honor these traits): ${personalityRest}\n`
                : '';
            // v1.24: Voice sample — an exemplar of how this NPC actually
            // talks. Imitating a sample beats obeying adjectives; this is
            // the strongest anchor against voice drift.
            // v1.46: a stored sample containing a figurative comparison is
            // left out of the prompt (not deleted) — re-injected every turn,
            // it teaches the NPC to talk in images.
            // v1.63: and a harvested sample is not shown at all when the author
            // wrote a Voice section — samples are the model's own dialogue, and
            // that loop is how every NPC converged on one register.
            const sample = voiceSampleForPrompt(e);
            const voiceLine = renderVoiceLine(voice) + (sample
                ? ` Voice sample (write their dialogue in THIS register): "${sample}"\n`
                : '');
            const looks = appearanceForPrompt(e.appearance, ACTIVE_APPEARANCE_CAP);
            return (
                `ID: ${e.id}\n Name: ${e.name} (${e.role})\n Location: ${e.location}\n` +
                // v1.61: a child born in play — age from the clock, traits from its record.
                (e.child ? ` Child (engine-tracked; age is exact): ${describeChild(e, nowMinute)}\n` : '') +
                (looks ? ` Appearance (CANONICAL — describe them only this way): ${looks}\n` : '') +
                personalityLine +
                voiceLine +
                // v1.24: labeled "situational" so the model reads impression as
                // this-scene state, not as characterization that can override
                // the canonical personality line above.
                ` Situational read (this scene only — personality above is who they ARE): [${e.relationship_level}] - ${trimToSentence(stripDeliveryFromImpression(String(e.impression ?? '')).text, ACTIVE_IMPRESSION_CAP)}\n` +
                ` Leverage: ${e.leverage}\n Ledger: [${selectLedgerForPrompt(e.ledger, query).join(', ')}]` +
                // v1.58: what this NPC has been part of, filed from the story's
                // facts — so a character entering a scene carries their history.
                // v1.59: an NPC with a register shows it instead (its
                // knowledge already includes these facts, with sources).
                (e.register
                    ? renderRegisterForPrompt(e.register, query)
                    : (() => {
                        const seen = selectWitnessedForPrompt(e.witnessed, query);
                        return seen.length ? `\n Has been part of (they remember this): ${seen.map(f => `• ${f}`).join(' ')}` : '';
                    })())
            );
        }).join('\n----------------\n');
        context += `\n[ACTIVE ENTITIES — In Scene / Nearby]\n${activeStrings}`;
    }

    // v1.36: the middle tier. Named in the last narrative, but not in the room.
    // Personality is kept (capped, and structure-aware so a dual-layer
    // character never loses its "Actual core" half) because that is what stops
    // the model improvising over a character it is referencing. Leverage and
    // ledger are dropped: those drive how an NPC PLAYS a scene, and this one
    // is not in it.
    if (mentioned.length > 0) {
        const mentionedStrings = mentioned.map(e => {
            // v1.63: Voice renders on its own line with its own budget, so the
            // 460-char personality cap can no longer squeeze it out.
            const { voice, rest: personalityRest } = splitVoice(e.personality);
            const personalityLine = personalityRest
                // v1.40: section-aware. `capPersonality` cut by character
                // count with a special case for "Actual Core", which still
                // emitted half a section and silently dropped every section
                // after the one it kept. Half a kink list read as a whole kink
                // list. Sections now go in whole, core first, and anything that
                // does not fit is NAMED as omitted so a partial record can
                // never be mistaken for a complete one.
                ? ` Personality (CANONICAL — honor these traits): ${capSheetBySections(personalityRest, MENTIONED_PERSONALITY_CAP)}\n`
                : '';
            // v1.46: a stored sample containing a figurative comparison is
            // left out of the prompt (not deleted) — re-injected every turn,
            // it teaches the NPC to talk in images.
            // v1.63: suppressed entirely when the author wrote a Voice section.
            const sample = voiceSampleForPrompt(e);
            const voiceLine = renderVoiceLine(voice) + (sample
                ? ` Voice sample (write their dialogue in THIS register): "${sample}"\n`
                : '');
            const impression = stripDeliveryFromImpression(String(e.impression ?? '')).text.trim();
            const impressionLine = impression
                ? ` Last known: [${e.relationship_level}] - ${trimToSentence(impression, MENTIONED_IMPRESSION_CAP)}\n`
                : '';
            const looks = appearanceForPrompt(e.appearance, MENTIONED_APPEARANCE_CAP);
            return (
                `Name: ${e.name} (${e.role}) — ${e.status === 'missing' ? 'whereabouts unknown' : e.location}\n` +
                (looks ? ` Appearance: ${looks}\n` : '') +
                personalityLine + voiceLine + impressionLine
            ).trimEnd();
        }).join('\n----------------\n');
        context += `\n\n[MENTIONED — referenced in the last turn, NOT in the scene]\n` +
            `These are not present. Do not have them speak or act here; keep them consistent if referred to.\n` +
            mentionedStrings;
    }

    // v1.27: RAG-relevant but not-present entities get a compressed one-liner.
    // (These are only the handful retrieved as relevant this turn — the full
    // living cast is carried by the cache-stable WORLD ROSTER instead.)
    if (notPresent.length > 0) {
        const summary = notPresent.map(e =>
            `${e.name} (${e.role}) — ${e.status === 'missing' ? 'whereabouts unknown' : e.status === 'retired' ? 'retired from the story' : e.location} [${e.relationship_level}]`
        ).join('\n');
        context += `\n\n[KNOWN — Relevant but not present]\n${summary}`;
    }

    // Dead entities get a single line so the AI knows not to reference them
    if (dead.length > 0) {
        const deadNames = dead.map(e => e.name).join(', ');
        context += `\n\n[DEAD — Do not reference as living or acting] ${deadNames}`;
    }

    return context;
};

/**
 * v1.52: RECORD CHECK. The reply brought in a character whose record was not
 * in the prompt (dormant tier — the roster carries names and roles only), so
 * the model described them from nothing. The resample gets their record.
 */
export const buildRecordCheckReminder = (entities: KnownEntity[]): string => {
    const blocks = entities.slice(0, 4).map(e => {
        const looks = appearanceForPrompt(e.appearance, ACTIVE_APPEARANCE_CAP);
        return [
            `--- ${e.name}${e.role ? ` (${e.role})` : ''}`,
            looks ? `Appearance: ${looks}` : 'Appearance: (none recorded — do not invent a species, age or build; keep description minimal)',
            // v1.63: Voice on its own line, never cut by the personality cap.
            splitVoice(e.personality).rest ? `Personality: ${capSheetBySections(splitVoice(e.personality).rest, MENTIONED_PERSONALITY_CAP)}` : '',
            renderVoiceLine(splitVoice(e.personality).voice, '').trimEnd(),
            voiceSampleForPrompt(e) ? `Voice sample: "${voiceSampleForPrompt(e)}"` : '',
        ].filter(Boolean).join('\n');
    });
    return `[SYSTEM REFRESH — RECORD CHECK — REWRITE THIS TURN — v1.52]
The draft brought in ${entities.map(e => e.name).join(', ')} without their stored record, so whatever
it said about them (species, age, looks, manner, history) was invented. These are the
records. Write the same turn again with these characters exactly as recorded.

${blocks.join('\n\n')}`;
};

/**
 * v1.50: one line stating the exact clock and what it binds. Exported for tests.
 */
export const buildClockLine = (
    time: { hour?: number; minute?: number; day?: number } | undefined,
    conflictNote?: string,
): string => {
    const hour = time?.hour ?? 9;
    const minute = time?.minute ?? 0;
    const pad = (n: number) => String(n).padStart(2, '0');
    const nextHour = (hour + 1) % 24;
    const untilNext = minute === 0 ? 60 : 60 - minute;
    return `Clock: ${pad(hour)}:${pad(minute)}, Day ${time?.day ?? 1} — the next hour (${pad(nextHour)}:00) is ${untilNext} minute(s) away.\n`
        + `Anything in the narrative that marks time — a bell or chime, the light, a character saying how long something has taken — must agree with this clock. `
        + `Nothing strikes or announces an hour that has not arrived.`
        + (conflictNote
            ? `\nCLOCK CORRECTION (v1.52): ${conflictNote} The clock above is correct. Do not repeat that time or build on it.`
            : '');
};

const buildBioStatus = (bio: BioMonitor | undefined, timeDisplay: string): string => {
    const safeBio = bio || {
        metabolism: { calories: 80, hydration: 80, stamina: 100, libido: 5 },
        pressures: { bladder: 0, bowels: 0, lactation: 0, seminal: 0 },
        timestamps: { lastSleep: 0, lastMeal: 0, lastOrgasm: 0 },
        modifiers: { calories: 1.0, hydration: 1.0, stamina: 1.0, lactation: 1.0 }
    };

    // v1.26: Conditional verbosity. A nominal body doesn't need 15 lines of
    // prompt every turn — one line carries the same information. The full
    // block renders only when something is off-baseline and thus narratively
    // load-bearing (hunger, thirst, fatigue, pressure, active modifiers).
    const m = safeBio.metabolism;
    const p = safeBio.pressures;
    const mods = safeBio.modifiers;
    const nominal =
        m.calories >= 50 && m.hydration >= 50 && m.stamina >= 50 &&
        p.bladder < 25 && p.bowels < 25 && p.lactation < 25 && (p.seminal ?? 0) < 25 &&
        mods.calories === 1.0 && mods.hydration === 1.0 &&
        mods.stamina === 1.0 && mods.lactation === 1.0;

    if (nominal) {
        return `[BIOLOGICAL STATUS] Time: ${timeDisplay} | Nominal — cal ${Math.round(m.calories)}/100, hyd ${Math.round(m.hydration)}/100, stam ${Math.round(m.stamina)}/100, mods ×1.0`;
    }

    return `
[BIOLOGICAL STATUS]
Time: ${timeDisplay}
Calories: ${Math.round(m.calories)}/100 ${m.calories < 40 ? "(HUNGRY)" : ""}
Hydration: ${Math.round(m.hydration)}/100 ${m.hydration < 40 ? "(THIRSTY)" : ""}
Stamina: ${Math.round(m.stamina)}/100
Bladder: ${Math.round(p.bladder)}% | Bowels: ${Math.round(p.bowels)}% | Lactation: ${Math.round(p.lactation)}%

[ACTIVE MODIFIERS] (1.0 = Base)
Calorie Burn: x${mods.calories}
Water Burn: x${mods.hydration}
Stamina Burn: x${mods.stamina}
Lactation Rate: x${mods.lactation}
    `.trim();
};

/**
 * v1.47: live threats close enough to reach the character during one night of
 * sleep. Unvalidated anchors are excluded for the same reason as the
 * situation summary: they are rejected threats and must never be invited in.
 */
const getNightWindowThreats = (world: GameWorld) =>
    (world.emergingThreats || [])
        .filter(t => t.status !== 'unvalidated')
        .filter(t => (t.turns_until_impact ?? 99) <= SLEEP_ETA_WINDOW_TICKS);

const buildSleepPacing = (world: GameWorld): string => {
    const nightThreats = getNightWindowThreats(world);
    const threatBlock = nightThreats.length > 0
        ? `

THREATS THAT REACH THE CHARACTER TONIGHT (live, ETA ≤ ${SLEEP_ETA_WINDOW_TICKS} — inside one night):
${nightThreats.map(t => `- ${t.description.slice(0, 140)} (ETA ${t.turns_until_impact ?? 0})`).join('\n')}
Each of these arrives during the night unless the character's precautions stop it. Resolve every one: it arrives (report it in emerging_threats at ETA 0) or the precautions turn it away (say how, in world_tick).`
        : '';
    return `
[PACING: SLEEP — THE CHARACTER IS VULNERABLE]
The character is going to sleep. Sleep is NOT a safe zone; nothing protects a sleeper except what they did to protect themselves.
1. RISK FOLLOWS PLACE. Open wilderness, a dungeon, a ruin, monster territory, a hostile district — that place's established dangers can find a sleeper. A house can be broken into.
2. PRECAUTIONS COUNT. A locked or barred door, a watch kept, a hidden or warded camp, traps or alarms, a guard animal, allies on watch — whatever the character actually did lowers the odds and can give a chance to wake before contact (roll_request). No precautions, no such chance. Precautions the player did not state do not exist.
3. DETERMINED HOSTILES USE THIS TIME. Any NPC or creature already hostile to the character, with motive and the means to reach them, can choose this moment to attack or assault.
4. IF SOMETHING COMES: write the night up to that moment, then the waking (or the failure to wake). The sleep ends there — set sleep_hours to the hours actually slept, time_beats to the waking moment only, scene_mode TENSION or COMBAT, and fill combat_context.
5. IF NOTHING COMES: the night passes — set sleep_hours to the hours slept (the engine advances the clock by them). Do not invent a threat to fill the turn.${threatBlock}
    `.trim();
};

const buildPacingInstruction = (tension: number, currentMode: string, isDowntime: boolean, isSleeping: boolean, world: GameWorld): string => {
    if (tension > 70 || currentMode === 'COMBAT') {
        return `
[PACING: HIGH TENSION / SURVIVAL]
1. Focus on survival, adrenaline, and rapid consequences.
2. Short, punchy sentences.
3. If the user hesitates, the threat advances.
        `.trim();
    } 

    // v1.47: sleep used to fall into the downtime branch below and receive
    // "NO COMBAT SPAWNS" — a hard no-threat-while-sleeping rule. It now has its
    // own branch where sleep is a vulnerable state.
    if (isSleeping) {
        return buildSleepPacing(world);
    }
    
    if (isDowntime || currentMode === 'SOCIAL') {
        return `
[PACING: SLOW / SOCIAL]
1. DETAILED SENSORY FOCUS. Describe the environment's texture, smell, and temperature.
2. FORCE NPC INTERACTION. If the player speaks, the NPC *must* reply with dialogue.
3. NO COMBAT SPAWNS. Do not interrupt this scene with random attacks.
4. Scenario can be sexually charged in a negative or positive way. This is not a requirement.
5. TIME: Dialogue turns are SHORT. A spoken sentence = 1-3 minutes. An extended exchange = 5-10 minutes. Do NOT default to 15 for every turn. Think: how long would this ACTUALLY take to say out loud?
        `.trim();
    }

    return `
[PACING: NEUTRAL]
The simulation is running standard narrative protocols.
    `.trim();
};

// ---------------------------------------------------------------------------
// v1.38: OOC RECORD LOOKUP
// ---------------------------------------------------------------------------
// `sendOocMessage` builds its own minimal prompt and deliberately skips the
// cached prefix, on the reasoning (correct, as far as it went) that
// SYSTEM_INSTRUCTIONS and the campaign canon exist to make the model write good
// fiction and none of that applies to answering "why did you repeat yourself".
//
// The whole request was therefore: a one-line situation summary, the last four
// messages truncated to 900 chars, and the player's question. No entities, no
// roster, no personality fields.
//
// So the channel could not answer a STATE QUESTION, and the 2026-09-07 save
// shows what it did instead. Asked for the kink lists of two NPCs it produced,
// for Lord Aldreth Blackmoor, "extreme bondage, sensory deprivation, and power
// exchange dynamics involving psychological dominance" — against a record
// reading "Severe genital and breast torture, whipping to blood, heavy impact,
// needles, breath restriction, forced endurance, and rough breeding use", and
// against that same record's "Body Over Mind: He rejects mind control and
// psychological conditioning". For Liora Calder, whose record has no Actual
// Core and no kink list at all, it produced three kinks from nothing. And asked
// to quote Countess Lyrelle Verancourt's list VERBATIM — a list that is in her
// record, verbatim — it answered with a fabricated string introduced as
// "listed as follows".
//
// The errors have the shape of their cause: they are reconstructions from the
// four-message tail, which is the only material the request contained. Lyrelle's
// invented kinks echoed the preceding narrative; Liora, absent from the tail,
// got pure invention.
//
// The channel is a lookup channel as much as a correction channel. This gives
// it the records to look things up in.

/** Entities rendered into an OOC lookup, and the size ceiling on the block. */
const OOC_RECORD_MAX_ENTITIES = 6;
const OOC_RECORD_MAX_CHARS = 12000;

/**
 * Render complete, uncapped records for the entities the player named in an
 * OOC question.
 *
 * Deliberately different from `buildEntityContext` in three ways:
 *
 *  - STATUS IS IGNORED. A lookup is not a scene. All three NPCs in the reviewed
 *    failure were 'missing' or 'distant', so the narrative tiering would have
 *    reduced or dropped them — but "what are Aldreth's kinks" is a question
 *    about the record, not about who is in the room.
 *  - NOTHING IS CAPPED. `capPersonality` exists to protect the per-turn token
 *    budget. Truncating the field here would reintroduce the exact failure:
 *    a partial record read as a complete one.
 *  - The framing says these are the ONLY source, and names the absent-field
 *    case explicitly, because Liora Calder genuinely has no kink list and the
 *    correct answer to that question is to say so.
 */
export interface OocRecordsResult {
    block: string;
    /** Rendered with every field. */
    full: string[];
    /** Rendered with the history (register/ledger) shortened to fit. */
    shortened: string[];
    /** Matched but not rendered at all — the block says so. */
    omitted: string[];
}

/** True when the OOC text names this entity by a word of its name. */
const namedInText = (e: KnownEntity, text: string): boolean => {
    const lower = text.toLowerCase();
    // The name proper only — "Saldorne door clerk (Clerk at the …)" must not
    // count as named because the player wrote "clerk" or "Saldorne" elsewhere.
    return e.name.split('(')[0].split(/[\s,]+/)
        .filter(w => w.length >= 3 && /^[A-Z]/.test(w) && !/^(?:The|And|For)$/.test(w))
        .some(w => new RegExp(`\\b${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(lower));
};

/**
 * v1.63: the same block, with what was actually rendered reported back.
 *
 * Two changes from v1.38, both from the 2026-12-12 Soren save:
 *
 *  - ORDER. The NPC the player NAMED goes first. "Follow the profile of Tova"
 *    matched three clerks as well, Tova was listed last, and the budget ran
 *    out before her.
 *  - NO SILENT DROP. A record that does not fit is rendered SHORTER — its
 *    history trimmed, never its personality — before it is left out; anything
 *    still left out is NAMED in the block. Tova's register alone was 12,350
 *    chars; the loop `break`, the log still said "Attached … Tova", and the
 *    model, told the block was the ONLY source, reported her record empty —
 *    which then became a standing directive.
 */
export const buildOocEntityRecordsDetailed = (
    entities: KnownEntity[],
    oocText = '',
): OocRecordsResult => {
    const result: OocRecordsResult = { block: '', full: [], shortened: [], omitted: [] };
    if (entities.length === 0) return result;

    // Named NPCs first, otherwise the matcher's order (stable sort).
    const ordered = oocText
        ? [...entities].sort((a, b) => Number(namedInText(b, oocText)) - Number(namedInText(a, oocText)))
        : entities;

    const render = (e: KnownEntity, historyBudget: number | null): string => {
        const ledger = e.ledger?.length ? `Ledger: ${e.ledger.join(' | ')}` : '';
        const register = e.register ? `Register (what has happened in this game):\n${registerBrief(e.register)}` : '';
        let history = [ledger, register].filter(Boolean).join('\n');
        if (historyBudget !== null && history.length > historyBudget) {
            history = historyBudget < 200
                ? '(History omitted for space — the personality record above is complete.)'
                : `${history.slice(0, historyBudget - 90).replace(/\s+\S*$/, '')} […history shortened for space; the personality record above is complete]`;
        }
        return [
            `--- ${e.name}${e.role ? ` (${e.role})` : ''} — status: ${e.status ?? 'present'}`,
            e.personality?.trim()
                ? `Personality record (COMPLETE, verbatim):\n${e.personality.trim()}`
                : `Personality record: (EMPTY — no personality has ever been recorded for this character)`,
            // v1.40: enumerate the sections. Asked for Liora Calder's kinks the
            // model invented three, because nothing in the request could say
            // "this record has no such section". Now it can.
            e.personality?.trim() ? describeSheetSections(e.personality) : '',
            e.impression?.trim() ? `Situational impression: ${e.impression.trim()}` : '',
            e.leverage?.trim() ? `Leverage: ${e.leverage.trim()}` : '',
            history,
            `Relationship to player: ${e.relationship_level}`,
        ].filter(Boolean).join('\n');
    };

    const blocks: string[] = [];
    let total = 0;
    for (const e of ordered.slice(0, OOC_RECORD_MAX_ENTITIES)) {
        const room = OOC_RECORD_MAX_CHARS - total;
        let parts = render(e, null);
        if (parts.length <= room) {
            result.full.push(e.name);
        } else {
            const fixed = render(e, 0).length;
            parts = render(e, Math.max(0, room - fixed));
            // The first record is always shown: a lookup that returns nothing
            // for the one character asked about is the failure being fixed.
            if (parts.length > room && blocks.length > 0) {
                result.omitted.push(e.name);
                continue;
            }
            result.shortened.push(e.name);
        }
        blocks.push(parts);
        total += parts.length;
    }
    result.omitted.push(...ordered.slice(OOC_RECORD_MAX_ENTITIES).map(e => e.name));

    if (blocks.length === 0) return result;

    const omittedNote = result.omitted.length > 0
        ? `\n\nNOT INCLUDED FOR SPACE (their records exist but are not shown here — do not say their records are empty; say they could not be shown this time): ${result.omitted.join(', ')}`
        : '';

    result.block = buildOocRecordsFrame(blocks.join('\n\n')) + omittedNote;
    return result;
};

/** v1.38 signature, kept for callers and tests that only need the text. */
export const buildOocEntityRecords = (entities: KnownEntity[], oocText = ''): string =>
    buildOocEntityRecordsDetailed(entities, oocText).block;

const buildOocRecordsFrame = (records: string): string => {
    return `[NPC RECORDS — RETRIEVED FROM WORLD STATE, COMPLETE AND UNABRIDGED]
These are the stored records for the characters the player named. For any
question about what these characters are, want, or are into, THIS BLOCK IS THE
ONLY SOURCE. Do not answer from the recent exchange above, from what would fit
the scene, or from what a character like this usually wants.

Quote the record. If the player asks for a field, a list, or a detail that does
not appear below, say plainly that it is not in the record and stop — an absent
field is a real and useful answer. Never present invented text as a quotation,
and never introduce something you composed with "listed as follows", "verbatim",
or "the record states".

${records}`;
};

/**
 * v1.26: Character identity — the campaign-STATIC half of the old character
 * block (name, body, backstory, setting, languages). Changes rarely, so it
 * travels in the cached system prefix instead of the per-turn prompt.
 */
const buildCharacterIdentityBlock = (character: Character): string => {
    // v1.39: only the PUBLIC half of the backstory is rendered here. The
    // author's GM-only marker used to be swallowed whole by this block, under a
    // header reading "ABSOLUTE TRUTH" — which reads as true-in-the-world, i.e.
    // common knowledge — and the secret half then travelled in the cached
    // static prefix as authoritative canon. See utils/engine/privateKnowledge.
    const { publicHalf } = splitPrivateBackstory(character.backstory);
    return `
**Primary Directive: Player Character Identity**
This is the player character. This data is ABSOLUTE TRUTH — meaning true OF HER.
It is not a statement about who else knows it. What other characters know is
governed by [WHAT NPCS KNOW] below.
- **Name:** ${character.name} (${character.gender}, ${character.race})
- **Appearance:** ${character.appearance}
- **Markings:** ${character.notableFeatures}
- **Backstory (public — what she has lived that others could plausibly learn):** ${publicHalf}
- **Setting:** ${character.setting}
- **Languages Known:** ${(character.languagesKnown && character.languagesKnown.length > 0) ? character.languagesKnown.join(', ') : 'Unspecified — treat as common tongue only; render foreign speech as unintelligible subtext.'}
    `.trim();
};

/**
 * v1.26: Character state — the volatile half (inventory, conditions,
 * relationships, goals, skills). Stays in the per-turn dynamic prompt.
 */
const buildCharacterStateBlock = (
    character: Character,
    nowMinute: number = 0,
    canon: PlayerCanonEntry[] = [],
    pregnancies: Pregnancy[] = [],
    entities: KnownEntity[] = [],
    turnCount?: number,
): string => {
    // Partition conditions: long personality/trait paragraphs that leaked in from
    // character creation are separated from short mechanical game-states.
    // Traits go into the CHARACTER TRAITS section (read-only context for the AI).
    // Active conditions go into the CONDITIONS field (the AI may add/remove these).
    const { active: activeConditions, passive: traits } = partitionConditions(character.conditions);

    const traitsSection = traits.length > 0
        ? `\n- **Character Traits (fixed, do NOT add/remove via character_updates):**\n${traits.map(t => `  • ${t}`).join('\n')}`
        : '';

    const skillBlock = buildSkillPromptBlock(character.skills ?? []);

    // v1.48: tracked body state rides EVERY turn, not only intimate ones, so
    // aftermath (soreness, injuries, fluids, lost virginity) persists after the
    // scene ends without the player asking for it.
    const resolvedBody = resolveCharacterBody(character, canon).profile;
    const bodyNow = describeBodyState(character.bodyState, nowMinute);
    const virginityKnown = vaginalVirginity(resolvedBody, character.bodyState) !== 'unknown'
        || analVirginity(resolvedBody, character.bodyState) !== 'unknown';
    const bodyLines = [
        virginityKnown
            ? `- **Virginity:** vaginal — ${vaginalVirginity(resolvedBody, character.bodyState)}; anal — ${analVirginity(resolvedBody, character.bodyState)}`
            : '',
        bodyNow ? `- **Body (tracked):** ${bodyNow}` : '',
        // v1.61: her pregnancy, from the engine's record — describe her body,
        // energy and appetite consistently with this stage.
        (() => {
            const p = pcPregnancy(pregnancies, character);
            return p ? `- **Pregnancy (engine-tracked; describe her consistently with this stage):** ${describePregnancy(p, nowMinute)}` : '';
        })(),
        // v1.61: after delivery — six weeks of postpartum recovery.
        (() => {
            const p = pcPostpartum(pregnancies, character, nowMinute);
            if (!p) return '';
            const child = entities.find(e => e.id === p.childId);
            return `- **After birth (engine-tracked):** ${describePostpartum(p, child, nowMinute, turnCount)}`;
        })(),
        // v1.61: every child born in play, with ages from the clock.
        (() => {
            const kids = childrenOf(entities);
            return kids.length ? `- **Children (engine-tracked; ages are exact):** ${kids.map(k => describeChild(k, nowMinute)).join('; ')}` : '';
        })(),
    ].filter(Boolean).join('\n');

    return `
**Player Character — Current State (identity canon is in the system preamble)**
- **Inventory:** ${character.inventory.join(', ')}
- **Active Conditions (mechanical game-states, may be updated):** ${activeConditions.length > 0 ? activeConditions.join(', ') : 'None'}${traitsSection}
- **Relationships:** ${character.relationships.join(', ')}
- **Goals:** ${character.goals.join(', ')}${skillBlock}${bodyLines ? `\n${bodyLines}` : ''}
    `.trim();
};

const buildWorldPressure = (
    knownEntities: KnownEntity[], 
    turnCount: number, 
    lastWorldTickTurn: number
): string => {
    // Count turns since registry last had a WORLD-TICK entry
    const turnsSinceActivity = turnCount - lastWorldTickTurn;
    const hasRecentWorldActivity = turnsSinceActivity < 4;
    
    // Build NPC goal summary from entities that have ledger entries suggesting active goals
    const activeNPCs = knownEntities
        .filter(e => e.relationship_level !== 'NEUTRAL' || (e.ledger?.length ?? 0) > 2)
        .slice(0, 6) // Cap to avoid prompt bloat
        .map(e => `- ${e.name} [${e.relationship_level}]: "${e.impression}" — Ledger: ${(e.ledger ?? []).slice(-2).join('; ')}`)
        .join('\n');

    // Every 4+ turns of low world activity, increase pressure
    const pressureNote = turnCount > 5 && !hasRecentWorldActivity 
        ? `\n⚠ WARNING: The world has been static for ${turnsSinceActivity} turns. At least one NPC MUST take a meaningful action this turn. Check their goals.`
        : '';

    if (!activeNPCs) return '';

    return `
[NPC STATUS — These people have lives. What are they doing RIGHT NOW?]
${activeNPCs}
${pressureNote}
    `.trim();
};

// --- Main Function ---

/**
 * Builds a hard scope lock block for combat/tension encounters.
 * Prevents the AI from retroactively introducing entities (tracking hounds,
 * reinforcements, mages) that were never established in the scene.
 */
const buildEncounterScopeLock = (activeThreats: ActiveThreat[]): string => {
    if (!activeThreats || activeThreats.length === 0) return '';
    const threatList = activeThreats
        .map(t => `- ${t.name} [${t.archetype}] — Status: ${t.status}, Condition: ${t.condition}`)
        .join('\n');
    return `
[⚠ ENCOUNTER SCOPE LOCK — CONSISTENCY ENFORCEMENT]
The ONLY hostile entities present in this encounter are those listed below. This list is ABSOLUTE.
You may NOT retroactively introduce new enemy types, creatures, reinforcements, or assets
(e.g. tracking hounds, mages, backup squads) that do not already appear here.
If new forces arrive, they must be seeded as an emerging_threat FIRST and arrive in a future turn.
Violating this rule breaks simulation consistency and is a SYSTEM ERROR.

ESTABLISHED HOSTILE ENTITIES:
${threatList}
    `.trim();
};

/**
 * v1.6: Builds the Origin Gate context block injected into each turn's prompt.
 * Shows the AI exactly which dormant hook IDs are valid and what faction exposure
 * scores currently exist, so it can correctly populate dormant_hook_id.
 */
const buildDormantHooksContext = (
    dormantHooks: DormantHook[],
    factionExposure: FactionExposure
): string => {
    if (!dormantHooks.length && !Object.keys(factionExposure).length) return '';

    const lines: string[] = ['[ORIGIN GATE CONTEXT — read before seeding any threat this turn]', ''];

    if (dormantHooks.length > 0) {
        lines.push('DORMANT HOOKS (pre-existing tension vectors from character background):');
        lines.push('To pass Origin Test A, set dormant_hook_id to the exact ID shown below.');
        // v1.11: Inform AI about scaled overlap requirements
        lines.push('NOTE: Broad hooks require MORE thematic overlap words (not just faction names).');
        lines.push('Faction/setting words (e.g., a faction name) count as HALF weight toward overlap.');
        lines.push('');
        for (const hook of dormantHooks) {
            const statusMark =
                hook.status === 'dormant'   ? '◆ DORMANT'   :
                hook.status === 'activated' ? '▶ ACTIVE'    : '✓ RESOLVED';

            // v1.11: Show cooldown status
            let cooldownNote = '';
            if (hook.cooldownUntilTurn !== undefined && hook.cooldownUntilTurn > 0) {
                cooldownNote = ` ⏸ COOLDOWN (cannot source new threats yet)`;
            }

            lines.push(`  ${statusMark}${cooldownNote} [${hook.id}]`);
            lines.push(`    ${hook.summary}`);
            lines.push(`    Activates when: ${hook.activationConditions}`);
            if (hook.involvedEntities.length > 0) {
                lines.push(`    Entities: ${hook.involvedEntities.join(', ')}`);
            }
        }
        lines.push('');
    }

    const activeExposures = Object.entries(factionExposure)
        .filter(([, e]) => e.exposureScore > 0)
        .sort((a, b) => b[1].exposureScore - a[1].exposureScore);

    if (activeExposures.length > 0) {
        lines.push('FACTION EXPOSURE (≥20 required to pass Origin Test C):');
        for (const [name, entry] of activeExposures) {
            const filled = Math.floor(entry.exposureScore / 10);
            const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
            lines.push(`  ${name}: [${bar}] ${entry.exposureScore}/100`);
        }
        lines.push('');
    }

    lines.push('If no dormant hook ID matches and no player action this session caused this,');
    lines.push('and no faction above has score ≥ 20, the threat seed is FORBIDDEN.');
    lines.push('[END ORIGIN GATE CONTEXT]');

    return lines.join('\n');
};

// --- v1.17: Threat Suppression Context ---
const buildThreatSuppressionContext = (
    currentTurn: number,
    globalCooldownUntil?: number,
    denialTracker?: ThreatDenialTracker
): string => {
    let context = '';

    // 1. Global Cooldown Status
    if (globalCooldownUntil && globalCooldownUntil > currentTurn) {
        const remaining = globalCooldownUntil - currentTurn;
        context += `[GLOBAL THREAT COOLDOWN ACTIVE]\n`;
        context += `The simulation is currently in a cooldown period for ${remaining} more turn(s).\n`;
        context += `DO NOT generate any new emerging threats during this time.\n`;
        context += `Focus entirely on narrative progression, NPC actions, and environment changes.\n\n`;
    }

    // 2. Suppressed Entities
    // v1.18: Only show multi-word entity names. Single-word fragments like
    // "nathan", "mana", "high", "city" polluted the AI's instructions and
    // prevented it from mentioning the player character or common setting terms.
    if (denialTracker) {
        const suppressed = Object.entries(denialTracker)
            .filter(([name, entry]) =>
                entry.denialCount >= DENIAL_SUPPRESSION_THRESHOLD && name.includes(' ')
            )
            .map(([name, _]) => name);

        if (suppressed.length > 0) {
            context += `[SUPPRESSED ENTITIES]\n`;
            context += `The following entities have been blocked by the Origin Gate too many times and are now SUPPRESSED:\n`;
            context += suppressed.map(name => `- ${name}`).join('\n') + '\n';
            context += `DO NOT use these entities in threats, NPC actions, or environment changes.\n\n`;
        }
    }

    return context;
};

/**
 * Builds a condition lock block when the player has manually removed conditions.
 * Informs the AI that these conditions were deliberately cleared and must NOT
 * be re-added via character_updates unless strong new narrative evidence justifies it.
 */
const buildConditionLock = (playerRemovedConditions: string[]): string => {
    if (!playerRemovedConditions || playerRemovedConditions.length === 0) return '';
    const list = playerRemovedConditions.map(c => `- ${c}`).join('\n');
    return `
[⚠ CONDITION LOCK — PLAYER-CLEARED STATES]
The player manually removed the following conditions this turn. Do NOT re-add them via
\`character_updates.added_conditions\` unless this turn's narrative contains a direct,
specific new cause for each condition. "The character is still dehydrated" is NOT sufficient —
you must describe a concrete new event that would cause the condition to return.
Player action already addressed these conditions. Respect that.

CLEARED CONDITIONS (do not re-add without new narrative cause):
${list}
    `.trim();
};

/**
 * v1.19 — Dream/Nightmare Seed Builder
 *
 * Returns a [DREAM SEED] block when the player is sleeping AND the character's
 * trauma is at or above DREAM_TRAUMA_THRESHOLD AND at least one memory fragment
 * exists. The seeded fragment is handed to the AI, which renders a bracketed
 * [DREAM]...[/DREAM] non-canonical scene per the Section 11 protocol in
 * systemInstructions.ts.
 *
 * Intentionally returns '' when conditions are not met — this keeps the default
 * (no dream) cheap and keeps dreams rare and dramatic.
 */
const buildDreamSeed = (
    character: Character,
    world: GameWorld,
    userInput: string
): string => {
    // v1.26: threshold is a runtime tone dial (Settings → Simulation Tuning).
    const dreamThreshold = getTuning().dreamTraumaThreshold;
    if ((character.trauma ?? 0) < dreamThreshold) return '';
    const input = userInput.toLowerCase();
    const isSleeping = SLEEP_KEYWORDS.some(kw => input.includes(kw));
    if (!isSleeping) return '';
    // v1.47: the dream protocol forbids emerging_threats and assumes an
    // unbroken night. When a live threat is due to reach the sleeper tonight,
    // the night is not unbroken — skip the dream rather than suppress the threat.
    if (getNightWindowThreats(world).length > 0) return '';

    const pool = world.memory ?? [];
    if (pool.length === 0) return '';

    // Weight recent memories slightly higher (last 10 get 2x weight).
    const recent = pool.slice(-10);
    const weighted = [...pool, ...recent];
    const picked = weighted[Math.floor(Math.random() * weighted.length)];

    return `
[DREAM SEED — NIGHTMARE TRIGGER ACTIVE]
The player is sleeping. Character trauma is ${character.trauma}/100 (≥ ${dreamThreshold}).
A dream MUST be rendered this turn, per Section 11 of the system instructions.

Seed fragment (the dream should riff on, distort, or re-contextualize this memory — do NOT retell it literally):
  "${picked.fact}"

REQUIRED OUTPUT:
- Open the narrative with "[DREAM]" on its own line.
- Render a non-canonical sensory/symbolic scene. Distorted time, impossible
  geography, and symbolic stand-ins for NPCs are all permitted.
- No roll_request. No emerging_threats. No legal events. No location change.
- End with the PC waking (breath, sweat, sheets, heartbeat, the real room).
- Close with "[/DREAM]" on its own line, then render the brief waking beat.
- Set \`time_beats\` to one beat of 0–3 minutes (just the waking moment;
  sleep time is already counted upstream).
- Apply \`character_updates.trauma_delta\`:
    +5 to +15 if the dream re-traumatizes or opens an unresolved wound,
    -3 to -10 if the dream lets the character process or integrate.
  Never submit 0 — the dream must move the trauma needle.
`.trim();
};

export const constructGeminiPrompt = async (
  gameHistory: GameHistory,
  gameWorld: GameWorld,
  character: Character,
  userInput: string,
  playerRemovedConditions: string[] = [],
  modelName: string = 'gemini-3-flash-preview',        // v1.21
  historicalSummary?: string                             // v1.21: Moved from geminiClient
): Promise<PromptResult> => {
  // v1.43: start this turn's build profile. Every phase below is timed.
  const prof = beginPromptProfile();

  // v1.21: Resolve model-specific context limits
  const profile = getContextProfile(modelName);

  // Phase 2: Build the hybrid retrieval context once for this turn.
  // Encodes the query off-thread, loads the campaign's embeddings into
  // memory, and hands the bundle to each retrieval call below. Falls back
  // to lexical-only on any failure (cold embedder, missing model, etc.).
  let hybridCtx: HybridContext | null = null;
  if (USE_HYBRID_RAG) {
    try {
      hybridCtx = await prof.span(
        'hybridContext',
        () => buildHybridContext(
          AUTOSAVE_ID,
          userInput,
          gameHistory.history,
          profile.ragLookback,
        ),
        (ctx) => `${ctx.embeddings.length} usable vectors`,
      );
    } catch (e) {
      console.warn('[promptUtils] hybrid context build failed; falling back to lexical:', e);
      hybridCtx = null;
    }
  }

  // 1. RAG Retrieval — use model-adaptive limits and lookback
  const activeThreatNames = (gameWorld.activeThreats || []).map(t => t.name);
  const { relevantLore, relevantEntities, debugInfo } = prof.sync(
    hybridCtx ? 'rag:scoreHybrid' : 'rag:scoreLexical',
    () => hybridCtx
    ? retrieveRelevantContextHybrid(
        hybridCtx,
        userInput,
        gameHistory.history,
        gameWorld.lore,
        gameWorld.knownEntities || [],
        activeThreatNames,
        profile.loreLimitOverride,
        profile.entityLimitOverride,
        profile.ragLookback,
        gameHistory.turnCount,
      )
    : retrieveRelevantContext(
        userInput,
        gameHistory.history,
        gameWorld.lore,
        gameWorld.knownEntities || [],
        activeThreatNames,
        profile.loreLimitOverride,   // v1.21: model-adaptive
        profile.entityLimitOverride, // v1.21: model-adaptive
        profile.ragLookback,         // v1.21: wider lookback for better entity recall
        gameHistory.turnCount,       // v1.22: drives lore freshness boost
      ),
    (r) => `${r.relevantLore.length} lore, ${r.relevantEntities.length} entities from ${(gameWorld.lore ?? []).length}+${(gameWorld.knownEntities ?? []).length}`,
  );

  // 2. Build Context Strings — v1.22: tiered memory injection (pinned + RAG + recent)
  const memoryContext = prof.sync('memory:select', () => buildMemoryContext(
    gameWorld.memory,
    userInput,
    gameHistory.history,
    gameHistory.turnCount,
    profile.memoryLimit,
    hybridCtx,
  ));
  // ── v1.27: MENTION SENTINEL (zero AI tokens — pure code) ──────────────────
  // The previous model turn may have name-dropped a dormant NPC (world_tick,
  // rumor, offhand line). Hydrate them to full blocks THIS turn so the model
  // sees canonical personality/voice before writing them again.
  const lastModelTurnText = [...gameHistory.history]
    .filter(m => m.role === Role.MODEL && isNarrativeMessage(m))
    .slice(-1)[0]?.text ?? '';
  const sentinelEntities = findNarrativeMentionedEntities(
    lastModelTurnText,
    gameWorld.knownEntities || [],
    new Set(relevantEntities.map(e => e.id)),
    SENTINEL_ENTITY_HYDRATION_LIMIT,
  );
  const allRelevantEntities = [...relevantEntities, ...sentinelEntities];

  // Exact lore keyword hits (player input or last exchange) force-inject
  // their entries past the RAG similarity threshold and limit.
  const lastUserTurnText = [...gameHistory.history]
    .filter(m => m.role === Role.USER && isNarrativeMessage(m))
    .slice(-1)[0]?.text ?? '';
  const forcedLore = findExactKeywordLore(
    `${userInput} ${lastUserTurnText} ${lastModelTurnText}`,
    gameWorld.lore || [],
    new Set(relevantLore.map(l => l.id)),
    SENTINEL_LORE_FORCE_LIMIT,
  );
  const allRelevantLore = [...relevantLore, ...forcedLore];
  // ──────────────────────────────────────────────────────────────────────────

  const loreContext = buildLoreContext(allRelevantLore);
  // v1.23: Entities the player just named must render with full personality even
  // if still 'distant' (first interaction with a seed NPC). Force them active.
  // v1.27: sentinel-detected narrative mentions are forced active too.
  const forceActiveEntityIds = new Set(
    findAliasMatchedEntities(userInput, gameHistory.history, gameWorld.knownEntities || [])
      .map(e => e.id)
  );
  // v1.36: keep the two force-active sources apart. An alias match means the
  // PLAYER named them (v1.23 — render in full); a sentinel hit only means the
  // last narrative mentioned them (v1.27 — render in the middle tier).
  const aliasMatchedIds = new Set(forceActiveEntityIds);
  const mentionedOnlyIds = new Set(
    sentinelEntities.map(e => e.id).filter(id => !aliasMatchedIds.has(id))
  );
  for (const e of sentinelEntities) forceActiveEntityIds.add(e.id);
  const knownEntitiesContext = buildEntityContext(
    allRelevantEntities,
    forceActiveEntityIds,
    mentionedOnlyIds,
    userInput,
    gameWorld.time?.totalMinutes ?? 0,
  );
  // v1.52: the entities whose record (looks + personality) is in THIS prompt —
  // the active and mentioned tiers. The client checks the reply against it.
  const groundedEntityIds = allRelevantEntities
    .filter(e => e.status !== 'dead' && e.status !== 'retired')
    .filter(e => forceActiveEntityIds.has(e.id) || !e.status || e.status === 'present' || e.status === 'nearby')
    .map(e => e.id);

  // 3. Narrative Intent & State
  const lowerInput = userInput.toLowerCase();
  const isDowntime = DOWNTIME_KEYWORDS.some(kw => lowerInput.includes(kw));
  const isSleeping = SLEEP_KEYWORDS.some(kw => lowerInput.includes(kw)); // v1.47
  const tension = gameWorld.tensionLevel || 0;
  const currentMode = gameWorld.sceneMode || 'NARRATIVE';
  const timeDisplay = gameWorld.time?.display || "Day 1, 09:00";

  // v1.20: Clock-derived time phase + ambient cue, injected into the
  // atmosphere block so the AI anchors its sensory rendering and echoes the
  // phase back via `scene_time_phase` (validated against the clock).
  const currentPhase = deriveTimePhase(gameWorld.time?.hour ?? 9);
  const seasonLabel = gameWorld.time?.season ?? '';
  const ambientCue = getAmbientCue(currentPhase);
  // v1.50: the exact clock, in the atmosphere block. Until now the minute-level
  // time reached the model only inside [BIOLOGICAL STATUS], which reads as a
  // stats line; the atmosphere block said "morning" and nothing more. On the
  // 2026-11-03 save (deepseek-v4.1-flash) an NPC said "I've watched you for an
  // hour" twenty-one minutes into the scene.
  const clockLine = buildClockLine(gameWorld.time, gameWorld.clockConflictNote);

  // 4. Build Instructions
  const bioStatus = buildBioStatus(character.bio, timeDisplay);
  const pacingInstruction = buildPacingInstruction(tension, currentMode, isDowntime, isSleeping, gameWorld);
  // v1.26: identity (static, cached) vs state (volatile, per-turn)
  const characterIdentityBlock = buildCharacterIdentityBlock(character);
  const characterStateBlock = buildCharacterStateBlock(
      character,
      gameWorld.time?.totalMinutes ?? 0,
      gameWorld.playerCanon ?? [],
      gameWorld.pregnancies ?? [],
      gameWorld.knownEntities ?? [],
      gameWorld.turnCount,
  );

  // v1.39: the GM-only half of the backstory, plus the rule that bounds what
  // NPCs know. Both are campaign-static, so they ride the cached prefix with
  // the identity block — and they must sit immediately after it, because the
  // thing they are correcting is that block's own framing.
  const { privateHalf } = splitPrivateBackstory(character.backstory);
  const privateKnowledgeBlock = buildPrivateKnowledgeBlock(privateHalf, character.hiddenNotes);

  // v1.19: Section reminders removed from here — they are now appended as a
  // trailing suffix on the user message in useGeminiClient.ts → sendMessage()
  // to exploit Gemini's recency bias for better compliance.
  
  // 6. World Pressure (v1.1)
  const worldPressure = buildWorldPressure(
      relevantEntities,
      gameHistory.turnCount,
      gameWorld.lastWorldTickTurn ?? 0
  );

  // 7. Narrative Integrity Guards (v1.2)
  const encounterScopeLock = buildEncounterScopeLock(gameWorld.activeThreats || []);
  const conditionLock = buildConditionLock(playerRemovedConditions);

  // v1.6: Origin Gate context
  const dormantHooksContext = buildDormantHooksContext(
      gameWorld.dormantHooks ?? [],
      gameWorld.factionExposure ?? {}
  );

  // v1.17: Threat Suppression Context
  const suppressionContext = buildThreatSuppressionContext(
      gameHistory.turnCount,
      gameWorld.threatCooldownUntilTurn,
      gameWorld.threatDenialTracker
  );

  // Stream 4: Trauma Narrative Effects
  const traumaBlock = buildTraumaPromptBlock(character.trauma, gameWorld.activeTraumaEffect);

  // Stream 6: Faction-Scale Conflict
  const factionBlock = buildFactionPromptBlock(gameWorld.factions ?? [], gameWorld.factionConflicts ?? []);

  // v1.34: The Social Web — how the NPCs in the room stand toward EACH OTHER.
  // Empty (zero tokens) whenever no two present NPCs hold a non-NEUTRAL opinion
  // of one another, which is most of a campaign's early turns.
  const socialWebBlock = buildSocialWebBlock(
      gameWorld.socialGraph ?? [],
      gameWorld.knownEntities ?? [],
  );

  // Stream 7: World Rules Injection
  const worldRulesBlock = gameWorld.worldRules && gameWorld.worldRules.length > 0
    ? `[WORLD RULES]\n${gameWorld.worldRules.map(rule => `- ${rule}`).join('\n')}`
    : '';

  // Stream 7b: World Tone/Genre Anchors. The seed's top-level tags
  // (e.g. "high-fantasy", "matriarchal", "gritty", "magitech") are
  // load-bearing setting constraints, not flavor. The framing below
  // pushes the model to honor them when choosing tone, vocabulary,
  // technology level, and social defaults — and to refuse contradictions.
  const worldTagsBlock = gameWorld.worldTags && gameWorld.worldTags.length > 0
    ? `[WORLD TONE / GENRE ANCHORS]
This world is fundamentally: ${gameWorld.worldTags.join(', ')}.
- Treat these tags as load-bearing tone and setting constraints, not flavor.
- Vocabulary, technology level, aesthetics, and social defaults must align with them.
- When choosing between narrative directions, pick the one that more strongly expresses these anchors.
- Do NOT introduce elements that contradict them (e.g. modern tech in a medieval setting, patriarchal defaults in a matriarchal world, levity in a grimdark one).`
    : '';

  // v0.12.3: First-turn World Primer. On turn 0 only, inject a compact
  // projection of the selected WorldSeed so the model has the full canon
  // (NPCs, factions, locations, lore, rules) in view before it writes the
  // opening scene. After turn 1 the hybrid RAG engine surfaces relevant
  // pieces organically, so this block is intentionally one-shot.
  //
  // No-op when no seed is selected (worldSeedId unset) — preserves
  // pre-0.12.3 behavior for character-only games.
  let worldPrimerBlock = '';
  if (gameHistory.turnCount === 0 && gameWorld.worldSeedId) {
    try {
      const seed = await prof.span('seed:load', () => db.loadWorldSeed(gameWorld.worldSeedId!));
      const brief = buildSeedBrief(seed);
      if (brief) {
        worldPrimerBlock = `[WORLD PRIMER — TURN 0 ONLY]\n${brief}`;
      }
    } catch (e) {
      console.warn('[promptUtils] turn-0 seed primer load failed; continuing without primer:', e);
    }
  }

  // v1.7: Final sanitisation pass — ensure no banned names leak into prompt
  const nameMap = gameWorld.bannedNameMap ?? {};
  const sanitise = (s: string) => applyExistingMap(s, nameMap);

  // v1.21: Situation Recap — concise anchor at the top of dynamic context
  const situationRecap = buildSituationRecap(character, gameWorld, gameHistory.history);

  // v1.31: The three change-carrying blocks. Everything else in this prompt
  // describes STATE; between two consecutive turns of a static scene the state
  // blocks are byte-identical, which is the dominant driver of near-verbatim
  // self-repetition. These are the only blocks that say what is DIFFERENT, what
  // is already SPENT, and what the player has RULED.
  //
  // Ordered deliberately: the delta sits highest (it is the smallest and the
  // most perishable), the ledger next, canon last (it is the most stable).
  const digest = gameWorld.lastTurnDigest;
  const canonFromLastTurn = digest
      ? (gameWorld.playerCanon ?? [])
          .filter(e => e.turnAsserted === digest.turn)
          .map(e => e.fact)
      : [];
  const sinceLastTurnBlock = buildSinceLastTurnBlock(digest, gameWorld, character, canonFromLastTurn);
  // v1.51: recurring phrases/gestures across the last 10 narrative turns.
  // Engine-side, no model call. Names are excluded (they recur legitimately).
  const TIC_WINDOW = 10;
  const recentNarratives = gameHistory.history
      .filter(m => m.role === Role.MODEL && isNarrativeMessage(m))
      .slice(-TIC_WINDOW)
      .map(m => m.text ?? '');
  const overusedBlock = buildOverusedPhrasesBlock(
      findOverusedPhrases(
          recentNarratives,
          [character.name, ...(gameWorld.knownEntities ?? []).map(e => e.name)],
      ),
      recentNarratives.length,
  );
  // v1.45: the ledger is rendered against THIS turn's player action so a beat
  // the player is playing right now is never listed as covered ground.
  const sceneLedgerBlock = buildSceneLedgerBlock(gameWorld.sceneLedger, userInput);
  const playerCanonBlock = buildPlayerCanonBlock(gameWorld.playerCanon);
  // v1.35: standing OOC instructions.
  //
  // v1.37: NO LONGER PART OF `promptString`. It is returned separately and the
  // caller appends it to the tail of the user message, after the section
  // reminders. Rationale in the PromptResult doc comment: mid-prompt placement
  // put the player's binding instructions structurally BELOW the engine's own
  // reminders, and on Flash-Lite the tail wins.
  // v1.48: the Settings content policy renders first inside this block.
  const oocDirectivesBlock = sanitise(buildOocDirectivesBlock(
      gameWorld.oocDirectives,
      contentPolicyLines(effectiveContentPolicy(gameWorld)),
  ));

  // v1.19: Dream/Nightmare seed — only injected when the player is sleeping
  // and trauma ≥ DREAM_TRAUMA_THRESHOLD. Empty string otherwise.
  const dreamSeed = buildDreamSeed(character, gameWorld, userInput);

  // v1.22: Segmented historical summary. The block always contains the most
  // recent segment (continuity), plus 1 (lite) or 2 (desktop) older segments
  // RAG-ranked by relevance to the current scene. Falls back to the legacy
  // `historicalSummary` string when no segments are present (older saves).
  // Same per-turn token budget as v1.21, but the model now sees segments
  // covering far more total history when older callbacks are relevant.
  const summarySegments = gameHistory.summarySegments;
  const isLite = (profile.memoryLimit ?? 40) <= 20;  // proxy for "lite" model
  const summaryBlock = sanitise(prof.sync('summary:select', () => buildSegmentedSummaryBlock(
      summarySegments,
      historicalSummary ?? gameHistory.lastActiveSummary,
      userInput,
      gameHistory.history,
      isLite ? 0 : 1,  // desktop = 2 older slots, lite = 1
  )));

  // 8. Assembly
  // v1.26: STRICT INPUT RULES removed — every rule was already covered by
  // the cached system instructions (§3 world_tick, §6 rolls, §12 condition
  // dedup, §13 intent/time analysis). They were pure duplication, paid fresh
  // every turn. Character identity, world tags, and world rules moved to
  // `staticContext` (cached prefix) — see PromptResult.
  const promptString = `
${summaryBlock}
${sanitise(situationRecap)}
${sanitise(sinceLastTurnBlock ? `\n${sinceLastTurnBlock}\n` : '')}
${sanitise(overusedBlock ? `\n${overusedBlock}\n` : '')}
${sanitise(sceneLedgerBlock ? `\n${sceneLedgerBlock}\n` : '')}
${sanitise(playerCanonBlock ? `\n${playerCanonBlock}\n` : '')}
${sanitise(dreamSeed ? `\n${dreamSeed}\n` : '')}
${sanitise(worldPrimerBlock ? `\n${worldPrimerBlock}\n` : '')}

[CONTEXT]
${memoryContext ? `${ESTABLISHED_EVENTS_HEADER}\n` : ''}${sanitise(memoryContext)}
${sanitise(loreContext)}
${sanitise(knownEntitiesContext)}

[CURRENT ATMOSPHERE]
Mode: ${currentMode}
Tension Level: ${tension}/100
Time Phase: ${currentPhase}${seasonLabel ? ` (${seasonLabel})` : ''} — ${ambientCue}
Set \`scene_time_phase\` to "${currentPhase}" unless your narrative explicitly advances the clock across a phase boundary.
${clockLine}

${sanitise(bioStatus)}

[HIDDEN_REGISTRY]
${sanitise(suppressionContext ? suppressionContext : '')}${sanitise(dormantHooksContext ? dormantHooksContext + '\n\n' : '')}${sanitise(gameWorld.hiddenRegistry)}

${sanitise(characterStateBlock)}

${sanitise(pacingInstruction)}

${sanitise(traumaBlock)}

${sanitise(factionBlock)}

${sanitise(socialWebBlock ? `\n${socialWebBlock}\n` : '')}
${sanitise(worldPressure ? `\n${worldPressure}\n` : '')}
${sanitise(encounterScopeLock ? `\n${encounterScopeLock}\n` : '')}
${sanitise(conditionLock ? `\n${conditionLock}\n` : '')}
`;

  // v1.27: Cache-stable world knowledge index (Tier 1 of the entity/lore
  // tiering). Names+roles of EVERY living NPC and every lore keyword, sorted
  // and free of per-turn state, so the block is byte-identical between
  // membership changes and rides the implicit prefix cache. This is what
  // lets the world hold an unbounded cast: the model always knows who
  // exists (and is told not to kill or replace them) at ~4 tokens a head,
  // while full records surface on demand via RAG + the mention sentinel.
  const worldRosterBlock = buildWorldRoster(gameWorld.knownEntities || []);
  const loreIndexBlock = buildLoreTopicIndex(gameWorld.lore || []);

  // v1.26: Campaign-static context → cached prefix (see geminiClient).
  const staticContext = [
      sanitise(characterIdentityBlock),
      privateKnowledgeBlock ? sanitise(privateKnowledgeBlock) : '',   // v1.39
      NPC_KNOWLEDGE_RULE,                                             // v1.39
      worldTagsBlock ? sanitise(worldTagsBlock) : '',
      worldRulesBlock ? sanitise(worldRulesBlock) : '',
      worldRosterBlock ? sanitise(worldRosterBlock) : '',
      loreIndexBlock ? sanitise(loreIndexBlock) : '',
  ].filter(Boolean).join('\n\n');

  // v1.26: Per-block char counts — find the fat before cutting it.
  const blockSizes: Record<string, number> = {
      summary: summaryBlock.length,
      recap: situationRecap.length,
      memory: memoryContext.length,
      lore: loreContext.length,
      entities: knownEntitiesContext.length,
      bio: bioStatus.length,
      registry: (gameWorld.hiddenRegistry ?? '').length + suppressionContext.length + dormantHooksContext.length,
      charState: characterStateBlock.length,
      pressure: worldPressure.length,
      socialWeb: socialWebBlock.length,   // v1.34
      trauma: traumaBlock.length,
      faction: factionBlock.length,
      static: staticContext.length,
      private: privateKnowledgeBlock.length,   // v1.39 (inside static, cached)
      roster: worldRosterBlock.length,     // v1.27 (inside static, cached)
      loreIndex: loreIndexBlock.length,    // v1.27 (inside static, cached)
      // v1.31 — the change-carrying blocks. Watch these: if `delta` is the
      // "nothing changed" text several turns running, the scene has stalled and
      // repetition is imminent.
      delta: sinceLastTurnBlock.length,
      overused: overusedBlock.length,       // v1.51
      ledger: sceneLedgerBlock.length,
      canon: playerCanonBlock.length,
      directives: oocDirectivesBlock.length,  // v1.35
  };

  const builtProfile = prof.finish();
  endPromptProfile();

  return {
      prompt: promptString,
      staticContext,
      oocDirectivesBlock,   // v1.37 — appended to the tail by the caller
      profile: builtProfile,                          // v1.43
      profileLine: formatPromptProfile(builtProfile), // v1.43
      blockSizes,
      ragDebug: debugInfo,
      groundedEntityIds,   // v1.52
  };
};
