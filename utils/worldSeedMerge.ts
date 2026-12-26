// ============================================================================
// utils/worldSeedMerge.ts — v1.66: merge an Expand reply into a saved seed
// ============================================================================
//
// Expand used to send the whole saved world and ask for the whole world back,
// so it hit the same output cap as a large decompose, and anything the model
// left out was gone. Now the model returns only the entries the new text adds
// or changes, and this file merges them. Nothing already saved is ever removed.
// ============================================================================

import type {
    WorldSeedFaction, WorldSeedLocation, WorldSeedLore, WorldSeedNPC, WorldSeedRule,
} from '../types';
import {
    nameKey, type EntityKind, type ExtractedWorld, type SeedSection,
} from './worldSeedChunks';

export interface ExistingWorld {
    locations: WorldSeedLocation[];
    factions: WorldSeedFaction[];
    lore: WorldSeedLore[];
    npcs: WorldSeedNPC[];
    rules: WorldSeedRule[];
    tags?: string[];
}

/** How much saved text one batch may carry along for updating. */
const CONTEXT_MAX_CHARS = 30_000;

export const entityId = (kind: EntityKind, name: string): string => `${kind}:${nameKey(name)}`;

interface ExistingEntry { kind: EntityKind; name: string; record: unknown }

const listEntries = (w: ExistingWorld): ExistingEntry[] => [
    ...w.npcs.map((n): ExistingEntry => {
        // Body and appearance are engine-side fields the extractor never returns.
        const { body: _body, appearance: _appearance, ...record } = n;
        return { kind: 'npc', name: n.name, record };
    }),
    ...w.factions.map((r): ExistingEntry => ({ kind: 'faction', name: r.name, record: r })),
    ...w.locations.map((r): ExistingEntry => ({ kind: 'location', name: r.name, record: r })),
    ...w.rules.map((r): ExistingEntry => ({ kind: 'rule', name: r.name, record: r })),
    ...w.lore.map((r): ExistingEntry => ({ kind: 'lore', name: r.keyword, record: r })),
];

/**
 * The saved entries this batch may be changing: those whose header it repeats,
 * or, for unlabelled notes, those it mentions by name.
 */
export const relevantExisting = (
    batch: SeedSection[],
    existing: ExistingWorld,
): { shown: Set<string>; json: string; namesOnly: string[] } => {
    const headers = new Set(batch.filter(s => s.labelled).map(s => entityId(s.kind, s.name)));
    const prose = ` ${nameKey(batch.filter(s => !s.labelled).map(s => s.text).join('\n'))} `;
    const shown = new Set<string>();
    const picked: Record<string, unknown[]> = {};
    const namesOnly: string[] = [];
    let size = 0;
    for (const e of listEntries(existing)) {
        const id = entityId(e.kind, e.name);
        const key = nameKey(e.name);
        if (!headers.has(id) && !(key.length >= 3 && prose.includes(` ${key} `))) continue;
        const length = JSON.stringify(e.record).length;
        if (size + length > CONTEXT_MAX_CHARS) {
            namesOnly.push(`${e.name} (${e.kind})`);
            continue;
        }
        size += length;
        shown.add(id);
        const bucket = e.kind === 'lore' ? 'lore' : `${e.kind}s`;
        (picked[bucket] ??= []).push(e.record);
    }
    return { shown, json: shown.size > 0 ? JSON.stringify(picked, null, 1) : '', namesOnly };
};

/** A header that restates the whole record replaces it, even if it is shorter. */
const isFullRewrite = (s: SeedSection): boolean => {
    if (!s.labelled || !/^\s*Description\s*:/im.test(s.text)) return false;
    if (s.kind === 'npc') return /^\s*Personality\s*:/im.test(s.text);
    if (s.kind === 'faction') return /^\s*Territory\s*:/im.test(s.text);
    if (s.kind === 'location') return /^\s*Connections?\s*:/im.test(s.text);
    return false;
};

const squash = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

const union = (a: string[], b: string[]): string[] => {
    const seen = new Set(a.map(squash));
    return [...a, ...b.filter(x => !seen.has(squash(x)))];
};

export const mergeExpansion = (
    existing: ExistingWorld,
    incoming: ExtractedWorld,
    sections: SeedSection[],
    shown: ReadonlySet<string>,
): { world: ExtractedWorld; warnings: string[] } => {
    const rewrites = new Set(sections.filter(isFullRewrite).map(s => entityId(s.kind, s.name)));
    const warnings: string[] = [];

    /** Field rules for one entry that exists on both sides. */
    const rules = (kind: EntityKind, name: string) => {
        const id = entityId(kind, name);
        const full = rewrites.has(id);
        const seen = shown.has(id);
        let kept = false;
        return {
            text: (old: string, next: string): string => {
                if (!next || squash(next) === squash(old)) return old;
                if (!old || full || squash(next).includes(squash(old))) return next;
                // The model saw the saved text and returned a comparable version.
                if (seen && next.length >= old.length * 0.7) return next;
                // Much shorter: treat it as an addition, never as a replacement.
                if (seen) kept = true;
                return squash(old).includes(squash(next)) ? old : `${old}\n${next}`;
            },
            value: <T,>(old: T, next: T | undefined): T =>
                (full || seen || !old) && next !== undefined && (next as unknown) !== '' ? next : old,
            list: (old: string[], next: string[]): string[] =>
                next.length === 0 ? old : full || (seen && next.length >= old.length) ? next : union(old, next),
            done: () => {
                if (kept) warnings.push(`${name}: the update came back much shorter than the saved entry, so the saved text was kept and the new text added. Check it in Edit Seed.`);
            },
        };
    };

    const join = <T,>(
        old: T[], next: T[], kind: EntityKind, nameOf: (t: T) => string,
        merge: (o: T, n: T, r: ReturnType<typeof rules>) => T,
    ): T[] => {
        const byKey = new Map(next.map(n => [nameKey(nameOf(n)), n]));
        const out = old.map(o => {
            const key = nameKey(nameOf(o));
            const n = byKey.get(key);
            if (!n) return o;
            byKey.delete(key);
            const r = rules(kind, nameOf(o));
            const merged = merge(o, n, r);
            r.done();
            return merged;
        });
        return [...out, ...byKey.values()];
    };

    return {
        world: {
            locations: join(existing.locations, incoming.locations, 'location', l => l.name, (o, n, r) => ({
                ...o,
                description: r.text(o.description, n.description),
                tags: r.list(o.tags, n.tags),
                connections: [
                    ...o.connections.filter(c => !n.connections.some(x => nameKey(x.to) === nameKey(c.to) && (x.mode ?? '') === (c.mode ?? ''))),
                    ...n.connections,
                ],
                controllingFaction: r.value(o.controllingFaction, n.controllingFaction),
            })),
            factions: join(existing.factions, incoming.factions, 'faction', f => f.name, (o, n, r) => ({
                ...o,
                description: r.text(o.description, n.description),
                territory: r.list(o.territory, n.territory),
                influence: r.value(o.influence, n.influence),
                resources: r.list(o.resources, n.resources),
                dispositions: { ...o.dispositions, ...n.dispositions },
                leader: r.value(o.leader, n.leader),
                keyMembers: r.list(o.keyMembers, n.keyMembers),
            })),
            lore: join(existing.lore, incoming.lore, 'lore', l => l.keyword, (o, n, r) => ({
                ...o,
                content: r.text(o.content, n.content),
            })),
            npcs: join(existing.npcs, incoming.npcs, 'npc', n => n.name, (o, n, r) => ({
                ...o,
                role: r.value(o.role, n.role),
                location: r.value(o.location, n.location),
                faction: r.value(o.faction, n.faction),
                description: r.text(o.description, n.description),
                personality: r.text(o.personality, n.personality),
                goals: r.list(o.goals, n.goals),
            })),
            rules: join(existing.rules, incoming.rules, 'rule', x => x.name, (o, n, r) => ({
                ...o,
                description: r.text(o.description, n.description),
            })),
            tags: [...new Set([...(existing.tags ?? []), ...incoming.tags])],
        },
        warnings,
    };
};
