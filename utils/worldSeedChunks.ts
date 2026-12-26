// ============================================================================
// utils/worldSeedChunks.ts — v1.66: split a seed document into small batches
// ============================================================================
//
// The extractor copies the seed back word for word, so its reply is as long as
// what it was asked to read. A 280K-character seed sent whole needs more output
// than one reply may hold: the JSON is cut off mid-string and nothing is saved.
//
// So the document is split by CODE at its "=== Name ===" dividers (Format Spec
// R2) and extracted a few sections at a time. Because code also knows every
// section's name and kind, it can check each reply against what was sent:
// `reconcileBatch` returns exactly which sections did not come back.
// ============================================================================

import type {
    WorldSeedFaction, WorldSeedLocation, WorldSeedLore, WorldSeedNPC, WorldSeedRule,
} from '../types';

export type EntityKind = 'npc' | 'faction' | 'location' | 'rule' | 'lore';

export interface ExtractedWorld {
    locations: WorldSeedLocation[];
    factions: WorldSeedFaction[];
    lore: WorldSeedLore[];
    npcs: WorldSeedNPC[];
    rules: WorldSeedRule[];
    tags: string[];
}

export interface SeedSection {
    /** Header text without a leading "Rule:". Empty for unlabelled prose. */
    name: string;
    kind: EntityKind;
    /** False for prose that sits under no "=== Name ===" header. */
    labelled: boolean;
    /** The section exactly as written, header line included. */
    text: string;
}

/** Target size of one batch: about 6-7K tokens of source, 8K of JSON back. */
export const BATCH_MAX_CHARS = 25_000;
/** Long lists of tiny sections (locations) are where a model skips entries. */
export const BATCH_MAX_SECTIONS = 20;
/** Unlabelled text shorter than this beside labelled sections is a title line. */
const MIN_PROSE_WORDS = 30;

export const emptyWorld = (): ExtractedWorld => ({
    locations: [], factions: [], lore: [], npcs: [], rules: [], tags: [],
});

/** Comparison key: case, punctuation, a "Rule:" prefix and a leading "the" don't matter. */
export const nameKey = (s: string | undefined | null): string =>
    (s ?? '')
        .replace(/^\s*rule\s*:\s*/i, '')
        .toLowerCase()
        .replace(/['’]/g, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .replace(/^the /, '');

/** Whole-word containment, for titles ("Mayor Corrith Vael" vs "Corrith Vael"). */
const nameContains = (a: string, b: string): boolean => {
    const [long, short] = a.length >= b.length ? [a, b] : [b, a];
    return short.length >= 4 && ` ${long} `.includes(` ${short} `);
};

// ---------------------------------------------------------------------------
// Splitting
// ---------------------------------------------------------------------------

const HEADER_RE = /^[ \t]*(={3,})[ \t]*(.+?)[ \t]*(={3,})[ \t]*\r?$/gm;

/** "======== WORLD RULES ========" banners tell us what the sections below are. */
const bannerKind = (title: string): EntityKind | null => {
    const t = title.toLowerCase();
    if (/\brules?\b/.test(t)) return 'rule';
    if (/\blore\b/.test(t)) return 'lore';
    if (/\blocations?\b/.test(t)) return 'location';
    if (/\bfactions?\b/.test(t)) return 'faction';
    if (/\b(?:npcs?|characters)\b/.test(t)) return 'npc';
    return null;
};

/** Typed fields decide first; the banner only separates rules from lore. */
export const classifySection = (header: string, body: string, banner: EntityKind | null): EntityKind => {
    const has = (re: RegExp) => re.test(body);
    if (/^\s*rule\s*:/i.test(header)) return 'rule';
    if (has(/^\s*Role\s*:/im) && (has(/^\s*Personality\s*:/im) || has(/^\s*Goals?\s*:/im))) return 'npc';
    if (has(/^\s*Territory\s*:/im) || has(/^\s*Dispositions?\s*:/im) || has(/^\s*Influence\s*:/im) || has(/^\s*Key\s*Members?\s*:/im)) return 'faction';
    if (has(/^\s*Connections?\s*:/im) || has(/^\s*Controlling\s*Faction\s*:/im) || has(/^\s*Population\s*[:~]?\s*[\d,]/im)) return 'location';
    if (has(/^\s*Rule\s*:/im)) return 'rule';
    return banner ?? 'lore';
};

/** Cut prose into pieces of at most `max` characters, at paragraph, line or sentence ends. */
export const splitProse = (text: string, max: number): string[] => {
    const out: string[] = [];
    let rest = text.trim();
    while (rest.length > max) {
        const window = rest.slice(0, max);
        const floor = max / 2;
        let cut = window.lastIndexOf('\n\n');
        if (cut < floor) cut = window.lastIndexOf('\n');
        if (cut < floor) cut = window.lastIndexOf('. ') + 1;
        if (cut < floor) cut = window.lastIndexOf(' ');
        if (cut < floor) cut = max;
        out.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
    return out;
};

export const splitSeed = (source: string): SeedSection[] => {
    const hits = [...source.matchAll(HEADER_RE)];
    const sections: SeedSection[] = [];
    const prose = (text: string) => {
        for (const piece of splitProse(text, BATCH_MAX_CHARS)) {
            sections.push({ name: '', kind: 'lore', labelled: false, text: piece });
        }
    };
    if (hits.length === 0) {
        prose(source);
        return sections;
    }

    const intro = source.slice(0, hits[0].index);
    if (intro.trim().split(/\s+/).length >= MIN_PROSE_WORDS) prose(intro);

    let banner: EntityKind | null = null;
    hits.forEach((m, i) => {
        const start = m.index ?? 0;
        const end = i + 1 < hits.length ? hits[i + 1].index ?? source.length : source.length;
        const body = source.slice(start + m[0].length, end);
        const title = m[2].trim();
        const isBanner = m[1].length >= 6 && m[3].length >= 6;
        if (isBanner) {
            banner = bannerKind(title);
            // Text placed directly under a banner still belongs to the seed.
            if (body.trim().split(/\s+/).length >= MIN_PROSE_WORDS) prose(body);
            return;
        }
        if (!body.trim()) return; // a header with nothing under it
        sections.push({
            name: title.replace(/^\s*rule\s*:\s*/i, ''),
            kind: classifySection(title, body, banner),
            labelled: true,
            text: source.slice(start, end).trim(),
        });
    });
    return sections;
};

/** Lore and rules may share a batch; typed records and prose keep to themselves. */
const batchGroup = (s: SeedSection): string =>
    !s.labelled ? 'prose' : s.kind === 'rule' || s.kind === 'lore' ? 'text' : s.kind;

export const batchSections = (sections: SeedSection[]): SeedSection[][] => {
    const batches: SeedSection[][] = [];
    let current: SeedSection[] = [];
    let size = 0;
    for (const s of sections) {
        const full = size + s.text.length > BATCH_MAX_CHARS || current.length >= BATCH_MAX_SECTIONS;
        if (current.length > 0 && (full || batchGroup(s) !== batchGroup(current[0]))) {
            batches.push(current);
            current = [];
            size = 0;
        }
        current.push(s);
        size += s.text.length;
    }
    if (current.length > 0) batches.push(current);
    return batches;
};

/** Halve a batch the model could not finish. Null when it can't get smaller. */
export const splitBatch = (batch: SeedSection[]): [SeedSection[], SeedSection[]] | null => {
    if (batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        return [batch.slice(0, mid), batch.slice(mid)];
    }
    const only = batch[0];
    if (!only || only.labelled || only.text.length < 2000) return null;
    const [first, ...others] = splitProse(only.text, Math.ceil(only.text.length / 2) + 200);
    if (others.length === 0) return null;
    return [[{ ...only, text: first }], others.map(text => ({ ...only, text }))];
};

// ---------------------------------------------------------------------------
// Reading a reply
// ---------------------------------------------------------------------------

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const strs = (v: unknown): string[] =>
    Array.isArray(v) ? v.map(str).filter(Boolean) : str(v) ? [str(v)] : [];
const num = (v: unknown, fallback: number): number => {
    const n = typeof v === 'number' ? v : parseFloat(str(v));
    return Number.isFinite(n) ? n : fallback;
};
const records = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];

/** Make every field the type the engine expects; drop records with no name. */
export const normalizeWorld = (raw: unknown): ExtractedWorld => {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    return {
        locations: records(r.locations).map(l => ({
            name: str(l.name),
            description: str(l.description),
            tags: strs(l.tags),
            connections: records(l.connections)
                .filter(c => str(c.to))
                .map(c => ({
                    to: str(c.to),
                    travelTimeMinutes: num(c.travelTimeMinutes, 0),
                    ...(str(c.mode) ? { mode: str(c.mode) } : {}),
                })),
            ...(str(l.controllingFaction) ? { controllingFaction: str(l.controllingFaction) } : {}),
        })).filter(l => l.name),
        factions: records(r.factions).map(f => ({
            name: str(f.name),
            description: str(f.description),
            territory: strs(f.territory),
            influence: num(f.influence, 50),
            resources: strs(f.resources),
            dispositions: Object.fromEntries(
                Object.entries((f.dispositions && typeof f.dispositions === 'object' ? f.dispositions : {}) as Record<string, unknown>)
                    .map(([k, v]) => [k, str(v)] as const)
                    .filter(([, v]) => v),
            ),
            ...(str(f.leader) ? { leader: str(f.leader) } : {}),
            keyMembers: strs(f.keyMembers),
        })).filter(f => f.name),
        lore: records(r.lore)
            .map(l => ({ keyword: str(l.keyword), content: str(l.content), category: str(l.category) || 'general' }))
            .filter(l => l.keyword),
        npcs: records(r.npcs).map(n => ({
            name: str(n.name),
            role: str(n.role),
            location: str(n.location),
            ...(str(n.faction) ? { faction: str(n.faction) } : {}),
            description: str(n.description),
            personality: str(n.personality),
            goals: strs(n.goals),
        })).filter(n => n.name),
        rules: records(r.rules)
            .map(x => ({ name: str(x.name), description: str(x.description) }))
            .filter(x => x.name),
        tags: strs(r.tags),
    };
};

// ---------------------------------------------------------------------------
// Checking a reply against what was sent
// ---------------------------------------------------------------------------

interface Slot {
    kind: EntityKind;
    /** The name as the model wrote it. */
    name: string;
    key: string;
    hasContent: boolean;
    taken: boolean;
    put: (out: ExtractedWorld, name: string, as: EntityKind) => void;
}

const toSlots = (w: ExtractedWorld): Slot[] => [
    ...w.locations.map((l): Slot => ({
        kind: 'location', name: l.name, key: nameKey(l.name), hasContent: !!l.description, taken: false,
        put: (o, name) => o.locations.push({ ...l, name }),
    })),
    ...w.factions.map((f): Slot => ({
        kind: 'faction', name: f.name, key: nameKey(f.name), hasContent: !!f.description, taken: false,
        put: (o, name) => o.factions.push({ ...f, name }),
    })),
    ...w.npcs.map((n): Slot => ({
        kind: 'npc', name: n.name, key: nameKey(n.name), hasContent: !!(n.description || n.personality), taken: false,
        put: (o, name) => o.npcs.push({ ...n, name }),
    })),
    ...w.lore.map((l): Slot => ({
        kind: 'lore', name: l.keyword, key: nameKey(l.keyword), hasContent: !!l.content, taken: false,
        put: (o, name, as) => as === 'rule'
            ? o.rules.push({ name, description: l.content })
            : o.lore.push({ ...l, keyword: name }),
    })),
    ...w.rules.map((r): Slot => ({
        kind: 'rule', name: r.name, key: nameKey(r.name), hasContent: !!r.description, taken: false,
        put: (o, name, as) => as === 'lore'
            ? o.lore.push({ keyword: name, content: r.description, category: 'general' })
            : o.rules.push({ ...r, name }),
    })),
];

const isText = (k: EntityKind) => k === 'lore' || k === 'rule';

/**
 * Pair each labelled section with the record it produced, one to one.
 *
 * The old whole-seed check accepted any name that contained another, so a
 * missing "Hucow" was hidden by "Hucow Lactation and Milking". Here an exact
 * name wins, a looser match may only use a record nothing else claimed, and a
 * record that came back empty counts as missing.
 *
 * Records no section asked for are kept only from lore/rule batches (one entry
 * split into two). Elsewhere, and whenever the name has its own section
 * somewhere in the seed, they are stubs that would shadow the real entry.
 */
export const reconcileBatch = (
    batch: SeedSection[],
    reply: ExtractedWorld,
    allKeys: ReadonlySet<string>,
): { world: ExtractedWorld; missing: SeedSection[] } => {
    const slots = toSlots(reply).filter(s => s.hasContent);
    const matched = new Map<SeedSection, Slot>();
    const claim = (ok: (sec: SeedSection, key: string, slot: Slot) => boolean) => {
        for (const sec of batch) {
            if (matched.has(sec)) continue;
            const key = nameKey(sec.name);
            const slot = slots.find(s => !s.taken && ok(sec, key, s));
            if (slot) {
                slot.taken = true;
                matched.set(sec, slot);
            }
        }
    };
    claim((sec, key, s) => s.kind === sec.kind && s.key === key);
    claim((sec, key, s) => isText(s.kind) && isText(sec.kind) && s.key === key);
    claim((sec, key, s) => s.kind === sec.kind && !allKeys.has(s.key) && nameContains(s.key, key));

    const world = emptyWorld();
    world.tags = reply.tags;
    for (const sec of batch) matched.get(sec)?.put(world, sec.name, sec.kind);

    if (batch.every(s => isText(s.kind))) {
        for (const s of slots) {
            if (s.taken || !isText(s.kind) || allKeys.has(s.key)) continue;
            s.put(world, s.name, s.kind);
        }
    }
    return { world, missing: batch.filter(s => !matched.has(s)) };
};

/** Join results in order. The first record with a given name wins. */
export const mergeWorlds = (parts: ExtractedWorld[]): ExtractedWorld => {
    const dedupe = <T,>(items: T[], name: (t: T) => string): T[] => {
        const seen = new Set<string>();
        return items.filter(t => {
            const k = nameKey(name(t));
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
        });
    };
    return {
        locations: dedupe(parts.flatMap(p => p.locations), l => l.name),
        factions: dedupe(parts.flatMap(p => p.factions), f => f.name),
        lore: dedupe(parts.flatMap(p => p.lore), l => l.keyword),
        npcs: dedupe(parts.flatMap(p => p.npcs), n => n.name),
        rules: dedupe(parts.flatMap(p => p.rules), r => r.name),
        tags: [...new Set(parts.flatMap(p => p.tags))],
    };
};

/** Headers used twice for the same kind of entry: only the first can be kept. */
export const duplicateHeaders = (sections: SeedSection[]): string[] => {
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const s of sections) {
        if (!s.labelled) continue;
        const k = `${s.kind}:${nameKey(s.name)}`;
        if (seen.has(k)) dupes.add(s.name);
        seen.add(k);
    }
    return [...dupes];
};
