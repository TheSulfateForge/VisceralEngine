// ============================================================================
// NPC_VOICE.TS — v1.63
//
// Three things that decide how an NPC SOUNDS, kept in one place.
//
// 1. The authored `Voice:` section. World-seed records carry a Voice line
//    (sentence length, vocabulary, tics, how they talk once the mask is off).
//    The parser already recognised the label, but nothing downstream did: in
//    the prompt it rode inside the personality blob, and for mentioned-only
//    NPCs the 460-char personality cap dropped it whole along with The Kinks.
//    `splitVoice` lifts it out so it renders as its OWN line with its OWN
//    budget, in every tier.
//
// 2. The stored `voice_sample`. Every sample is harvested from the model's own
//    dialogue. In the 2026-12-12 Soren save all six stored samples were the
//    same clipped, explanatory register ("That's the public record. There's
//    nothing else in it."), and each was re-injected every turn under "write
//    their dialogue in THIS register" — so the house voice fed itself. An NPC
//    whose author wrote a Voice section does not need a harvested sample, and
//    must not be overwritten by one: `voiceSampleForPrompt` suppresses it.
//
// 3. The model-written `impression`. Tova's read "Not softened, not grateful;
//    practical, and watching." — a description of MANNER, re-injected every
//    turn, which the model then wrote to. `stripDeliveryFromImpression` keeps
//    the situational content and removes manner/delivery description.
// ============================================================================

import { parseSheetSections, VOICE_SECTION_LABEL } from './sheetSections';
import { isFigurativeVoiceSample, voiceSampleRejection } from './npcRhetoric';

export const VOICE_LABEL = VOICE_SECTION_LABEL;

/**
 * Ceiling on the rendered Voice line. Seed Voice lines are authored at 300
 * chars or less; this only guards against a runaway record.
 */
export const VOICE_LINE_CAP = 600;

/** The record's Voice section body, or '' when it has none. */
export const getVoiceSection = (personality: string | undefined | null): string =>
    parseSheetSections(personality).sections.find(s => s.label === VOICE_LABEL)?.body ?? '';

/**
 * Split a personality record into its Voice section and everything else.
 *
 * When the record has no Voice section, `rest` is the record UNCHANGED — not
 * re-emitted — so records without one render byte-identically to before.
 */
export const splitVoice = (
    personality: string | undefined | null,
): { voice: string; rest: string } => {
    const text = (personality ?? '').trim();
    const parsed = parseSheetSections(text);
    const voiceSections = parsed.sections.filter(s => s.label === VOICE_LABEL);
    if (voiceSections.length === 0) return { voice: '', rest: text };

    const voice = voiceSections.map(s => s.body).join(' ');
    const rest = [
        parsed.preamble,
        ...parsed.sections
            .filter(s => s.label !== VOICE_LABEL)
            .map(s => `${s.rawLabel}: ${s.body}`),
    ].filter(Boolean).join('\n');
    return { voice, rest };
};

/** True when the author wrote how this character talks. */
export const hasAuthoredVoice = (e: { personality?: string | null }): boolean =>
    getVoiceSection(e.personality).length > 0;

const trimAtSentence = (text: string, cap: number): string => {
    if (text.length <= cap) return text;
    const window = text.slice(0, cap);
    const stop = Math.max(window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '));
    return (stop > cap * 0.5 ? window.slice(0, stop + 1) : window.slice(0, window.lastIndexOf(' '))).trim() + ' […]';
};

/**
 * The prompt line for an authored Voice section, or '' when there is none.
 * `indent` matches the surrounding block's field indent.
 */
export const renderVoiceLine = (voice: string, indent = ' '): string =>
    voice.trim()
        ? `${indent}How they talk (CANONICAL, written by the author — write this character's dialogue from this, ` +
          `not from how other characters in the scene talk): ${trimAtSentence(voice.trim(), VOICE_LINE_CAP)}\n`
        : '';

/**
 * The stored voice sample to show in the prompt, or '' when it should not be
 * shown. An authored Voice section outranks a harvested sample: the sample is
 * left in the save (not deleted) and simply not injected.
 */
export const voiceSampleForPrompt = (e: { personality?: string | null; voice_sample?: string | null }): string => {
    const sample = (e.voice_sample ?? '').trim();
    if (!sample) return '';
    if (hasAuthoredVoice(e)) return '';
    if (isFigurativeVoiceSample(sample)) return '';
    // A sample the pipeline would scrub is not shown in the meantime: the
    // retro-scrub runs after a turn, so a loaded save's first prompt would
    // otherwise still carry it.
    if (voiceSampleRejection(sample) !== null) return '';
    return sample;
};

// ---------------------------------------------------------------------------
// Impression hygiene
// ---------------------------------------------------------------------------

/**
 * Manner and delivery words. A clause made almost entirely of these describes
 * HOW a character comes across, which is the personality record's and the
 * Voice line's job — not a situational read. Mood words (angry, hurt, afraid,
 * delighted) are deliberately NOT here: mood is exactly what an impression is for.
 */
const DEMEANOR = new Set([
    'flat', 'flatly', 'clipped', 'curt', 'curtly', 'terse', 'tersely', 'measured',
    'composed', 'level', 'even', 'evenly', 'cool', 'coolly', 'cold', 'coldly',
    'guarded', 'wary', 'warily', 'watchful', 'watching', 'practical', 'businesslike',
    'brisk', 'briskly', 'controlled', 'contained', 'reserved', 'unsmiling',
    'softened', 'unsoftened', 'steady', 'impassive', 'dry', 'dryly', 'blunt',
    'bluntly', 'plain', 'plainly', 'matter-of-fact', 'unreadable', 'careful',
    'sober', 'stoic', 'deadpan', 'grateful', 'ungrateful', 'deferential',
    'unimpressed', 'unmoved', 'formal', 'polite', 'clinical', 'crisp',
]);

/** Words ignored when measuring a clause (negators, connectors, intensifiers). */
const FILLER = new Set([
    'not', 'and', 'but', 'yet', 'still', 'nor', 'or', 'only', 'all', 'very', 'quite',
    'more', 'less', 'now', 'just', 'also', 'too', 'a', 'an', 'the', 'so', 'is', 'she',
    'he', 'they', 'her', 'his', 'their', 'remains', 'stays', 'was', 'were', 'is',
]);

/** Speech verbs/nouns: one of these beside a DELIVERY adjective is a voice instruction. */
const SPEECH_RE = /\b(?:voice|tone|delivery|says?|said|speaks?|spoke|talks?|talked|answers?|answered|repl(?:y|ies|ied)|speech|register)\b/i;
const DELIVERY_RE = /\b(?:flat|flatly|clipped|curt|curtly|terse|tersely|measured|level|evenly|cold|coldly|dry|dryly|deadpan|monotone|uninflected|clinical|crisp)\b/i;

const contentWords = (clause: string): string[] =>
    clause.toLowerCase().match(/[a-z][a-z'-]*/g)?.filter(w => !FILLER.has(w)) ?? [];

const isMannerClause = (clause: string): boolean => {
    const words = contentWords(clause);
    if (words.length === 0) return false;
    if (SPEECH_RE.test(clause) && DELIVERY_RE.test(clause)) return true;
    if (words.length < 2) return false;
    const demeanor = words.filter(w => DEMEANOR.has(w)).length;
    return demeanor / words.length >= 0.75;
};

/**
 * Remove manner/delivery description from a model-written impression.
 *
 * Works clause by clause (split on sentence ends, semicolons and dashes) so a
 * mixed sentence keeps its situational half. Returns the cleaned text and the
 * removed clauses, for logging.
 */
export const stripDeliveryFromImpression = (
    impression: string | undefined | null,
): { text: string; removed: string[] } => {
    const original = String(impression ?? '');
    if (!original.trim()) return { text: original, removed: [] };

    const removed: string[] = [];
    // Keep delimiters so the surviving text reads as it was written.
    const pieces = original.split(/(\s*(?:[.!?]+(?=\s|$)|;|\s[—–-]\s)\s*)/);
    const out: string[] = [];
    for (let i = 0; i < pieces.length; i += 2) {
        const clause = pieces[i] ?? '';
        const delim = pieces[i + 1] ?? '';
        if (clause.trim() && isMannerClause(clause)) {
            removed.push(clause.trim());
            // A dropped clause takes its trailing delimiter with it, unless it
            // was a sentence end that the previous clause now needs.
            if (/[.!?]/.test(delim) && out.length > 0 && !/[.!?]\s*$/.test(out[out.length - 1])) {
                out[out.length - 1] = out[out.length - 1].replace(/\s*(?:;|[—–-])\s*$/, '') + '.';
                out.push(' ');
            }
            continue;
        }
        out.push(clause, delim);
    }
    if (removed.length === 0) return { text: original, removed };

    let text = out.join('')
        .replace(/\s*(?:;|[—–-])\s*$/, '')
        .replace(/\s{2,}/g, ' ')
        .replace(/\s+([.!?])/g, '$1')
        .trim();
    // The leading clause went: the survivor now opens the impression.
    if (/^[A-Z[]/.test(original.trim()) && /^[a-z]/.test(text)) {
        text = text.charAt(0).toUpperCase() + text.slice(1);
    }
    return { text, removed };
};
