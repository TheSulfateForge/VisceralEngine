// v1.66 — large seeds are extracted in batches, failures are reported, Expand merges in code.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WorldService, classifyExtractionError, type ExtractionReport } from '../services/worldService';
import {
    batchSections, BATCH_MAX_CHARS, duplicateHeaders, normalizeWorld, reconcileBatch, splitBatch, splitProse,
    splitSeed, nameKey, emptyWorld, type SeedSection,
} from '../utils/worldSeedChunks';
import type { ExistingWorld } from '../utils/worldSeedMerge';

// ---------------------------------------------------------------------------
// A stand-in model: reads the sections out of the prompt and copies them back.
// ---------------------------------------------------------------------------

const field = (body: string, label: string): string =>
    body.match(new RegExp(`^${label}:\\s*([\\s\\S]*?)(?=^[A-Z][A-Za-z ]*:|(?![\\s\\S]))`, 'm'))?.[1].trim() ?? '';

const promptText = (prompt: string): string =>
    prompt.match(/(?:WORLD DESCRIPTION|NEW TEXT):\n([\s\S]*?)\n\n(?:VERBATIM|EXISTING ENTRIES|ALSO ALREADY|WHAT TO RETURN|ALREADY EXTRACTED)/)?.[1] ?? '';

const copyModel = (prompt: string) => {
    const out: any = { locations: [], factions: [], lore: [], npcs: [], rules: [], tags: ['port', 'trade'] };
    for (const s of splitSeed(promptText(prompt))) {
        const body = s.text.replace(/^.*\n/, '');
        const description = field(body, 'Description');
        if (!s.labelled) out.lore.push({ keyword: s.text.slice(0, 20), content: s.text, category: 'general' });
        else if (s.kind === 'npc') out.npcs.push({ name: s.name, role: field(body, 'Role'), location: field(body, 'Location'), description, personality: field(body, 'Personality'), goals: [field(body, 'Goals')] });
        else if (s.kind === 'faction') out.factions.push({ name: s.name, description, territory: [field(body, 'Territory')], influence: 50, resources: [], dispositions: {}, keyMembers: [] });
        else if (s.kind === 'location') out.locations.push({ name: s.name, description, tags: [], connections: [] });
        else if (s.kind === 'rule') out.rules.push({ name: `Rule: ${s.name}`, description });
        else out.lore.push({ keyword: s.name, content: description, category: 'history' });
    }
    return out;
};

type Reply = { text: string; finish?: string };
const serviceWith = (handler: (prompt: string, call: number) => Reply | Promise<Reply>) => {
    const prompts: string[] = [];
    const client = {
        modelName: 'test-model',
        cleanJsonOutput: (t: string) => t.replace(/```(?:json)?/g, '').trim(),
        ai: {
            models: {
                generateContent: async (req: { contents: string }) => {
                    prompts.push(req.contents);
                    const { text, finish } = await handler(req.contents, prompts.length);
                    return { text, candidates: [{ finishReason: finish ?? 'STOP' }] };
                },
            },
        },
    };
    return { service: new WorldService(client as any), prompts };
};
const ok = (prompt: string): Reply => ({ text: JSON.stringify(copyModel(prompt)) });

const npc = (name: string, size = 60) =>
    `=== ${name} ===\nRole: Docker\nLocation: Quay\nDescription: ${name} works the quay. ${'Rope and tar. '.repeat(size / 14 | 0)}\nPersonality: Patient.\nGoals: Get paid.\n`;

const SEED = `======== WORLD ========

=== Saltmere ===
Description: A harbour world.

======== WORLD RULES ========

=== Rule: Tides ===
Category: Magical
Description: Tides must turn twice a day.

======== LORE ========

=== The Guild ===
Category: Institution
Description: The old guild history.

=== The Guild Charter ===
Category: History
Description: The charter itself.

======== LOCATIONS ========

=== Quay ===
Description: Stone quay.
Connections: Market (foot, 5 minutes)

======== FACTIONS ========

=== The Guild ===
Description: Runs the quay.
Territory: Quay

======== NPCS ========

${['Orla', 'Tamsin', 'Wick', 'Dunstan'].map(n => npc(n)).join('\n')}`;

beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const clean: ExtractionReport = { missing: [], warnings: [] };

describe('v1.66 splitting', () => {
    it('reads kinds from fields, "Rule:" headers and banners, and skips the banners themselves', () => {
        expect(splitSeed(SEED).map(s => `${s.kind}:${s.name}`)).toEqual([
            'lore:Saltmere', 'rule:Tides', 'lore:The Guild', 'lore:The Guild Charter',
            'location:Quay', 'faction:The Guild', 'npc:Orla', 'npc:Tamsin', 'npc:Wick', 'npc:Dunstan',
        ]);
    });

    it('handles Windows line endings', () => {
        expect(splitSeed(SEED.replace(/\n/g, '\r\n'))).toHaveLength(10);
    });

    it('keeps batches under the size limit and never cuts a section', () => {
        const names = Array.from({ length: 60 }, (_, i) => `Hand ${i}`);
        const sections = splitSeed(names.map(n => npc(n, 3000)).join('\n'));
        const batches = batchSections(sections);
        expect(batches.length).toBeGreaterThan(5);
        expect(batches.flat()).toEqual(sections);
        for (const b of batches) expect(b.reduce((n, s) => n + s.text.length, 0)).toBeLessThanOrEqual(BATCH_MAX_CHARS);
    });

    it('splits unlabelled prose without losing words', () => {
        const prose = Array.from({ length: 900 }, (_, i) => `Sentence number ${i} about the harbour.${i % 7 ? '' : '\n\n'}`).join(' ');
        const words = (s: string) => s.split(/\s+/).filter(Boolean);
        expect(words(splitProse(prose, 5000).join(' '))).toEqual(words(prose));
        const halves = splitBatch(splitSeed(prose).slice(0, 1));
        expect(halves).not.toBeNull();
    });

    it('reports a header used twice for the same kind, not across kinds', () => {
        expect(duplicateHeaders(splitSeed(SEED))).toEqual([]);
        expect(duplicateHeaders(splitSeed(npc('Orla') + '\n' + npc('Orla')))).toEqual(['Orla']);
    });
});

describe('v1.66 reconcileBatch', () => {
    const lore = (name: string): SeedSection => ({ name, kind: 'lore', labelled: true, text: name });
    const keys = (b: SeedSection[]) => new Set(b.map(s => nameKey(s.name)));

    it('is not fooled by a longer name that contains the missing one', () => {
        const batch = [lore('Guild'), lore('Guild Charter')];
        const reply = { ...emptyWorld(), lore: [{ keyword: 'Guild Charter', content: 'x', category: 'history' }] };
        expect(reconcileBatch(batch, reply, keys(batch)).missing.map(s => s.name)).toEqual(['Guild']);
    });

    it('counts an empty record as missing', () => {
        const batch = [lore('Tides')];
        const reply = { ...emptyWorld(), lore: [{ keyword: 'Tides', content: '', category: 'history' }] };
        expect(reconcileBatch(batch, reply, keys(batch)).missing).toHaveLength(1);
    });

    it('drops stubs for things that have their own section elsewhere, keeps split-off lore', () => {
        const batch = [lore('Tides')];
        const reply = normalizeWorld({
            lore: [{ keyword: 'Tides', content: 'a' }, { keyword: 'Spring Tide', content: 'b' }, { keyword: 'Quay', content: 'stub' }],
            npcs: [{ name: 'Orla', description: 'stub' }],
        });
        const { world } = reconcileBatch(batch, reply, new Set(['tides', 'quay', 'orla']));
        expect(world.lore.map(l => l.keyword)).toEqual(['Tides', 'Spring Tide']);
        expect(world.npcs).toEqual([]);
    });
});

describe('v1.66 decomposeWorld', () => {
    it('returns every section, with a clean report', async () => {
        const { service } = serviceWith(ok);
        const w = await service.decomposeWorld(SEED);
        expect(w.report).toEqual(clean);
        expect(w.npcs.map(n => n.name)).toEqual(['Orla', 'Tamsin', 'Wick', 'Dunstan']);
        expect(w.rules).toEqual([{ name: 'Tides', description: 'Tides must turn twice a day.' }]);
        expect(w.lore.map(l => l.keyword)).toEqual(['Saltmere', 'The Guild', 'The Guild Charter']);
        expect(w.factions[0].description).toBe('Runs the quay.');
        expect(w.tags).toEqual(['port', 'trade']);
    });

    it('a 280K-character seed succeeds under an output cap that breaks it whole', async () => {
        const names = Array.from({ length: 95 }, (_, i) => `Hand ${i}`);
        const big = names.map(n => npc(n, 2900)).join('\n');
        expect(big.length).toBeGreaterThan(270_000);
        const CAP = 65536 * 3.9; // characters per capped reply, measured from the failing run
        expect(JSON.stringify(copyModel(`WORLD DESCRIPTION:\n${big}\n\nVERBATIM`)).length).toBeGreaterThan(CAP);
        const progress: string[] = [];
        const { service } = serviceWith(p => {
            const text = ok(p).text;
            return text.length > CAP / 2 ? { text: text.slice(0, CAP / 2), finish: 'MAX_TOKENS' } : { text };
        });
        const w = await service.decomposeWorld(big, { onProgress: (d, t) => progress.push(`${d}/${t}`) });
        expect(w.report).toEqual(clean);
        expect(w.npcs.map(n => n.name)).toEqual(names);
        const total = batchSections(splitSeed(big)).length;
        expect(progress[0]).toBe(`0/${total}`);
        expect(progress[progress.length - 1]).toBe(`${total}/${total}`);
    });

    it('halves a batch that is cut off, even when the finish reason is missing', async () => {
        const { service, prompts } = serviceWith(p => {
            const n = splitSeed(promptText(p)).length;
            const text = ok(p).text;
            return n > 1 ? { text: text.slice(0, text.length / 2) } : { text };
        });
        const w = await service.decomposeWorld(SEED);
        expect(w.report).toEqual(clean);
        expect(w.npcs).toHaveLength(4);
        expect(prompts.length).toBeGreaterThan(10);
    });

    it('asks again for a skipped section', async () => {
        let skipped = false;
        const { service, prompts } = serviceWith(p => {
            const out = copyModel(p);
            if (!skipped && out.npcs.length > 1) { skipped = true; out.npcs = out.npcs.filter((n: any) => n.name !== 'Wick'); }
            return { text: JSON.stringify(out) };
        });
        const w = await service.decomposeWorld(SEED);
        expect(w.report).toEqual(clean);
        expect(w.npcs.map(n => n.name)).toContain('Wick');
        expect(splitSeed(promptText(prompts[prompts.length - 1])).map(s => s.name)).toEqual(['Wick']);
    });

    it('names what is still missing when the follow-up fails', async () => {
        const { service } = serviceWith(p => {
            const out = copyModel(p);
            out.npcs = out.npcs.filter((n: any) => n.name !== 'Wick');
            return { text: JSON.stringify(out) };
        });
        const w = await service.decomposeWorld(SEED);
        expect(w.npcs).toHaveLength(3);
        expect(w.report.missing).toEqual([{ name: 'Wick', kind: 'npc', reason: 'The model left it out twice.' }]);
    });

    it('keeps the good batches when one batch loses its connection', async () => {
        vi.useFakeTimers();
        const { service } = serviceWith(p => {
            if (promptText(p).includes('=== Orla ===')) throw new TypeError('Failed to fetch');
            return ok(p);
        });
        const run = service.decomposeWorld(SEED);
        await vi.runAllTimersAsync();
        const w = await run;
        expect(w.locations).toHaveLength(1);
        expect(w.report.missing.map(m => m.name)).toEqual(['Orla', 'Tamsin', 'Wick', 'Dunstan']);
        expect(w.report.missing[0].reason).toMatch(/Connection to the AI provider was lost/);
    });

    it('stops at once on a billing or key error and throws the real message', async () => {
        const { service, prompts } = serviceWith(() => {
            throw Object.assign(new Error('OpenRouter 402: Out of OpenRouter credits.'), { status: 402 });
        });
        await expect(service.decomposeWorld(SEED)).rejects.toThrow(/Out of OpenRouter credits/);
        expect(prompts.length).toBeLessThanOrEqual(3);
    });

    it('throws the cause when nothing at all came back', async () => {
        const { service } = serviceWith(() => ({ text: '', finish: 'SAFETY' }));
        await expect(service.decomposeWorld(SEED)).rejects.toThrow(/blocked this content/);
    });

    it('warns when the follow-up on unlabelled text fails', async () => {
        const prose = 'The harbour city trades in salt and rope. '.repeat(40);
        const { service } = serviceWith((p, call) => call === 1 ? ok(p) : { text: '', finish: 'MAX_TOKENS' });
        const w = await service.decomposeWorld(prose);
        expect(w.lore).toHaveLength(1);
        expect(w.report.warnings[0]).toMatch(/follow-up check failed/);
    });

    it('classifies errors', () => {
        expect(classifyExtractionError(Object.assign(new Error('x'), { status: 403 })).kind).toBe('fatal');
        expect(classifyExtractionError(Object.assign(new Error('x'), { status: 429 })).kind).toBe('transient');
    });
});

describe('v1.66 expandWorld', () => {
    const LONG = 'Orla has worked the quay for thirty years and knows every hull by its sound. She lost two fingers to a winch.';
    const existing = (): ExistingWorld => ({
        npcs: [
            { name: 'Orla', role: 'Docker', location: 'Quay', description: LONG, personality: 'Patient.', goals: ['Get paid.'], body: { height: '5\'6"' } as any },
            { name: 'Tamsin', role: 'Clerk', location: 'Market', description: 'Keeps the books.', personality: 'Exact.', goals: ['Retire.'] },
        ],
        factions: [], rules: [], tags: ['port'],
        locations: [{ name: 'Quay', description: 'Stone quay.', tags: [], connections: [{ to: 'Market', travelTimeMinutes: 5, mode: 'foot' }] }],
        lore: Array.from({ length: 300 }, (_, i) => ({ keyword: `Ledger ${i}`, content: 'Old accounts. '.repeat(70), category: 'history' })),
    });

    it('does not send or ask for the whole world, and keeps everything saved', async () => {
        const before = existing();
        const { service, prompts } = serviceWith(ok);
        const w = await service.expandWorld(before, npc('Wick'));
        expect(JSON.stringify(before).length).toBeGreaterThan(280_000);
        expect(Math.max(...prompts.map(p => p.length))).toBeLessThan(20_000);
        expect(w.lore).toEqual(before.lore);
        expect(w.npcs.map(n => n.name)).toEqual(['Orla', 'Tamsin', 'Wick']);
        expect(w.npcs[0]).toEqual(before.npcs[0]);
        expect(w.locations).toEqual(before.locations);
        expect(w.tags).toEqual(['port', 'trade']);
        expect(w.report).toEqual(clean);
    });

    it('sends the saved entry a note mentions and takes the updated version', async () => {
        const { service, prompts } = serviceWith(() => ({
            text: JSON.stringify({ npcs: [{ name: 'Orla', role: 'Foreman', location: 'Quay', description: `${LONG} She now runs the night shift.`, personality: 'Patient.', goals: ['Get paid.'] }] }),
        }));
        const w = await service.expandWorld(existing(), 'Orla was promoted to foreman and now runs the night shift.');
        expect(prompts[0]).toContain('thirty years');
        expect(prompts[0]).not.toContain('Keeps the books');
        expect(w.npcs[0].role).toBe('Foreman');
        expect(w.npcs[0].description).toMatch(/two fingers.*night shift/);
        expect(w.npcs[0].body).toEqual({ height: '5\'6"' });
    });

    it('never lets a clipped update replace the saved text', async () => {
        const { service } = serviceWith(() => ({
            text: JSON.stringify({ npcs: [{ name: 'Orla', role: '', location: '', description: 'Runs the night shift.', personality: '', goals: [] }] }),
        }));
        const w = await service.expandWorld(existing(), 'Orla now runs the night shift.');
        expect(w.npcs[0]).toMatchObject({ role: 'Docker', personality: 'Patient.', goals: ['Get paid.'] });
        expect(w.npcs[0].description).toBe(`${LONG}\nRuns the night shift.`);
        expect(w.report.warnings[0]).toMatch(/^Orla: the update came back much shorter/);
    });

    it('a complete rewritten section replaces the old one even when shorter', async () => {
        const { service } = serviceWith(ok);
        const w = await service.expandWorld(existing(), npc('Orla', 0));
        expect(w.npcs).toHaveLength(2);
        expect(w.npcs[0].description).toBe('Orla works the quay.');
        expect(w.report).toEqual(clean);
    });
});
