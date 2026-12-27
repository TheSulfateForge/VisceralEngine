// ============================================================================
// services/registerService.ts — v1.59
//
// The post-turn REGISTER PASS. After each turn, one small background call
// reads that exchange plus the current register of each named NPC in the
// scene and returns what changed for them: what they learned (and how), keyed
// state, promises, feelings, intimate history, and — rarely — a sustained
// change in how they behave. The engine validates and applies the result
// (utils/engine/npcRegister.ts); the model never writes the record directly.
//
// It is a separate call on purpose: the live narrator skips optional fields
// (it left time_passed_minutes out of 13 of 16 turns), and a narrow
// bookkeeping prompt can be strict where a storyteller won't be. It runs
// after the turn is shown, so the player never waits on it; the next turn
// waits for it (bounded) so the record is current. Failures are logged and
// swallowed — play never depends on this call.
// ============================================================================

import { GoogleGenAI, Type } from "@google/genai";
import type { KnownEntity } from "../types";
import { registerBrief, parseRegisterDiffs, resolveWithdrawals, type RegisterDiff } from "../utils/engine/npcRegister";
import { isPendingRecord } from "../utils/engine/npcRecords";
import { getSection, KINKS_LABEL } from "../utils/engine/sheetSections";

const REGISTER_SCHEMA = {
    type: Type.OBJECT,
    properties: {
        updates: {
            type: Type.ARRAY,
            items: {
                type: Type.OBJECT,
                properties: {
                    npc: { type: Type.STRING },
                    knowledge: {
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                text: { type: Type.STRING },
                                source: { type: Type.STRING, enum: ["witnessed", "told", "rumor"] },
                                from: { type: Type.STRING, nullable: true },
                            },
                            required: ["text", "source"],
                        },
                    },
                    state: {
                        type: Type.ARRAY,
                        items: { type: Type.OBJECT, properties: { key: { type: Type.STRING }, value: { type: Type.STRING } }, required: ["key", "value"] },
                    },
                    promises: {
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                text: { type: Type.STRING },
                                by: { type: Type.STRING, enum: ["player", "npc"] },
                                status: { type: Type.STRING, enum: ["open", "kept", "broken"], nullable: true },
                            },
                            required: ["text", "by"],
                        },
                    },
                    feelings: {
                        type: Type.ARRAY,
                        items: { type: Type.OBJECT, properties: { toward: { type: Type.STRING }, text: { type: Type.STRING } }, required: ["toward", "text"] },
                    },
                    intimacy: {
                        type: Type.OBJECT,
                        nullable: true,
                        properties: {
                            acts: { type: Type.ARRAY, items: { type: Type.STRING } },
                            wants: {
                                type: Type.ARRAY,
                                items: {
                                    type: Type.OBJECT,
                                    properties: { text: { type: Type.STRING }, kind: { type: Type.STRING, enum: ["want", "limit", "not_yet"] } },
                                    required: ["text", "kind"],
                                },
                            },
                            kinks_shown: { type: Type.ARRAY, items: { type: Type.STRING } },
                        },
                    },
                    development: {
                        type: Type.OBJECT,
                        nullable: true,
                        properties: { text: { type: Type.STRING }, turns: { type: Type.ARRAY, items: { type: Type.INTEGER } } },
                        required: ["text"],
                    },
                    account: {
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                kind: { type: Type.STRING, enum: ["said", "did"] },
                                text: { type: Type.STRING },
                                to: { type: Type.STRING, nullable: true },
                            },
                            required: ["kind", "text"],
                        },
                    },
                    withdrawn: {
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: { ref: { type: Type.STRING }, now: { type: Type.STRING, nullable: true } },
                            required: ["ref"],
                        },
                    },
                    profile: {
                        type: Type.OBJECT,
                        nullable: true,
                        properties: { role: { type: Type.STRING }, looks: { type: Type.STRING }, manner: { type: Type.STRING } },
                        required: ["role", "looks", "manner"],
                    },
                },
                required: ["npc", "account"],
            },
        },
    },
    required: ["updates"],
};

/** At most this many NPCs per pass — the ones most in the scene. */
export const REGISTER_PASS_MAX_NPCS = 6;

export interface RegisterPassInput {
    pcName: string;
    turn: number;
    playerInput: string;
    narrative: string;
    npcs: KnownEntity[];
}

const buildPrompt = (input: RegisterPassInput): string => {
    const npcBlocks = input.npcs.map(e => {
        const kinks = getSection(e.personality, KINKS_LABEL).slice(0, 700);
        const ledger = (e.ledger ?? []).slice(-6).join(' | ');
        return [
            `### ${e.name}${isPendingRecord(e) ? ' — NEW, needs a profile' : ` (${e.role})`}`,
            isPendingRecord(e) && e.witnessed?.length ? `ALREADY KNOWN ABOUT THEM: ${e.witnessed.slice(-8).join(' | ')}` : '',
            `CURRENT REGISTER:\n${e.register ? registerBrief(e.register) : '(empty)'}`,
            ledger ? `RECENT LEDGER: ${ledger}` : '',
            kinks ? `SHEET — THE KINKS (only for kinks_shown):\n${kinks}` : '',
        ].filter(Boolean).join('\n');
    }).join('\n\n');

    return `You are the RECORD KEEPER for an RPG engine. You do not write story. You read ONE exchange and record what changed for each named NPC listed, as JSON.

THE PLAYER CHARACTER IS ${input.pcName}. "PLAYER" lines are ${input.pcName}'s words and actions. In the NARRATION, "I", "me" and "my" also mean ${input.pcName}.

RULES — record ONLY what happened on the page in THIS exchange, and only what the NPC's CURRENT REGISTER does not already say. Put each thing in the ONE section it belongs to:

1. knowledge — a FACT this NPC learned this exchange, about the player, another person, or the world. One self-contained sentence naming people ("Ryan told her he called the King a bastard to his face."). source "witnessed" = they saw it while present; "told" = someone said it to them (set "from"; record what they were told, even if it may be false); "rumor" = hearsay. Never what they could not have seen or heard. Max 4.
2. state — ONLY a fact about the NPC that will STILL be true next week and replaces an older value: title, marital status, residence, household role, duties, a standing arrangement or schedule (e.g. milking twice a day), a lasting injury. Max 3.
   NEVER state: where they are or how they sit/stand/lie, what they wear, what they are doing right now, how they are reacting this moment, the meal, the scene's mood, body language, technique. Those belong to the narration and are NOT recorded anywhere.
   Never record virginity or pregnancy (the engine tracks those).
3. feelings — how the NPC now feels toward a named PERSON, only if it clearly changed this exchange ("toward": the person's name). Moods toward people go HERE, never in state. Max 2.
4. promises — ONLY an explicit commitment about the future: "I will…", "I won't…", "you have my word…", made this exchange by "player" to the NPC or by "npc" to the player; or an existing promise from the register now kept or broken (repeat its text, set status). Agreements about what just happened, plans for the next hour, and summaries are NOT promises. Max 2.
5. intimacy — REQUIRED whenever anything sexual or intimate happened between them this exchange:
   acts: every such act, short labels ("kiss", "milking", "orgasm (hers)", "fingering", "oral (her giving)", "oral (him giving)", "vaginal sex"). List each act that happened, even if it happened before. The engine counts them and records the first time.
   wants: ONLY about sex and intimacy — what the NPC SAID they want ("want"), refuse ("limit") or not yet ("not_yet"). These become rules. Nothing non-sexual goes here.
   kinks_shown: items from the NPC's SHEET — THE KINKS that actually appeared on the page this exchange (use the sheet's own words); never anything not on that list.
6. development — RARE. Only when this exchange completes a pattern already visible in the register/ledger across several scenes, or is one decisive event that changes how they will behave from now on. One sentence; list the turns that show it. Almost every turn has none.
7. account — what the NPC THEMSELVES said and did in the NARRATION this exchange. This is their testimony: later the story is held to it, so accuracy matters more than brevity. Record it whether it is true or a lie; do not judge which.
   "said": every factual claim they made, one per entry — about what happened, when, who was involved, prices and terms, who knows what, what a rule is, who they are related to, where something is. Keep their own wording as far as possible and ALWAYS keep names, amounts, dates and times exactly ("Twenty solari is your half up front; the other half comes from the client at the end of the night."). "to" = who they said it to.
   "did": things they did that could matter later — gave, took, moved, hid, wrote, showed, sent, promised by action ("Handed Linden the sealed purse on the Registry step.").
   Skip small talk, opinions, gestures and tone. Skip anything already in "own account so far". Never record what the PLAYER claims the NPC said. Max 8. The NPC's own claims go HERE, never in knowledge.
8. withdrawn — ONLY when the NPC admits this exchange that a line in "own account so far" was false, wrong or a guess. "ref" = its number ("A3"); "now" = what they say instead, in one sentence, or null if they gave no replacement. A line that merely conflicts with something new is NOT withdrawn unless they admit it.
9. profile — REQUIRED for an NPC marked NEW, and only for them. role: job and ties, a few words ("cook at the Silken Knot; Fenn's mother"). looks: race, age, build, hair, clothing, as shown. manner: one or two sentences on how they treat people, what they care about or enjoy, and how they talk, as shown on the page; describe a person with feelings, not a job function. Use only what is on the page or under ALREADY KNOWN ABOUT THEM.
10. Leave a field out when nothing qualifies. An NPC with nothing new at all gets no entry.
11. Use the NPC's exact name as given in the ### heading.

THIS IS TURN ${input.turn}.

NAMED NPCS IN THE SCENE:
${npcBlocks}

PLAYER:
${input.playerInput}

NARRATION:
${input.narrative}`;
};

export class RegisterService {
    constructor(
        private ai: GoogleGenAI,
        private modelName: string,
        private thinkingConfig?: Record<string, unknown>,
    ) {}

    async extract(input: RegisterPassInput): Promise<RegisterDiff[] | null> {
        if (input.npcs.length === 0) return [];
        try {
            const response = await this.ai.models.generateContent({
                model: this.modelName,
                contents: buildPrompt(input),
                config: {
                    ...(this.thinkingConfig ? { thinkingConfig: this.thinkingConfig } : {}),
                    responseMimeType: "application/json",
                    responseSchema: REGISTER_SCHEMA,
                },
            });
            return resolveWithdrawals(parseRegisterDiffs(JSON.parse(response.text || "{}")), input.npcs);
        } catch (e) {
            console.warn("[NPC REGISTER] pass failed:", e);
            return null;
        }
    }
}

export const _buildRegisterPrompt = buildPrompt; // tests
