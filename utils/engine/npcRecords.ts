// ────────────────────────────────────────────────────────────────────────────
// v1.67: AN NPC WHO ACTS IN A SCENE HAS A RECORD.
//
// The prompt has always told the model to register new NPCs through
// known_entity_updates. In the 2026-12-27 Linden save it never did: Della,
// Marta, Betta and Fenn carried twenty-one turns and none of them existed to
// the engine, so nothing about them could be remembered. The model does name
// them every turn in world_tick.npc_actions, so the engine creates the record
// from that. The post-turn register pass fills in role, looks and manner.
// ────────────────────────────────────────────────────────────────────────────

import type { KnownEntity, NPCInteraction, WorldTickAction } from '../../types';

/** Marks a record the register pass still has to fill in. */
export const PENDING_ROLE = 'newly met; role not recorded yet';
export const isPendingRecord = (e: Pick<KnownEntity, 'role'>): boolean => e.role === PENDING_ROLE;

/** Words that describe a person or group without naming anyone. */
const GENERIC = new Set(('a an the unknown unnamed someone somebody anonymous mysterious hooded masked strange other another several some two three four five many '
    + 'old young elder tall short blind drunk drunken local nearby passing man woman boy girl child children people person figure stranger strangers crowd mob group party '
    + 'guard guards guardsman watch watchman watchmen soldier soldiers sentry sentries captain sergeant lieutenant commander officer officers '
    + 'innkeeper barkeep bartender barmaid tavernkeeper keeper owner merchant merchants vendor vendors trader shopkeeper clerk clerks scribe runner messenger courier driver porter porters '
    + 'cook baker smith blacksmith healer doctor physician nurse midwife priest priestess monk acolyte cleric mage wizard servant servants maid maids butler steward housekeeper madam '
    + 'slave slaves worker workers client clients patron patrons customer customers guest guests visitor visitors traveler travelers traveller farmer farmers fisherman sailor sailors pirate pirates '
    + 'bandit bandits thief thieves assassin hunter hunters adventurer adventurers noble nobles nobleman noblewoman patrician patricians lord lady king queen prince princess duke duchess baron baroness sir dame master mistress '
    + 'father mother brother sister son daughter husband wife uncle aunt cousin twin family human elf dwarf halfling gnome orc goblin goblins wolf wolves dog cat horse bird monster creature beast '
    + 'player narrator gm engine npc npcs world registrar guildmaster mayor magistrate inspector councillor councilor attendant attendants dockhand dockhands teamster beggar').split(' '));

/** The proper name inside a model-written actor label, or null when it names nobody. */
export const properNpcName = (raw: string | undefined): string | null => {
    const core = (raw ?? '').replace(/\([^)]*\)/g, ' ').split(/,|\/|;|\s(?:the|of|and|from|at|&)\s/i)[0].replace(/["“”]/g, '').trim();
    const parts = core.split(/\s+/).filter(Boolean);
    if (parts.length === 0 || parts.length > 4) return null;
    if (!parts.every(p => /^\p{Lu}[\p{L}'’.-]*$/u.test(p))) return null;
    const bare = (p: string) => p.toLowerCase().replace(/[.'’]/g, '');
    if (/^(?:the|a|an)$/i.test(parts[0])) return null;
    // "Silken Knot Guard" names a job; "Captain Varo" names a person.
    if (GENERIC.has(bare(parts[parts.length - 1]))) return null;
    if (!parts.some(p => bare(p).length >= 3 && !GENERIC.has(bare(p)))) return null;
    return core;
};

const key = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const nameParts = (s: string): string[] => key(s.replace(/\([^)]*\)/g, ' ')).split(' ').filter(p => p.length >= 3 && !GENERIC.has(p));

/** Whole-word name match in either direction: "Sabine" is Sabine Amberlin. */
const samePerson = (a: string, b: string): boolean => {
    const pa = nameParts(a), pb = nameParts(b);
    if (pa.length === 0 || pb.length === 0) return key(a) === key(b);
    if (pa.length === 1 || pb.length === 1) return pa.some(p => pb.includes(p));
    return pa[0] === pb[0] && pa.slice(1).some(p => pb.includes(p));
};

export const ensureNpcRecords = (input: {
    entities: KnownEntity[];
    npcActions: WorldTickAction[];
    npcInteraction?: NPCInteraction | null;
    narrative: string;
    /** Names that are not people: factions, locations. */
    notPeople: string[];
    playerName: string;
    playerLocation: string;
    turn: number;
}): { entities: KnownEntity[]; created: string[] } => {
    const { entities, narrative, playerName, turn } = input;
    const places = new Set(input.notPeople.map(key));
    const out = [...entities];
    const created: string[] = [];
    const consider = (raw: string | undefined, onScreen: boolean, location: string) => {
        const name = properNpcName(raw);
        if (!name || places.has(key(name)) || samePerson(name, playerName)) return;
        if (out.some(e => samePerson(e.name, name))) return;
        // Off-screen actors get a record once the story has shown or named them.
        const given = nameParts(name)[0];
        const inProse = !!given && new RegExp(`(?<![\\p{L}])${given}(?![\\p{L}])`, 'iu').test(narrative ?? '');
        if (!onScreen && !inProse) return;
        const base = `npc_${key(name).replace(/\s+/g, '_')}`;
        const id = out.some(e => e.id === base) ? `${base}_${turn}` : base;
        out.push({
            id, name, role: PENDING_ROLE, location, impression: '', relationship_level: 'NEUTRAL',
            leverage: '', ledger: [], firstSeenTurn: turn, lastSeenTurn: turn,
            status: onScreen ? 'present' : 'nearby',
        });
        created.push(name);
    };
    for (const a of input.npcActions) {
        const on = a.player_visible === true;
        // "Betta and Fenn" is two people.
        for (const raw of (a.npc_name ?? '').split(/\s+(?:and|&)\s+/)) consider(raw, on, on ? input.playerLocation : '');
    }
    consider(input.npcInteraction?.speaker, true, input.playerLocation);
    return { entities: out, created };
};
