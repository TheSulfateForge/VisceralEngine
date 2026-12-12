import { describe, it, expect } from 'vitest';
import type { KnownEntity, WorldSeedNPC } from '../types';
import { parseSheetSections, capSheetBySections } from '../utils/engine/sheetSections';
import {
    splitVoice, renderVoiceLine, voiceSampleForPrompt, hasAuthoredVoice,
    stripDeliveryFromImpression, VOICE_LINE_CAP,
} from '../utils/engine/npcVoice';
import { voiceSampleRejection } from '../utils/engine/npcRhetoric';
import { attachNpcVoices, withVoiceSection, splitSeedSections, personalityFieldFromSection } from '../utils/worldSeedBodies';
import { buildEntityContext, buildOocEntityRecordsDetailed } from '../utils/promptUtils';

// ============================================================================
// v1.63 — Voice sections, harvested samples, impressions, OOC record budget.
//
// From the 2026-12-12 Soren Winterborne save. Tova's dialogue, and everyone
// else's, converged on one clipped register:
//   - every stored voice_sample was the model's own dialogue, re-injected as
//     "write their dialogue in THIS register";
//   - Tova's sample was an aphorism the maxim detector missed;
//   - her model-written impression described her MANNER ("Not softened, not
//     grateful; practical, and watching.");
//   - OOC lookups silently dropped her record (12,350-char register, listed
//     last) while logging it as attached.
// The Ossara seed now carries a Voice line for all 72 NPCs, after Actual Core
// and before The Kinks. Hesper's is used verbatim below.
// ============================================================================

const entity = (e: Partial<KnownEntity>): KnownEntity => ({
    id: 'x', name: '', role: '', location: 'Here', impression: '',
    relationship_level: 'NEUTRAL', leverage: '', ledger: [],
    ...e,
} as KnownEntity);

const HESPER_VOICE =
    'Quick, chattering runs of short sentences that pile up like coins. Homely words, pet names, and numbers dropped in casually. ' +
    'Clicks her abacus beads mid-sentence and rounds every figure aloud. Mask off, the chatter stops dead; she speaks in flat, exact sums and terms, one short sentence at a time.';

/** Shaped like every Ossara record: Surface > Bleed-through > Core > Voice > Kinks. */
const LAYERED = [
    'Performed Surface: A warm, gossiping moneylender who calls everyone dear and never seems to be keeping count.',
    'Subtext Bleed-through: Her smile stays exactly the same while she recalculates a debt; she repeats the figure under her breath.',
    'Actual Core: She has never forgiven a debt and never will. Every kindness is interest paid in advance, and she keeps a private ledger of who owes her favours, which she reads at night the way other people pray.',
    `Voice: ${HESPER_VOICE}`,
    'The Kinks: Dominant, moderate. Being paid in kind, keeping a partner in her debt. Extreme: collecting a debt in public.',
].join('\n');

describe('Voice section — parse and split', () => {
    it('parses Voice as its own known section, after Actual Core and before The Kinks', () => {
        const p = parseSheetSections(LAYERED);
        expect(p.labels).toEqual(['Performed Surface', 'Subtext Bleed-through', 'Actual Core', 'Voice', 'The Kinks']);
        expect(p.sections.find(s => s.label === 'Voice')?.known).toBe(true);
    });

    it('accepts the other spellings an author may use', () => {
        for (const label of ['Speech', 'Speaks', 'How She Talks']) {
            expect(parseSheetSections(`Actual Core: Afraid.\n${label}: Short and dry.`).labels).toContain('Voice');
        }
    });

    it('splits Voice out and leaves the rest of the record intact', () => {
        const { voice, rest } = splitVoice(LAYERED);
        expect(voice).toBe(HESPER_VOICE);
        expect(rest).not.toContain('Voice:');
        expect(rest).toContain('Actual Core: She has never forgiven a debt');
        expect(rest).toContain('Extreme: collecting a debt in public.');
    });

    it('leaves a record without Voice byte-identical', () => {
        const plain = 'Shrewd and affable in the same breath. Collects old maps.';
        expect(splitVoice(plain)).toEqual({ voice: '', rest: plain });
    });

    it('ranks Voice with the core when a whole record is capped', () => {
        const capped = capSheetBySections(LAYERED, 700);
        expect(capped).toContain('Voice:');
        expect(capped).toContain('NOT SHOWN THIS TURN');
        expect(capped).not.toContain('Performed Surface:');
    });

    it('caps a runaway Voice line', () => {
        const line = renderVoiceLine('Short. '.repeat(200));
        expect(line.length).toBeLessThan(VOICE_LINE_CAP + 250);
    });
});

describe('Voice in the prompt tiers', () => {
    const hesper = entity({
        id: 'npc_hesper', name: 'Hesper Ondrell', role: 'Moneylender', status: 'present',
        personality: LAYERED, canonical: true,
        voice_sample: "That's the public record. There's nothing else in it.",
        impression: 'Counting what he owes. Not softened, not grateful; practical, and watching.',
    });

    it('active tier: Voice gets its own line and the harvested sample is not shown', () => {
        const ctx = buildEntityContext([hesper]);
        expect(ctx).toContain(`How they talk (CANONICAL`);
        expect(ctx).toContain(HESPER_VOICE);
        expect(ctx).not.toContain("There's nothing else in it");
        // Voice appears once — on its own line, not again inside Personality.
        expect(ctx.split('Quick, chattering runs').length - 1).toBe(1);
    });

    it('active tier: manner description is stripped from the situational read', () => {
        const ctx = buildEntityContext([hesper]);
        expect(ctx).toContain('Counting what he owes.');
        expect(ctx).not.toContain('practical, and watching');
    });

    it('mentioned tier: the 460-char personality cap can no longer squeeze Voice out', () => {
        const mentioned = { ...hesper, status: 'distant' as const };
        const ctx = buildEntityContext([mentioned], new Set([mentioned.id]), new Set([mentioned.id]));
        expect(ctx).toContain('[MENTIONED');
        expect(ctx).toContain(HESPER_VOICE);
    });

    it('an NPC without a Voice section still gets its sample', () => {
        const pell = entity({
            id: 'npc_pell', name: 'Pell', role: 'Runner', status: 'present',
            voice_sample: "Left at the fish cart. Don't stop at the bathhouse.",
        });
        expect(hasAuthoredVoice(pell)).toBe(false);
        expect(voiceSampleForPrompt(pell)).toContain('fish cart');
        expect(buildEntityContext([pell])).toContain('Voice sample (write their dialogue in THIS register)');
    });
});

describe('Voice from the seed source — not trusted to the extractor', () => {
    const SOURCE = `=== Hesper Ondrell ===
Role: Moneylender
Location: Coin Street
Faction: None
Description: A round woman with an abacus.
Personality:
${LAYERED}
Goals: Collect.

=== Pell ===
Role: Runner
Personality: Quick and cheerful.
Goals: Eat.
`;
    const extracted = (personality: string): WorldSeedNPC => ({
        name: 'Hesper Ondrell', role: 'Moneylender', location: 'Coin Street',
        description: 'A round woman.', personality, goals: ['Collect.'],
    });

    it('reads the Personality field of a seed section', () => {
        const section = splitSeedSections(SOURCE).get('hesper ondrell')!;
        expect(personalityFieldFromSection(section)).toContain('Voice: Quick, chattering');
        expect(personalityFieldFromSection(section)).not.toContain('Goals');
    });

    it('inserts a dropped Voice after Actual Core', () => {
        const dropped = LAYERED.replace(`Voice: ${HESPER_VOICE}\n`, '');
        const { npcs, restored } = attachNpcVoices([extracted(dropped)], SOURCE);
        expect(restored).toEqual(['Hesper Ondrell']);
        expect(parseSheetSections(npcs[0].personality).labels)
            .toEqual(['Performed Surface', 'Subtext Bleed-through', 'Actual Core', 'Voice', 'The Kinks']);
        expect(splitVoice(npcs[0].personality).voice).toBe(HESPER_VOICE);
    });

    it('replaces a paraphrased Voice with the source text', () => {
        const reworded = LAYERED.replace(HESPER_VOICE, 'Talks fast and likes numbers.');
        const { npcs } = attachNpcVoices([extracted(reworded)], SOURCE);
        expect(splitVoice(npcs[0].personality).voice).toBe(HESPER_VOICE);
    });

    it('leaves a verbatim extraction untouched', () => {
        const { npcs, restored } = attachNpcVoices([extracted(LAYERED)], SOURCE);
        expect(restored).toEqual([]);
        expect(npcs[0].personality).toBe(LAYERED);
    });

    it('expand pass: an existing NPC keeps the Voice it already had', () => {
        const prev = extracted(LAYERED);
        const fresh = extracted(LAYERED.replace(`Voice: ${HESPER_VOICE}\n`, ''));
        const { npcs } = attachNpcVoices([fresh], '=== Someone Else ===\nRole: x\nPersonality: y\n', [prev]);
        expect(splitVoice(npcs[0].personality).voice).toBe(HESPER_VOICE);
    });

    it('an unsectioned record gets Voice appended', () => {
        expect(withVoiceSection('Quick and cheerful.', 'Fast, bright.')).toBe('Quick and cheerful.\nVoice: Fast, bright.');
    });
});

describe('Impression hygiene', () => {
    it("strips Tova's manner fragment and keeps the situation (verbatim from the save)", () => {
        const tova = '[WARM] — Heard the terms she asked for and answered them in her own words; she has decided to trust him and is now moving to work — paper and ink for the letter, then the kitchen. Not softened, not grateful; practical, and watching.';
        const { text, removed } = stripDeliveryFromImpression(tova);
        expect(removed.length).toBeGreaterThan(0);
        expect(text).toContain('paper and ink for the letter, then the kitchen.');
        expect(text).not.toMatch(/practical|watching|softened/);
    });

    it('strips a delivery instruction and keeps mood', () => {
        expect(stripDeliveryFromImpression('Answers in a flat voice now; still owes him the debt.').text)
            .toBe('Still owes him the debt.');
        expect(stripDeliveryFromImpression('Angry, hurt. Wants him gone before the bell.').removed).toEqual([]);
        expect(stripDeliveryFromImpression('Cold and furious about the sale.').removed).toEqual([]);
    });
});

describe('Maxim detector — the gap that let Tova\'s sample through', () => {
    it('rejects her stored sample', () => {
        expect(voiceSampleRejection(
            "A house that keeps itself still wants a hand in it. There's a difference between swept and lived in.",
        )).toBe('maxim');
    });

    it('does not reject ordinary lines', () => {
        expect(voiceSampleRejection('A man who came by this morning left a parcel at the gate for you.')).toBeNull();
        expect(voiceSampleRejection("Left at the fish cart. Don't stop at the bathhouse, they'll talk you into a soak.")).toBeNull();
    });
});

describe('OOC records — named first, never silently dropped', () => {
    const bigLedger = Array.from({ length: 140 }, (_, i) => `Beat ${i}: she walked the tower and counted the rooms again.`);
    const clerk = (n: number) => entity({
        id: `clerk${n}`, name: `Door clerk ${n} (Clerk at the holding house)`, role: 'Clerk',
        ledger: Array.from({ length: 60 }, (_, i) => `Clerk beat ${i} — stamped a paper and filed it.`),
    });
    const tova = entity({
        id: 'npc_tova', name: 'Tova', role: 'Companion',
        personality: 'Performed Surface: Cheerful, eager, and well trained.\nActual Core: Has never been free.',
        ledger: bigLedger,
    });

    it('puts the named NPC first and always shows her personality', () => {
        const r = buildOocEntityRecordsDetailed([clerk(1), clerk(2), clerk(3), tova],
            'Follow the profile of Tova you are playing her in a very flat and commanding tone');
        expect(r.block.indexOf('--- Tova')).toBeGreaterThan(-1);
        expect(r.block.indexOf('--- Tova')).toBeLessThan(r.block.indexOf('--- Door clerk'));
        expect(r.block).toContain('Performed Surface: Cheerful, eager');
        expect([...r.full, ...r.shortened]).toContain('Tova');
    });

    it('names anything it could not fit instead of dropping it silently', () => {
        const r = buildOocEntityRecordsDetailed([tova, clerk(1), clerk(2), clerk(3), clerk(4), clerk(5), clerk(6), clerk(7)], 'Tova');
        expect(r.omitted.length).toBeGreaterThan(0);
        expect(r.block).toContain('NOT INCLUDED FOR SPACE');
        for (const name of r.omitted) expect(r.block).toContain(name);
        expect(r.block.length).toBeLessThan(14000);
    });

    it('does not treat role words as the NPC being named', () => {
        const r = buildOocEntityRecordsDetailed([clerk(1), tova], 'what does the clerk at the holding house think of Tova');
        expect(r.block.indexOf('--- Tova')).toBeLessThan(r.block.indexOf('--- Door clerk'));
    });
});
