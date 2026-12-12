// ============================================================================
// utils/worldSeedBodies.ts — v1.48: NPC Body blocks straight from the source
// ============================================================================
//
// The seed builder hands the whole seed document to Gemini, which returns NPC
// records with description/personality/goals. A "Body:" block (Format Spec
// Rule 7D) is exact, labeled data — exactly the kind of thing an extraction
// model paraphrases, folds into the description, or drops. So the engine
// reads it itself: split the SOURCE on its "=== Name ===" dividers, find each
// NPC's own section by name, and parse the labeled block with plain code.
//
// Precedence: a body the author already edited in the seed editor wins over
// the source, which wins over nothing.
// ============================================================================

import type { BodyProfile, WorldSeedNPC } from '../types';
import { parseLabeledBody } from './engine/bodyModel';
import { parseSheetSections, CORE_LABEL, KINKS_LABEL, VOICE_SECTION_LABEL } from './engine/sheetSections';

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Every "=== Name ===" section of a seed document, keyed by normalised name. */
export const splitSeedSections = (source: string): Map<string, string> => {
    const out = new Map<string, string>();
    const re = /^===\s*(.+?)\s*===\s*$/gm;
    const hits = [...source.matchAll(re)];
    hits.forEach((m, i) => {
        const start = (m.index ?? 0) + m[0].length;
        const end = i + 1 < hits.length ? hits[i + 1].index ?? source.length : source.length;
        const name = m[1].replace(/^rule\s*:\s*/i, '');
        out.set(norm(name), source.slice(start, end));
    });
    return out;
};

const hasAny = (b: BodyProfile) => Object.keys(b).length > 0;

/**
 * Attach each NPC's labeled Body block from `source`. Also carries forward any
 * body an earlier version of the seed already had (an expand pass returns
 * fresh records from Gemini, which would otherwise lose them).
 */
export const attachNpcBodies = (
    npcs: WorldSeedNPC[],
    source: string,
    previous: WorldSeedNPC[] = [],
): { npcs: WorldSeedNPC[]; attached: string[] } => {
    const sections = splitSeedSections(source ?? '');
    const prevByName = new Map(previous.map(n => [norm(n.name), n]));
    const attached: string[] = [];
    const out = npcs.map(npc => {
        const key = norm(npc.name);
        // Exact header first; else a header that contains / is contained by the
        // extracted name ("Lady Elsabet Hartwell" vs "Elsabet Hartwell").
        let section = sections.get(key);
        if (section === undefined) {
            for (const [k, v] of sections) {
                if (k && (k.includes(key) || key.includes(k))) { section = v; break; }
            }
        }
        const fromSource = section ? parseLabeledBody(section) : {};
        // The extractor may also have copied the block into description.
        const fromDescription = parseLabeledBody(npc.description ?? '');
        const prev = prevByName.get(key);
        const merged: BodyProfile = { ...fromDescription, ...fromSource, ...(prev?.body ?? {}), ...(npc.body ?? {}) };
        const appearance = npc.appearance ?? prev?.appearance;
        if (!hasAny(merged)) return appearance ? { ...npc, appearance } : npc;
        if (hasAny(fromSource) || hasAny(fromDescription)) attached.push(npc.name);
        return { ...npc, body: merged, ...(appearance ? { appearance } : {}) };
    });
    return { npcs: out, attached };
};


// ============================================================================
// v1.63: NPC Voice sections straight from the source
// ============================================================================
//
// A `Voice:` line sits inside Personality, after Actual Core and before The
// Kinks (Format Spec Rule 7F). Personality reaches the engine through the
// extraction model, whose prompt says "copy verbatim" — but a model that
// paraphrases one sub-section or drops it is exactly the failure Body blocks
// had. So the Voice text is read from the SOURCE by code and written into the
// extracted personality: replaced if the model reworded it, inserted (after
// Actual Core) if it dropped it.
// ============================================================================

/** The NPC's own "=== Name ===" section, matched the same way as Body blocks. */
const findNpcSection = (sections: Map<string, string>, name: string): string | undefined => {
    const key = norm(name);
    const exact = sections.get(key);
    if (exact !== undefined) return exact;
    for (const [k, v] of sections) {
        if (k && (k.includes(key) || key.includes(k))) return v;
    }
    return undefined;
};

/** The Personality field of one NPC section: from "Personality:" to "Goals:" (or the end). */
export const personalityFieldFromSection = (section: string): string => {
    const m = section.match(/^\s*Personality\s*:\s*([\s\S]*?)(?=^\s*Goals?\s*:|(?![\s\S]))/im);
    return (m?.[1] ?? '').trim();
};

/** The Voice body inside one Personality text, or ''. */
const voiceOf = (personality: string | undefined): string =>
    parseSheetSections(personality ?? '').sections.find(s => s.label === VOICE_SECTION_LABEL)?.body ?? '';

/**
 * Put `voice` into `personality` as its Voice section: replacing an existing
 * one in place, or inserting it after Actual Core (else before The Kinks, else
 * at the end). Returns the record unchanged when it already carries this text.
 */
export const withVoiceSection = (personality: string, voice: string): string => {
    const text = personality.trim();
    const v = voice.trim();
    if (!v) return text;
    const parsed = parseSheetSections(text);
    const existing = parsed.sections.find(s => s.label === VOICE_SECTION_LABEL);
    if (existing && existing.body.replace(/\s+/g, ' ') === v.replace(/\s+/g, ' ')) return text;

    const others = parsed.sections.filter(s => s.label !== VOICE_SECTION_LABEL);
    const lines = others.map(s => `${s.rawLabel}: ${s.body}`);
    let at = others.findIndex(s => s.label === CORE_LABEL);
    if (at >= 0) at += 1;
    else {
        at = others.findIndex(s => s.label === KINKS_LABEL);
        if (at < 0) at = others.length;
    }
    lines.splice(at, 0, `${VOICE_SECTION_LABEL}: ${v}`);
    return [parsed.preamble, ...lines].filter(Boolean).join('\n');
};

/**
 * Write each NPC's source Voice section into its extracted personality.
 *
 * `previous` covers the expand pass: an existing NPC whose fresh record came
 * back without a Voice keeps the one it already had.
 */
export const attachNpcVoices = (
    npcs: WorldSeedNPC[],
    source: string,
    previous: WorldSeedNPC[] = [],
): { npcs: WorldSeedNPC[]; restored: string[] } => {
    const sections = splitSeedSections(source ?? '');
    const prevByName = new Map(previous.map(n => [norm(n.name), n]));
    const restored: string[] = [];
    const out = npcs.map(npc => {
        const section = findNpcSection(sections, npc.name);
        const fromSource = section ? voiceOf(personalityFieldFromSection(section)) : '';
        const voice = fromSource || voiceOf(prevByName.get(norm(npc.name))?.personality);
        if (!voice) return npc;
        const personality = withVoiceSection(npc.personality ?? '', voice);
        if (personality === (npc.personality ?? '').trim()) return npc;
        restored.push(npc.name);
        return { ...npc, personality };
    });
    return { npcs: out, restored };
};
