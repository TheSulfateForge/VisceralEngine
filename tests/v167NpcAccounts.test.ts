// v1.67 — NPCs are held to what they said and did; anyone who acts gets a record.
import { describe, it, expect, vi } from 'vitest';
import {
    applyAccountDiff, buildAccountBlock, detectStoryChallenge, sameClaim, ACCOUNT_CAP,
} from '../utils/engine/npcAccount';
import { ensureNpcRecords, properNpcName, PENDING_ROLE } from '../utils/engine/npcRecords';
import { applyProfile, applyRegisterDiff, createRegister, openRegisters, parseRegisterDiffs } from '../utils/engine/npcRegister';
import { RegisterService, _buildRegisterPrompt } from '../services/registerService';
import { selectSectionReminders, makeReminderContext } from '../sectionReminders';
import type { KnownEntity, RegisterAccountEntry } from '../types';

const npc = (name: string, over: Partial<KnownEntity> = {}): KnownEntity => ({
    id: `npc_${name.toLowerCase()}`, name, role: 'runner', location: 'Kitchen', impression: '',
    relationship_level: 'NEUTRAL', leverage: '', ledger: [], status: 'present', ...over,
});
const said = (id: string, text: string, turn: number, over: Partial<RegisterAccountEntry> = {}): RegisterAccountEntry =>
    ({ id, kind: 'said', text, turn, ...over });
const withAccount = (name: string, account: RegisterAccountEntry[], over: Partial<KnownEntity> = {}) =>
    npc(name, { register: { ...createRegister(1), account }, ...over });

describe('v1.67 account entries', () => {
    it('close wording with a different number, day or negation is a different claim', () => {
        expect(sameClaim('Twenty solari is the going rate for a first night', 'Eight solari is the going rate for a first night')).toBe(false);
        expect(sameClaim('He asked for you by name yesterday', 'He asked for you by name last season')).toBe(false);
        expect(sameClaim('Marta knows the client name', "Marta doesn't know the client name")).toBe(false);
        expect(sameClaim('Twenty solari is your half up front', 'Your half up front is twenty solari')).toBe(true);
    });

    it('does not store a repeat, keeps a changed story beside the old one', () => {
        let a = applyAccountDiff([], { entries: [{ kind: 'said', text: 'He asked for you by name yesterday' }] }, 17).account;
        a = applyAccountDiff(a, { entries: [{ kind: 'said', text: 'He asked for you by name yesterday' }] }, 18).account;
        a = applyAccountDiff(a, { entries: [{ kind: 'said', text: 'He asked for you by name last season' }] }, 19).account;
        expect(a.map(e => e.turn)).toEqual([17, 19]);
    });

    it('a withdrawn claim stays on record; an action cannot be withdrawn', () => {
        const start = [said('a', 'The rate is twenty', 11), { ...said('b', 'Took the purse', 12), kind: 'did' as const }];
        const { account } = applyAccountDiff(start, { withdrawn: [{ id: 'a', now: 'She guessed.' }, { id: 'b' }] }, 18);
        expect(account[0]).toMatchObject({ text: 'The rate is twenty', withdrawnTurn: 18, now: 'She guessed.' });
        expect(account[1].withdrawnTurn).toBeUndefined();
        expect(start[0].withdrawnTurn).toBeUndefined();
    });

    it('is capped', () => {
        let a: RegisterAccountEntry[] = [];
        for (let t = 0; t < ACCOUNT_CAP + 20; t++) a = applyAccountDiff(a, { entries: [{ kind: 'said', text: `claim about item${t} place${t}` }] }, t).account;
        expect(a).toHaveLength(ACCOUNT_CAP);
        expect(a[a.length - 1].turn).toBe(ACCOUNT_CAP + 19);
    });
});

describe('v1.67 prompt block', () => {
    it('is empty with nothing on record', () => {
        expect(buildAccountBlock([npc('Della')], 'hello').block).toBe('');
        expect(buildAccountBlock(undefined, '').block).toBe('');
    });

    it('shows an absent NPC the player quotes, and marks what was taken back', () => {
        const { block } = buildAccountBlock([
            withAccount('Sabine', [said('1', 'He asked by name yesterday', 17, { withdrawnTurn: 19, now: 'He never had the name.' })]),
            withAccount('Della', [said('2', 'Twenty solari is your half up front', 2, { to: 'Linden' })], { status: 'distant' }),
        ], 'Della told me twenty was half');
        expect(block).toContain('Della (not in the scene):\n- t2 SAID to Linden: Twenty solari is your half up front');
        expect(block).toContain('[TAKEN BACK t19; now says: He never had the name.]');
    });

    it('under a tight budget keeps the line the player is asking about', () => {
        const filler = Array.from({ length: 60 }, (_, i) => said(`f${i}`, `The laundry cart number${i} came by the yard with linen`, i));
        const { block, shown, total } = buildAccountBlock([
            withAccount('Marta', [said('key', 'The client asked for the gallery room', 0), ...filler]),
        ], 'Why did he want the gallery?', 900);
        expect(total).toBe(61);
        expect(shown).toBeLessThan(20);
        expect(block).toContain('gallery room');
        expect(block).toContain('number59');
    });
});

describe('v1.67 story challenge', () => {
    it.each([
        "You're still lying.",
        "That's not what you said this morning.",
        "That doesn't make sense.",
        'Now you\'re telling me it was last season.',
        'Which is it?',
        'Della told me, "You see him when you see him."',
        'You said it was twenty, but now it is eight.',
        'Stop changing your story.',
    ])('detects: %s', t => expect(detectStoryChallenge(t).length).toBeGreaterThan(0));

    it.each([
        'I sit and eat.',
        '"What did he say to you?"',
        'She told me you like wine, so how about a bottle?',
        '"I need to open another account at the bank."',
        'I tell Marta what happened this morning.',
        '"You said I could sleep here?" I ask.',
        '"That\'s not what I meant."',
    ])('ignores: %s', t => expect(detectStoryChallenge(t)).toEqual([]));

    it('replaces the "player is right, accept it" rule', () => {
        const both = selectSectionReminders(makeReminderContext({ playerCorrected: true, correctionMarkers: ["doesn't mean I'm"], storyChallengeMarkers: ['Which is it'] }));
        expect(both.shown).toEqual(['STORY_CHALLENGED']);
        expect(both.reminders[0]).toContain('Which is it');
        expect(selectSectionReminders(makeReminderContext({ playerCorrected: true, correctionMarkers: ['x'] })).shown[0]).toBe('PLAYER_CORRECTION_PROTOCOL');
    });
});

describe('v1.67 automatic records', () => {
    it.each([['Della', 'Della'], ['Marta (housekeeper)', 'Marta'], ['Captain Varo', 'Captain Varo'], ['Hettie Barrow', 'Hettie Barrow'], ['Marta the Housekeeper', 'Marta']])
    ('names a person: %s', (raw, out) => expect(properNpcName(raw)).toBe(out));
    it.each(['The Innkeeper', 'Guard', 'Two Watchmen', 'Silken Knot Guard', 'Unknown Figure', 'dwarf in the blue coat', '', 'Crowd'])
    ('does not: %s', raw => expect(properNpcName(raw)).toBeNull());

    const base = { npcInteraction: undefined, notPeople: ['House Vescari', 'Lantern Row'], playerName: 'Linden Haybrook', playerLocation: 'Kitchen', turn: 7 };
    const act = (npc_name: string, player_visible = true) => ({ npc_name, action: 'x', player_visible });

    it('creates people, not places, the player, or someone already known by first name', () => {
        const { entities, created } = ensureNpcRecords({
            ...base, entities: [npc('Sabine Amberlin')], narrative: 'Betta laughs.',
            npcActions: ['Betta and Fenn', 'Sabine', 'Linden', 'Lantern Row', 'House Vescari', 'Betta'].map(n => act(n)),
        });
        expect(created).toEqual(['Betta', 'Fenn']);
        expect(entities[1]).toMatchObject({ id: 'npc_betta', role: PENDING_ROLE, status: 'present', location: 'Kitchen', firstSeenTurn: 7 });
    });

    it('an off-screen stranger waits until the story names them', () => {
        const run = (narrative: string) => ensureNpcRecords({ ...base, entities: [], narrative, npcActions: [act('Corvin', false)] }).created;
        expect(run('The kitchen is quiet.')).toEqual([]);
        expect(run('"His name is Corvin."')).toEqual(['Corvin']);
    });

    it('opens a register for someone who acts and leaves in the same turn', () => {
        const { opened } = openRegisters([npc('Della', { status: 'nearby' })], '', '"Go on," Della says, and she is gone.', 5, false);
        expect(opened).toEqual(['Della']);
    });

    it('the profile fills only a pending record', () => {
        const d = { npc: 'Betta', profile: { role: 'cook', looks: 'round', manner: 'Teases her son.' } };
        expect(applyProfile(npc('Betta', { role: PENDING_ROLE }), d)).toMatchObject({ role: 'cook', appearance: 'round', personality: 'Teases her son.' });
        const authored = npc('Betta', { personality: 'Authored.' });
        expect(applyProfile(authored, d)).toBe(authored);
    });
});

describe('v1.67 register pass', () => {
    const betta = withAccount('Betta', [said('id-1', 'The purse holds twenty', 10), said('id-2', 'Marta runs a strongbox', 10)]);

    it('numbers earlier claims for the model and resolves its answer back to them', async () => {
        const prompt = _buildRegisterPrompt({ pcName: 'Linden', turn: 18, playerInput: '', narrative: '', npcs: [betta, npc('Fenn', { role: PENDING_ROLE, witnessed: ['Fenn is fourteen.'] })] });
        expect(prompt).toContain('A1 (t10, said) The purse holds twenty');
        expect(prompt).toContain('### Fenn — NEW, needs a profile\nALREADY KNOWN ABOUT THEM: Fenn is fourteen.');
        const ai = { models: { generateContent: vi.fn(async () => ({ text: JSON.stringify({ updates: [{ npc: 'Betta', account: [{ kind: 'said', text: 'She guessed the figure.', to: 'Linden' }], withdrawn: [{ ref: 'A1', now: 'She guessed.' }, { ref: 'A99' }] }] }) })) } };
        const diffs = await new RegisterService(ai as any, 'm').extract({ pcName: 'Linden', turn: 18, playerInput: '', narrative: '', npcs: [betta] });
        const { register, changes } = applyRegisterDiff(betta.register!, diffs![0], 18);
        expect(register.account!.map(e => [e.text, e.withdrawnTurn])).toEqual([
            ['The purse holds twenty', 18], ['Marta runs a strongbox', undefined], ['She guessed the figure.', undefined]]);
        expect(changes[0]).toMatch(/^TOOK BACK t10/);
        expect(register.updatedTurn).toBe(18);
    });

    it('survives malformed output and older registers without an account', () => {
        expect(parseRegisterDiffs({ updates: [{ npc: 'Betta', account: 'nope', withdrawn: [{ ref: null }], profile: { looks: 'x' } }] })).toEqual([]);
        const [d] = parseRegisterDiffs({ updates: [{ npc: 'Betta', account: [{ kind: 'weird', text: 'Hello there friend' }, {}] }] });
        expect(applyRegisterDiff(createRegister(1), d, 2).register.account).toHaveLength(1);
    });
});
