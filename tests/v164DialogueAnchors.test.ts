import { describe, it, expect } from 'vitest';
import { SYSTEM_INSTRUCTIONS } from '../systemInstructions';

// v1.64 — Dialogue anchors. The 2026-12-19 saves (Moira Calder, Soren
// Winterborne ×2, Niklas Reiter) showed every named NPC sharing one laconic
// voice: summing-up closers, "not X, it's Y" corrections, terms-laying
// speeches, announced candour. The dialogue paragraph no longer names an
// author, and the v1.51 habit list describes each habit instead of quoting
// it, so the prompt stops handing the model the very lines it forbids.

const section = (start: string, end: string): string => {
    const a = SYSTEM_INSTRUCTIONS.indexOf(start);
    const b = SYSTEM_INSTRUCTIONS.indexOf(end, a + start.length);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(a);
    return SYSTEM_INSTRUCTIONS.slice(a, b);
};

describe('v1.64 dialogue paragraph', () => {
    const dialogue = section('**Dialogue.**', '**World content.**');

    it('names no author anywhere in the dialogue guidance', () => {
        for (const name of ['Leonard', 'Higgins', 'Eddie Coyle', 'Stark', 'Cornwell', 'Pollock', 'Parker']) {
            expect(dialogue).not.toContain(name);
        }
    });

    it('removes Leonard and Higgins from the whole prompt', () => {
        for (const name of ['Elmore Leonard', 'Higgins', 'Eddie Coyle']) {
            expect(SYSTEM_INSTRUCTIONS).not.toContain(name);
        }
    });

    it('points dialogue at the Voice line and away from narration and the player', () => {
        expect(dialogue).toContain('Voice line');
        expect(dialogue).toMatch(/never from the\s+narration's register or from the player's way of speaking/);
    });
});

describe('v1.64 shared-habit list', () => {
    const habits = section('Shared habits are the failure', '**World content.**');

    it('quotes none of the banned phrases', () => {
        for (const phrase of [
            "I'll be plain", "I'll say it plainly", "I'll say this once",
            "That's the whole of it", "That's the test", "That's not X",
        ]) {
            expect(habits).not.toContain(phrase);
        }
        // No double-quoted example lines at all in the habit list.
        expect(habits).not.toMatch(/"[^"]{3,}"/);
    });

    it('still describes each habit', () => {
        expect(habits).toMatch(/honest, direct, or final/);
        expect(habits).toMatch(/restates or\s+labels what was just said/);
        expect(habits).toMatch(/naming what is not true and then correcting it/);
        expect(habits).toMatch(/lays out terms, rules, or how things work/);
    });
});
