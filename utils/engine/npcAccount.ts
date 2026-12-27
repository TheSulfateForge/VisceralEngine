// ────────────────────────────────────────────────────────────────────────────
// v1.67: WHAT NPCs SAID AND DID.
//
// The 2026-12-27 Linden save: Sabine says the client asked for Linden "by
// name, yesterday", then that he never knew the name, then that he asked a
// season ago. Della's "twenty is your half" is never answered at all. The
// register (v1.59) records what an NPC LEARNED; nothing recorded what an NPC
// CLAIMED, so when the player quoted one back there was nothing to answer from
// and the model wrote a new explanation to fit the question.
//
// Each register now carries an `account`: the NPC's own factual claims and
// actions, close to verbatim, with the turn. A claim they take back stays on
// the list, marked withdrawn. The block below shows the relevant lines, from
// absent NPCs too, right before the player's action.
// ────────────────────────────────────────────────────────────────────────────

import type { KnownEntity, RegisterAccountEntry } from '../../types';
import { generateUUID } from '../../idUtils';
import { identifyingNames } from './npcMemory';

export const ACCOUNT_CAP = 80;
export const ACCOUNT_TURN_LIMIT = 8;
export const ACCOUNT_BLOCK_MAX_CHARS = 6000;
/** Newest lines of each in-scene NPC that are always shown. */
const RECENT_PER_NPC = 4;

const STOP = new Set(['the', 'and', 'that', 'with', 'from', 'this', 'have', 'has', 'had', 'was', 'were', 'his', 'her',
    'him', 'she', 'they', 'them', 'their', 'for', 'not', 'but', 'are', 'you', 'your', 'into', 'what', 'when', 'will',
    'would', 'about', 'after', 'before', 'then', 'than', 'been', 'also', 'just', 'said', 'told', 'says', 'who', 'how', 'did']);
const words = (s: string): string[] =>
    (s ?? '').toLowerCase().replace(/['’]s\b/g, '').replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
        .filter(w => w.length >= 3 && !STOP.has(w));

/**
 * The parts of a claim that change its meaning while its wording stays close:
 * numbers, times, negation. "Twenty is the going rate" and "Eight is the going
 * rate" share most of their words and are opposite claims.
 */
const HINGE_RE = /\b(?:\d[\d,.]*|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|hundred|thousand|half|all|every|yesterday|today|tonight|tomorrow|morning|afternoon|evening|night|week|month|season|year|before|after|never|no|not|none|nobody|nothing|only|always)\b|n['’]t\b/gi;
const hinges = (s: string): string =>
    [...new Set((s.match(HINGE_RE) ?? []).map(h => h.toLowerCase().replace(/^n['’]t$/, 'not')))].sort().join('|');

const overlap = (a: string, b: string): number => {
    const wa = new Set(words(a)), wb = new Set(words(b));
    if (wa.size === 0 || wb.size === 0) return a.trim().toLowerCase() === b.trim().toLowerCase() ? 1 : 0;
    let n = 0;
    for (const w of wa) if (wb.has(w)) n++;
    return n / Math.min(wa.size, wb.size);
};

/** A restatement of the same claim: close wording AND the same numbers, times and negations. */
export const sameClaim = (a: string, b: string): boolean => overlap(a, b) >= 0.7 && hinges(a) === hinges(b);

export interface AccountDiff {
    entries?: Array<{ kind: 'said' | 'did'; text: string; to?: string }>;
    withdrawn?: Array<{ id: string; now?: string }>;
}

export const applyAccountDiff = (
    account: RegisterAccountEntry[] | undefined,
    diff: AccountDiff,
    turn: number,
): { account: RegisterAccountEntry[]; changes: string[] } => {
    const out = (account ?? []).map(e => ({ ...e }));
    const changes: string[] = [];
    for (const w of diff.withdrawn ?? []) {
        const e = out.find(x => x.id === w.id);
        // What someone did cannot be taken back, only what they said.
        if (!e || e.kind !== 'said' || e.withdrawnTurn !== undefined || e.turn >= turn) continue;
        e.withdrawnTurn = turn;
        if (w.now) e.now = w.now;
        changes.push(`TOOK BACK t${e.turn} "${e.text.slice(0, 50)}"`);
    }
    for (const n of (diff.entries ?? []).slice(0, ACCOUNT_TURN_LIMIT)) {
        if (out.some(e => e.kind === n.kind && e.withdrawnTurn === undefined && sameClaim(e.text, n.text))) continue;
        out.push({ id: generateUUID(), kind: n.kind, text: n.text, ...(n.to ? { to: n.to } : {}), turn });
        changes.push(`${n.kind}: ${n.text.slice(0, 60)}`);
    }
    return { account: out.length > ACCOUNT_CAP ? out.slice(out.length - ACCOUNT_CAP) : out, changes };
};

// ── prompt block ────────────────────────────────────────────────────────────

const line = (e: RegisterAccountEntry): string => {
    const lead = `t${e.turn} ${e.kind === 'did' ? 'DID' : `SAID${e.to ? ` to ${e.to}` : ''}`}: ${e.text}`;
    return e.withdrawnTurn === undefined ? `- ${lead}`
        : `- ${lead} [TAKEN BACK t${e.withdrawnTurn}${e.now ? `; now says: ${e.now}` : ''}]`;
};

export const ACCOUNT_RULES = `These lines are fixed. They happened on the page and the player remembers them.
- An NPC remembers what they said and did, and answers from it. Repeating the same answer is correct.
- No NPC, narrator or document may change a line, or describe an event differently from how it is listed. An NPC also can't misreport what ANOTHER listed NPC said unless they mean to lie.
- If something is asked that no line, record or earlier message settles, a character who wouldn't know says so.
- Family ties, rank and job come from the NPC's record, never from the moment.`;

/**
 * Everything on record when it fits; otherwise the newest lines of each NPC in
 * the scene plus the lines that best match the player's words. NPCs who are
 * NOT in the scene are included on purpose: "Della told me…" has to be
 * answerable while Della is elsewhere.
 */
export const buildAccountBlock = (
    entities: KnownEntity[] | undefined,
    playerInput: string,
    maxChars: number = ACCOUNT_BLOCK_MAX_CHARS,
): { block: string; shown: number; total: number } => {
    const all = (entities ?? []).flatMap((npc, order) => {
        const account = npc.register?.account ?? [];
        const inScene = npc.status === 'present' || npc.status === 'nearby' || !npc.status;
        const named = identifyingNames(npc.name)
            .some(n => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(playerInput ?? ''));
        return account.map((entry, i) => ({
            npc, order, entry, i, inScene, named, recent: inScene && i >= account.length - RECENT_PER_NPC,
        }));
    });
    if (all.length === 0) return { block: '', shown: 0, total: 0 };

    const query = new Set(words(playerInput));
    // A word most lines share ("purse", in a scene about a purse) says little.
    const df = new Map<string, number>();
    for (const x of all) for (const w of new Set(words(x.entry.text))) df.set(w, (df.get(w) ?? 0) + 1);
    const score = (x: typeof all[number]): number => {
        let s = x.recent ? 3 : 0;
        if (x.named) s += 2;
        if (x.inScene) s += 0.5;
        for (const w of new Set(words(x.entry.text))) if (query.has(w)) s += Math.log(1 + all.length / (df.get(w) ?? 1));
        return s;
    };
    const ranked = all.map(x => ({ x, s: score(x) })).sort((a, b) => b.s - a.s || b.x.entry.turn - a.x.entry.turn);
    const chosen = new Set<typeof all[number]>();
    let size = 0;
    for (const { x } of ranked) {
        const cost = line(x.entry).length + 1;
        if (size + cost > maxChars) continue;
        chosen.add(x);
        size += cost;
    }
    const groups: string[] = [];
    for (const npc of new Set(all.filter(x => chosen.has(x)).sort((a, b) => a.order - b.order).map(x => x.npc))) {
        const mine = all.filter(x => x.npc === npc && chosen.has(x)).sort((a, b) => a.i - b.i);
        groups.push(`${npc.name}${mine[0].inScene ? '' : ' (not in the scene)'}:\n${mine.map(x => line(x.entry)).join('\n')}`);
    }
    return {
        block: `[ALREADY SAID AND DONE — ${chosen.size} of ${all.length} lines on record]\n${ACCOUNT_RULES}\n\n${groups.join('\n\n')}`,
        shown: chosen.size,
        total: all.length,
    };
};

// ── the player challenges a story ───────────────────────────────────────────

/**
 * The player is comparing what they were told, or accusing someone of lying.
 * Not the same event as correcting an NPC's reading of the player: that rule
 * says "the player is right, accept it", which on turns 18-21 of the Linden
 * save made every NPC confess and then invent a replacement story.
 */
const CHALLENGE_PATTERNS: RegExp[] = [
    /\byou(?:'re|’re|\s+are)\s+(?:still\s+|all\s+|both\s+)?(?:lying|a\s+liar|liars|making\s+(?:this|that|it)\s+up)\b/i,
    /\byou(?:\s+(?:all|both))?(?:'ve|’ve|\s+have)?\s+lied\b/i,
    /\b[Tt]hat(?:'s|’s|\s+is|\s+was)\s+(?:a\s+lie|bullshit|not\s+what\s+(?:you|he|she|they)\s+(?:said|told)|not\s+what\s+[A-Z]\w+\s+(?:said|told))\b/,
    /\bcontradict(?:s|ed|ing|ion|ions|ory)?\b/i,
    /\b(?:doesn['’]?t|does\s+not|don['’]?t|didn['’]?t)\s+(?:make\s+(?:any\s+)?sense|add\s+up|line\s+up|match)\b/i,
    /\bchang(?:e|es|ed|ing)\s+(?:your|the|his|her|their)\s+(?:story|version|account)\b/i,
    /\b(?:different|another|third|second)\s+(?:story|version)\b/i,
    /\b(?:earlier|before|first|originally|previously|a\s+moment\s+ago|just\s+now|this\s+morning|yesterday)[, ]+(?:\w+\s+){0,2}(?:you|he|she|they)\s+(?:just\s+)?(?:said|told|claimed|swore)\b/i,
    /\b(?:you|he|she|they)\s+(?:just\s+|also\s+|specifically\s+|originally\s+)?(?:said|told\s+me|claimed|swore)\b[^.!?\n]{0,160}(?:\bbut\s+now\b|\bnow\s+you\b|,\s*yet\b|\bwhich\s+is\s+it\b)/i,
    /\bnow\s+you(?:'re|’re|\s+are)\s+(?:telling|saying|claiming|admitting)\b/i,
    /\bwhich\s+(?:one\s+)?is\s+it\b/i,
];
/** "Della told me, '…'" — quoting a named third party back. */
const QUOTES_THIRD_PARTY_RE = /\b[A-Z][a-z]+\s+(?:just\s+|also\s+|specifically\s+)?(?:said|told\s+me|claimed)\b[^.!?\n]{0,20}["'“‘]/;

export const detectStoryChallenge = (playerInput: string | undefined | null): string[] => {
    const text = typeof playerInput === 'string' ? playerInput : '';
    const hits = CHALLENGE_PATTERNS.map(re => text.match(re)?.[0].trim()).filter((s): s is string => !!s);
    const quoted = text.match(QUOTES_THIRD_PARTY_RE)?.[0].trim();
    if (quoted) hits.push(quoted);
    return [...new Set(hits)].map(h => h.slice(0, 120));
};
