import type { PipelineStep, TurnContext } from '../types';
import {
    syncEntityLocationsFromWorldTick,
    updateEntityPresence,
    applyStatusTransitions,
    demoteRemoteNearby,
    detectEntityDeaths,
    detectLoreDeaths,
    processLocationUpdate,
    inferPlayerLocation,
    deduplicateLocationGraph,
    ENTITY_EXTRACTION_BLACKLIST
} from '../../engine';
import { checkNameCollision, registerEntityName } from '../../nameResolver';
import { detectPlayerFraming } from '../../engine/playerFraming';
import { mergeLedger } from '../../engine/npcMemory';
import { ensureNpcRecords } from '../../engine/npcRecords';
import { detectStoryChallenge } from '../../engine/npcAccount';
import { voiceSampleRejection, isFigurativeVoiceSample } from '../../engine/npcRhetoric';
import { hasAuthoredVoice, stripDeliveryFromImpression } from '../../engine/npcVoice'; // v1.63
import { RELATIONSHIP_LEVELS, type RelationshipLevel } from '../../../types';
import { RELATIONSHIP_MAX_STEPS_PER_TURN } from '../../../config/engineConfig';

/** v1.28: level a character-sheet-declared relationship enters the world at. */
const DECLARED_RELATIONSHIP_FLOOR: RelationshipLevel = 'WARM';

/** Declared relationships whose text reads adversarial are not auto-warmed. */
const HOSTILE_RELATIONSHIP_HINTS = /\b(estranged|hate[sd]?|rival|enem|feud|betray|disowned|nemesis|abusive|hostile|exiled|vendetta)\w*/i;

/**
 * v1.28: match an entity name against the free-text relationships on the
 * character sheet (e.g. "Anwen Drevast (twin sister)"). Returns the matching
 * declaration, or null.
 */
const declaredRelationshipFor = (
    entityName: string,
    relationships: string[],
): string | null => {
    const tokens = significantNameParts(entityName);
    if (tokens.length === 0) return null;

    for (const declaration of relationships) {
        if (!declaration || HOSTILE_RELATIONSHIP_HINTS.test(declaration)) continue;
        const declaredTokens = significantNameParts(declaration.replace(/\([^)]*\)/g, ''));
        // Require the given name plus one more token, or an exact single-token
        // match — same standard the dedup matcher uses, so "Anwen" alone will
        // not claim "Anwen Sarath".
        const shared = tokens.filter(t => declaredTokens.includes(t));
        if (shared.length >= 2 || (tokens.length === 1 && shared.length === 1)) {
            return declaration;
        }
    }
    return null;
};

/**
 * v1.28: relationship ratchet.
 *
 * relationship_level was entirely model-owned. The response schema requires the
 * field on every entity update, so the model re-declared it from scratch every
 * turn with nothing anchoring it to what the relationship had actually become.
 * The observed result in long campaigns was that firmly established allies —
 * family, protectors, love interests — silently reverted to NEUTRAL, which in
 * turn starved the world-pulse brief (it filters on relationship_level) and
 * removed any signal telling the narrator these people were allies at all.
 *
 * Movement is now capped at RELATIONSHIP_MAX_STEPS_PER_TURN steps along the
 * NEMESIS→DEVOTED ladder. A bond can still break — it just has to be walked
 * down a rung at a time in view of the player, rather than teleporting.
 */
const clampRelationshipMovement = (
    previous: RelationshipLevel | undefined,
    proposed: RelationshipLevel | undefined,
    entityName: string,
    debugLogs: { timestamp: string; message: string; type: string }[],
): RelationshipLevel | undefined => {
    if (!previous || !proposed || previous === proposed) return proposed ?? previous;

    const from = RELATIONSHIP_LEVELS.indexOf(previous);
    const to = RELATIONSHIP_LEVELS.indexOf(proposed);
    if (from < 0 || to < 0) return proposed;

    const distance = Math.abs(to - from);
    if (distance <= RELATIONSHIP_MAX_STEPS_PER_TURN) return proposed;

    const direction = to > from ? 1 : -1;
    const clamped = RELATIONSHIP_LEVELS[from + direction * RELATIONSHIP_MAX_STEPS_PER_TURN];
    debugLogs.push({
        timestamp: new Date().toISOString(),
        message: `[RELATIONSHIP RATCHET — v1.28] ${entityName}: model proposed ${previous} → ${proposed} ` +
            `(${distance} steps) in a single turn. Clamped to ${clamped}. Relationships move one rung per turn ` +
            `so long-established bonds cannot silently reset.`,
        type: 'warning',
    });
    return clamped;
};

/**
 * v1.23: Significant name parts — parens stripped, lowercased, short/blacklisted
 * tokens (incl. honorifics like "Lord"/"Countess") dropped. The FIRST entry is
 * treated as the given name.
 */
const significantNameParts = (name: string): string[] =>
    name
        .replace(/\([^)]*\)/g, '')
        .split(/\s+/)
        .map(p => p.toLowerCase().trim())
        .filter(p => p.length >= 3 && !ENTITY_EXTRACTION_BLACKLIST.has(p));

/**
 * v1.23: Two entity records describe the SAME person only when they share a
 * given name (first significant token) AND at least one other token (typically
 * the surname) — or, for single-token names, an exact token match.
 *
 * This is the core fix for the "33 seed NPCs collapse to ~18" bug: the old
 * dedup treated ANY shared name part as a duplicate, so same-surname family
 * members ("Aster/Lyrelle/Cassian/... Verancourt") were merged into one
 * record. Requiring a given-name match keeps relatives distinct while still
 * merging title/format variants of one individual
 * ("Halric Vance" ⇄ "Guildmaster Halric Vance").
 */
const isSamePerson = (nameA: string, nameB: string): boolean => {
    const a = significantNameParts(nameA);
    const b = significantNameParts(nameB);
    if (a.length === 0 || b.length === 0) return false;
    if (a.length === 1 || b.length === 1) return a.some(p => b.includes(p));
    return a[0] === b[0] && a.slice(1).some(p => b.includes(p));
};

/**
 * v1.24: Code-side enforcement of the §10 "one-of-four cap". The model has a
 * known failure mode of default-filling NEW NPCs with threat-archetype traits
 * (predatory/cold/calculating/clinical + synonyms). The prompt asks it not
 * to; this enforces it. For a comma/semicolon-separated personality string,
 * segments containing an archetype trait beyond the FIRST archetype-bearing
 * segment are dropped. Non-list personalities (no separators) pass through
 * untouched — surgery on prose risks mangling dual-layer structures.
 */
const ARCHETYPE_TRAIT_RE = /\b(predator(?:y|ial)?|cold(?:ly)?|calculating|calculated|clinical|shrewd|detached|opportunistic|analytical|cunning|icy|glacial|surgical)\b/i;

const enforcePersonalityDiversity = (
    personality: string,
    entityName: string,
    debugLogs: TurnContext['debugLogs'],
): string => {
    // Dual-layer personalities are deliberate structures — never edit them.
    if (/performed surface|actual core/i.test(personality)) return personality;
    const segments = personality.split(/([,;])/); // keep separators
    const archetypeSegs = segments.filter(s => ARCHETYPE_TRAIT_RE.test(s));
    if (archetypeSegs.length < 2) return personality;
    if (!/[,;]/.test(personality)) return personality; // prose — leave alone

    let kept = 0;
    const out: string[] = [];
    for (const seg of segments) {
        if (seg === ',' || seg === ';') { out.push(seg); continue; }
        if (ARCHETYPE_TRAIT_RE.test(seg)) {
            kept++;
            if (kept > 1) continue; // drop archetype traits beyond the first
        }
        out.push(seg);
    }
    const result = out.join('')
        .replace(/[,;]\s*[,;]/g, ',')     // collapse doubled separators
        .replace(/^\s*[,;]\s*|\s*[,;]\s*$/g, '') // trim dangling separators
        .trim();
    if (result !== personality.trim()) {
        debugLogs.push({
            timestamp: new Date().toISOString(),
            message: `[PERSONALITY CAP — v1.24] "${entityName}" arrived with ${archetypeSegs.length} threat-archetype traits; §10 allows one. Trimmed to: "${result}"`,
            type: 'warning',
        });
    }
    return result || personality;
};

/**
 * Step 6: Entity Pipeline — v1.8: Enhanced dedup with fuzzy name matching
 *
 * Processes known entity updates, deduplicates, handles name collisions,
 * updates entity presence/status based on narrative and world_tick,
 * and processes location updates.
 */
export const entityLifecycleStep: PipelineStep = {
    name: '06-entityLifecycle',
    execute: (ctx: TurnContext): TurnContext => {
        const r = ctx.sanitisedResponse;

        // Collect banned-name replacement values so we know which names might be
        // artificial collisions (two different NPCs renamed to the same name).
        const bannedReplacementNames = new Set(
            Object.values(ctx.nameMap).map(v => v.toLowerCase())
        );

        let updatedKnownEntities = [...(ctx.previousWorld.knownEntities || [])];

        // ------------------------------------------------------------------
        // v1.35 — voice-sample hygiene.
        //
        // `voice_sample` is re-injected into [ACTIVE ENTITIES] every turn as
        // "write their dialogue in THIS register", so whatever lands here
        // becomes a standing instruction for the rest of the campaign. In the
        // 2026-08-31 saves the engine had captured a TAUTOLOGY as Maribel's
        // voice ("If the tools are what you need, then they are what you shall
        // have") and a TWO-HORN ASSERTION ABOUT THE PLAYER as Elspeth's ("You
        // don't glide. You disappear."), then dutifully told the model to keep
        // writing that way — which is exactly what it did, for thirty-five and
        // eighteen turns respectively.
        //
        // A sample captures DICTION, not argument. Reject the figure at the
        // door; the merge below preserves whatever sample the entity already
        // had, so a rejection costs nothing.
        // ------------------------------------------------------------------
        const entityNames = updatedKnownEntities.map(e => e.name).filter(Boolean);
        if (r.known_entity_updates) {
            for (const update of r.known_entity_updates) {
                // v1.46: a comparison in the sample is rejected at capture too.
                // Not added to voiceSampleRejection, because that also drives
                // the retro-scrub below, and stored samples are filtered at
                // prompt time rather than deleted (see promptUtils).
                const reason = voiceSampleRejection(update.voice_sample, entityNames)
                    ?? (isFigurativeVoiceSample(update.voice_sample) ? 'figurative' : null);
                if (reason) {
                    ctx.debugLogs.push({
                        timestamp: new Date().toISOString(),
                        message: `[VOICE SAMPLE — v1.35] REJECTED for ${update.name}: ${reason} — ` +
                            `"${(update.voice_sample ?? '').slice(0, 120)}". A voice sample anchors diction ` +
                            `and rhythm, not a rhetorical shape; capturing the shape makes the engine ` +
                            `instruct itself to repeat it every turn.`,
                        type: 'warning',
                    });
                    update.voice_sample = undefined;
                }
            }
        }

        // Retro-scrub: saves made before v1.35 are already carrying the figure.
        // Maribel and Elspeth do not stop arguing in tautologies just because
        // new captures are filtered — the bad sample is in their record and is
        // being injected right now. Self-limiting: once cleared, there is
        // nothing left to match, so this logs at most once per entity.
        updatedKnownEntities = updatedKnownEntities.map(e => {
            const reason = voiceSampleRejection(e.voice_sample, entityNames);
            if (!reason) return e;
            ctx.debugLogs.push({
                timestamp: new Date().toISOString(),
                message: `[VOICE SAMPLE — v1.35] SCRUBBED stored sample for ${e.name}: ${reason} — ` +
                    `"${(e.voice_sample ?? '').slice(0, 120)}".`,
                type: 'warning',
            });
            return { ...e, voice_sample: undefined };
        });

        // Multi-strategy entity dedup with fuzzy name matching
        if (r.known_entity_updates) {
            for (const update of r.known_entity_updates) {
                let existingIdx = updatedKnownEntities.findIndex(e => e.id === update.id);

                if (existingIdx < 0) {
                    existingIdx = updatedKnownEntities.findIndex(e => e.name === update.name);
                }

                if (existingIdx < 0) {
                    // v1.23: Person-identity match — requires a given-name match,
                    // not just a shared surname (see isSamePerson).
                    const updateNameParts = significantNameParts(update.name);

                    if (updateNameParts.length > 0) {
                        existingIdx = updatedKnownEntities.findIndex(e => {
                            if (!isSamePerson(update.name, e.name)) return false;

                            const existingParts = significantNameParts(e.name);
                            const matchedParts = existingParts.filter(ep => updateNameParts.includes(ep));
                            const isBannedNameCollision = matchedParts.some(p => bannedReplacementNames.has(p));

                            if (isBannedNameCollision) {
                                const updateRole = (update.role ?? '').toLowerCase();
                                const existingRole = (e.role ?? '').toLowerCase();
                                const roleWords = (role: string) => new Set(
                                    role.split(/[\s/,()]+/).filter(w => w.length >= 3)
                                );
                                const updateRoleWords = roleWords(updateRole);
                                const existingRoleWords = roleWords(existingRole);
                                const sharedRoleWords = [...updateRoleWords].filter(w => existingRoleWords.has(w));

                                if (updateRoleWords.size >= 1 && existingRoleWords.size >= 1 && sharedRoleWords.length === 0) {
                                    return false;
                                }
                            }

                            return true;
                        });

                        if (existingIdx >= 0) {
                            ctx.debugLogs.push({
                                timestamp: new Date().toISOString(),
                                message: `[ENTITY DEDUP — v1.8 FUZZY MATCH] "${update.name}" (${update.id}) matched existing "${updatedKnownEntities[existingIdx].name}" (${updatedKnownEntities[existingIdx].id}) via first-name overlap. Updating in place.`,
                                type: 'warning'
                            });
                        }
                    }
                }

                if (existingIdx >= 0) {
                    const existingEntity = updatedKnownEntities[existingIdx];
                    // v1.24 CRITICAL FIX: merge INTO the existing record instead
                    // of replacing it. The response schema doesn't carry
                    // personality/voice_sample/lifecycle fields, so the old
                    // `{ ...update, id }` replacement silently WIPED canonical
                    // personality every time the model updated an entity — a
                    // primary cause of NPC voice drift in long campaigns.
                    const merged = {
                        ...existingEntity,
                        ...update,
                        id: existingEntity.id,
                    };
                    // Engine-owned fields: an absent/blank update never clears them.
                    if (!merged.personality?.trim()) merged.personality = existingEntity.personality;
                    if (!merged.voice_sample?.trim()) merged.voice_sample = existingEntity.voice_sample;
                    // v1.63: an NPC whose author wrote a Voice section is never
                    // given a harvested sample. Samples are the model's own
                    // dialogue; capturing them is how every NPC in the
                    // 2026-12-12 Soren save converged on one clipped register.
                    if (
                        hasAuthoredVoice(existingEntity) &&
                        update.voice_sample?.trim() &&
                        update.voice_sample.trim() !== (existingEntity.voice_sample ?? '').trim()
                    ) {
                        ctx.debugLogs.push({
                            timestamp: new Date().toISOString(),
                            message: `[VOICE SAMPLE — v1.63] NOT CAPTURED for ${existingEntity.name}: the record has an authored Voice section, ` +
                                `which outranks a line of the model's own dialogue — "${update.voice_sample.trim().slice(0, 120)}".`,
                            type: 'info',
                        });
                        merged.voice_sample = existingEntity.voice_sample;
                    }
                    // v1.63: the impression is a situational read, not a manner
                    // description. "Not softened, not grateful; practical, and
                    // watching." was re-injected every turn and written to.
                    if (update.impression !== undefined) {
                        const { text, removed } = stripDeliveryFromImpression(merged.impression);
                        if (removed.length > 0) {
                            ctx.debugLogs.push({
                                timestamp: new Date().toISOString(),
                                message: `[IMPRESSION — v1.63] ${existingEntity.name}: removed manner/delivery description ` +
                                    `(${removed.map(r => `"${r}"`).join(', ')}) — how a character talks comes from their record, ` +
                                    `not from the model's last read of them.`,
                                type: 'info',
                            });
                            merged.impression = text;
                        }
                    }
                    // v1.58: the ledger is history — extend it, never replace it.
                    // The model sends only the latest beats; spreading them over
                    // the record erased everything older (Prosper Calder forgot
                    // the court scene). `witnessed` is engine-owned.
                    merged.ledger = mergeLedger(existingEntity.ledger, update.ledger);
                    merged.witnessed = existingEntity.witnessed;
                    // v1.48: bodies are author/engine-owned. The model reports
                    // body changes through body_events, never by rewriting the record.
                    merged.appearance = existingEntity.appearance;
                    merged.body = existingEntity.body;
                    merged.bodyState = existingEntity.bodyState;
                    // v1.28: relationship_level is now engine-anchored too. An
                    // omitted value keeps the established relationship instead
                    // of falling through to the schema default, and any value
                    // present is clamped to one rung of movement per turn.
                    merged.relationship_level = clampRelationshipMovement(
                        existingEntity.relationship_level,
                        update.relationship_level,
                        existingEntity.name,
                        ctx.debugLogs,
                    ) ?? existingEntity.relationship_level;
                    merged.status = existingEntity.status;
                    merged.lastSeenTurn = existingEntity.lastSeenTurn;
                    merged.firstSeenTurn = existingEntity.firstSeenTurn;
                    merged.statusChangedTurn = existingEntity.statusChangedTurn;
                    merged.exitReason = existingEntity.exitReason;
                    updatedKnownEntities[existingIdx] = merged;
                } else {
                    // v1.24: New entity — enforce the one-of-four archetype cap
                    // in code before the record enters the registry.
                    const newEntity = { ...update };
                    // v1.48: tracked body state is engine-owned from birth.
                    delete (newEntity as { bodyState?: unknown }).bodyState;

                    // v1.28: seed declared relationships. The character sheet
                    // already states who these people are ("Anwen Drevast (twin
                    // sister)"), but nothing carried that into the entity
                    // record, so the player's own family entered the world as
                    // NEUTRAL strangers and stayed there. Only ever raises, never
                    // lowers, and skips relationships described in hostile terms.
                    const declared = declaredRelationshipFor(
                        newEntity.name,
                        ctx.previousCharacter?.relationships ?? [],
                    );
                    if (
                        declared &&
                        RELATIONSHIP_LEVELS.indexOf(newEntity.relationship_level) <
                        RELATIONSHIP_LEVELS.indexOf(DECLARED_RELATIONSHIP_FLOOR)
                    ) {
                        ctx.debugLogs.push({
                            timestamp: new Date().toISOString(),
                            message: `[RELATIONSHIP SEEDED — v1.28] ${newEntity.name}: entered as ` +
                                `${newEntity.relationship_level}, raised to ${DECLARED_RELATIONSHIP_FLOOR} — ` +
                                `declared on the character sheet as "${declared}".`,
                            type: 'info',
                        });
                        newEntity.relationship_level = DECLARED_RELATIONSHIP_FLOOR;
                    }

                    if (newEntity.personality?.trim()) {
                        newEntity.personality = enforcePersonalityDiversity(
                            newEntity.personality,
                            newEntity.name,
                            ctx.debugLogs,
                        );
                    }
                    updatedKnownEntities.push(newEntity);
                }
            }
        }

        // v1.15: Register all entity names and block collisions
        if (r.known_entity_updates) {
            const existingNames = updatedKnownEntities.map(e => e.name);
            for (const update of r.known_entity_updates) {
                const collision = checkNameCollision(
                    update.name,
                    ctx.usedNames,
                    existingNames
                );
                if (collision) {
                    ctx.debugLogs.push({
                        timestamp: new Date().toISOString(),
                        message: `[NAME COLLISION — v1.15] "${update.name}" contains name part "${collision}" already used by another character in this story. New entity BLOCKED.`,
                        type: 'error'
                    });
                    const colIdx = updatedKnownEntities.findIndex(e => e.name === update.name);
                    if (colIdx >= 0 && !existingNames.includes(update.name)) {
                        updatedKnownEntities.splice(colIdx, 1);
                    }
                }
            }
        }

        // v1.67: anyone named who acts in the scene gets a record, whether or
        // not the model remembered to send one.
        {
            const { entities: withRecords, created } = ensureNpcRecords({
                entities: updatedKnownEntities,
                npcActions: r.world_tick?.npc_actions ?? [],
                npcInteraction: r.npc_interaction,
                narrative: r.narrative ?? '',
                notPeople: [
                    ...(ctx.previousWorld.factions ?? []).map(f => f.name),
                    ...Object.values(ctx.previousWorld.locationGraph?.nodes ?? {}).map(n => n.displayName),
                ],
                playerName: ctx.previousCharacter?.name ?? '',
                playerLocation: r.location_update?.location_name ?? ctx.previousWorld.location ?? '',
                turn: ctx.currentTurn,
            });
            if (created.length > 0) {
                updatedKnownEntities = withRecords;
                ctx.debugLogs.push({
                    timestamp: new Date().toISOString(),
                    message: `[NPC RECORD — v1.67] Created for ${created.join(', ')} — acted in the scene without a record. The register pass fills in role, looks and manner.`,
                    type: 'success',
                });
            }
        }

        // v1.15: Register all current entity names
        for (const entity of updatedKnownEntities) {
            const updatedRegistry = registerEntityName(entity.name, ctx.usedNames);
            if (updatedRegistry !== ctx.usedNames) {
                ctx.usedNames.length = 0;
                ctx.usedNames.push(...updatedRegistry);
            }
        }

        // v1.23: Post-processing dedup pass — person-identity based.
        // Compares each entity against already-kept entities via isSamePerson
        // so same-surname relatives are preserved. (Previously keyed on any
        // shared name part, which collapsed entire noble houses into one NPC.)
        {
            const keptIdx: number[] = [];
            const toRemove = new Set<number>();

            for (let i = 0; i < updatedKnownEntities.length; i++) {
                const entity = updatedKnownEntities[i];
                let dupKi = -1;

                for (const ki of keptIdx) {
                    const other = updatedKnownEntities[ki];
                    if (!isSamePerson(entity.name, other.name)) continue;

                    // Distinct people renamed onto the same banned replacement
                    // name but holding clearly different roles are NOT duplicates.
                    const sharedParts = significantNameParts(entity.name)
                        .filter(p => significantNameParts(other.name).includes(p));
                    const isBannedCollision = sharedParts.some(p => bannedReplacementNames.has(p));
                    if (isBannedCollision) {
                        const roleWords = (role: string) => new Set(
                            (role ?? '').toLowerCase().split(/[\s/,()]+/).filter(w => w.length >= 3)
                        );
                        const entityRoleWords = roleWords(entity.role);
                        const otherRoleWords = roleWords(other.role);
                        const sharedRoleWords = [...entityRoleWords].filter(w => otherRoleWords.has(w));
                        if (entityRoleWords.size >= 1 && otherRoleWords.size >= 1 && sharedRoleWords.length === 0) {
                            continue;
                        }
                    }

                    dupKi = ki;
                    break;
                }

                if (dupKi >= 0) {
                    const other = updatedKnownEntities[dupKi];
                    const keepCurrent = (entity.impression ?? '').length > (other.impression ?? '').length;
                    // v1.24: Before discarding the loser, rescue canonical
                    // fields the winner lacks. Previously a name-variant
                    // duplicate with a longer impression could win and take
                    // the seed personality down with the discarded record.
                    // Copy-on-write: entity objects are shared with the undo
                    // snapshot, so never mutate them in place.
                    const winnerIdx = keepCurrent ? i : dupKi;
                    const winner = updatedKnownEntities[winnerIdx];
                    const loser = keepCurrent ? other : entity;
                    const rescued = { ...winner };
                    let rescuedAny = false;
                    if (!rescued.personality?.trim() && loser.personality?.trim()) {
                        rescued.personality = loser.personality;
                        rescuedAny = true;
                    }
                    if (!rescued.voice_sample?.trim() && loser.voice_sample?.trim()) {
                        rescued.voice_sample = loser.voice_sample;
                        rescuedAny = true;
                    }
                    if ((rescued.ledger?.length ?? 0) === 0 && (loser.ledger?.length ?? 0) > 0) {
                        rescued.ledger = loser.ledger;
                        rescuedAny = true;
                    }
                    if (rescuedAny) {
                        updatedKnownEntities[winnerIdx] = rescued;
                    }
                    if (keepCurrent) {
                        toRemove.add(dupKi);
                        keptIdx[keptIdx.indexOf(dupKi)] = i;
                    } else {
                        toRemove.add(i);
                    }
                    ctx.debugLogs.push({
                        timestamp: new Date().toISOString(),
                        message: `[ENTITY DEDUP — v1.23 POST-PROCESS] "${entity.name}" and "${other.name}" resolved to the same person. Keeping the more detailed record.`,
                        type: 'warning'
                    });
                } else {
                    keptIdx.push(i);
                }
            }

            if (toRemove.size > 0) {
                updatedKnownEntities = updatedKnownEntities.filter((_, i) => !toRemove.has(i));
            }
        }

        // v1.12 FIX SE-5: Entity Location Sync from world_tick NPC actions
        if (r.world_tick?.npc_actions) {
            updatedKnownEntities = syncEntityLocationsFromWorldTick(
                updatedKnownEntities,
                r.world_tick.npc_actions,
                r.hidden_update ?? '',
                ctx.debugLogs,
                ctx.previousCharacter?.name
            );
        }

        // v1.51: Resolve where the PLAYER is this turn BEFORE presence and
        // status transitions run. Previously both used last turn's location,
        // so an NPC acting this turn was pinned to the room the player had
        // just left, and applyStatusTransitions never saw the player move
        // (it compared the old location to itself). Companions who walk with
        // the player are on-screen actors and are carried to the new place by
        // updateEntityPresence; everyone else is left behind as 'nearby'.
        const previousPlayerLocation = ctx.previousWorld.location ?? '';
        let newPlayerLocation = previousPlayerLocation;

        // v1.14: Location Proximity Graph
        let updatedLocationGraph = ctx.previousWorld.locationGraph ?? {
            nodes: {},
            edges: [],
            playerLocationId: ''
        };

        updatedLocationGraph = deduplicateLocationGraph(updatedLocationGraph, ctx.debugLogs);

        if (r.location_update) {
            updatedLocationGraph = processLocationUpdate(
                updatedLocationGraph,
                r.location_update,
                ctx.currentTurn,
                ctx.debugLogs
            );
            newPlayerLocation = r.location_update.location_name;
        } else {
            const inferred = inferPlayerLocation(updatedLocationGraph, r.narrative, newPlayerLocation);
            if (inferred !== newPlayerLocation) {
                newPlayerLocation = inferred;
            }
        }

        // v1.14: Entity Status Lifecycle
        updatedKnownEntities = updateEntityPresence(
            updatedKnownEntities,
            r.narrative,
            r.world_tick?.npc_actions ?? [],
            r.npc_interaction,
            ctx.currentTurn,
            newPlayerLocation,
            ctx.debugLogs,
            previousPlayerLocation
        );

        updatedKnownEntities = applyStatusTransitions(
            updatedKnownEntities,
            ctx.currentTurn,
            newPlayerLocation,
            previousPlayerLocation,
            ctx.previousWorld.emergingThreats ?? [],
            ctx.debugLogs
        );

        // v1.54: an NPC placed in another known town is distant, not nearby.
        updatedKnownEntities = demoteRemoteNearby(
            updatedKnownEntities,
            updatedLocationGraph,
            newPlayerLocation,
            ctx.currentTurn,
            ctx.debugLogs
        );

        updatedKnownEntities = detectEntityDeaths(
            updatedKnownEntities,
            r.known_entity_updates,
            r.narrative,
            ctx.debugLogs
        );

        updatedKnownEntities = detectLoreDeaths(
            updatedKnownEntities,
            ctx.previousWorld.lore ?? [],
            ctx.debugLogs
        );

        // -------------------------------------------------------------------
        // v1.29: PLAYER CORRECTIONS BECOME STATE.
        //
        // When the player explicitly rejects how an NPC has been reading them,
        // that used to exist only as prose in the transcript — the model might
        // attend to it on the turn it was said, and nothing carried it forward.
        // In the reviewed save the player corrected the same NPC twice and that
        // NPC's ledger still read, after sixteen turns, ["Initiated a private
        // conversation with the PC."]. Each turn re-derived the same stance
        // from the same inputs and re-escalated.
        //
        // Writing the correction to the ledger puts it in the ACTIVE ENTITIES
        // block of every subsequent prompt, so the NPC has to carry it the way
        // a person carries having been told they misjudged someone.
        // -------------------------------------------------------------------
        const framing = detectPlayerFraming(ctx.playerInput);
        // v1.67: "that doesn't mean I'm stupid" inside a list of contradictions
        // is about the story, not about how the NPC reads the player.
        if (framing.corrected && detectStoryChallenge(ctx.playerInput).length === 0) {
            // Attribute to whoever is actually on stage — present/nearby
            // entities the player could plausibly be answering.
            const inScene = updatedKnownEntities.filter(
                e => !e.status || e.status === 'present' || e.status === 'nearby'
            );
            const targets = inScene.length > 0 ? inScene : [];
            const note =
                `T${ctx.currentTurn}: PC pushed back on this NPC's reading of him — ` +
                `"${framing.correctionMarkers[0]}". Do not re-assert that framing.`;

            for (const entity of targets) {
                const ledger = [...(entity.ledger ?? [])];
                // Don't stack near-identical entries turn after turn.
                const alreadyNoted = ledger.some(l => l.includes('pushed back on this NPC'));
                if (alreadyNoted) {
                    ledger[ledger.length - 1] = note;
                } else {
                    ledger.push(note);
                }
                const idx = updatedKnownEntities.findIndex(e => e.id === entity.id);
                if (idx >= 0) updatedKnownEntities[idx] = { ...entity, ledger };
            }

            ctx.debugLogs.push({
                timestamp: new Date().toISOString(),
                message: targets.length > 0
                    ? `[PLAYER CORRECTION — v1.29] Recorded to ledger for ${targets.map(t => t.name).join(', ')}: "${framing.correctionMarkers[0]}". The rejected framing must be dropped, not restated.`
                    : `[PLAYER CORRECTION — v1.29] Detected ("${framing.correctionMarkers[0]}") but no in-scene entity to attribute it to.`,
                type: 'info',
            });
        }

        // Update context
        ctx.updatedKnownEntities = updatedKnownEntities;
        ctx.newPlayerLocation = newPlayerLocation;
        ctx.worldUpdate = {
            ...ctx.worldUpdate,
            knownEntities: updatedKnownEntities,
            location: newPlayerLocation,
            locationGraph: updatedLocationGraph
        };

        return ctx;
    }
};
