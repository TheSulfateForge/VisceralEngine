import { describe, it, expect } from 'vitest';
import { SYSTEM_INSTRUCTIONS } from '../systemInstructions';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// v1.65 — No author anchors anywhere in the prompt. v1.64 took the names off
// dialogue; the 2026-12-19 saves also showed the narration anchor (Stark)
// reaching dialogue and the "mechanics only" anchor (K.J. Parker) leaking
// wry one-liners. Every anchor is now replaced by the qualities it stood for.

// REMINDERS is module-private; read the source text instead of widening exports.
const REMINDER_SOURCE = readFileSync(resolve(__dirname, '../sectionReminders.ts'), 'utf-8');

const AUTHORS = [
    // §9 genre lock
    'Tolkien', 'Abercrombie', 'Gibson', 'Leckie',
    // §10 narration and world content
    'Stark', 'Cornwell', 'Pollock', 'K.J. Parker', 'Druon', 'George R.R.',
    // §10 dialogue (v1.64)
    'Leonard', 'Higgins', 'Eddie Coyle',
    // INTIMATE / COMBAT / VISCERAL_RENDER reminders
    'Antoniou', 'Califia', 'Dennis Cooper', 'Glen Cook', 'Ketchum',
    'Murakami', 'Easton Ellis', 'Bateman',
];

const TITLES = [
    'Sixteen Ways', 'Devices and Desires', 'Accursed Kings', 'Ice and Fire',
    'The Marketplace', 'Macho Sluts', 'Frisk', 'Black Company',
    'Girl Next Door', 'Off Season', 'Miso Soup', 'Audition', 'American Psycho',
];

describe('v1.65 author anchors', () => {
    it('names no author in the system instructions', () => {
        for (const name of AUTHORS) expect(SYSTEM_INSTRUCTIONS).not.toContain(name);
    });

    it('names no author or title in the section reminders', () => {
        for (const name of [...AUTHORS, ...TITLES]) expect(REMINDER_SOURCE).not.toContain(name);
    });

    it('names no book title in the system instructions', () => {
        for (const title of TITLES) expect(SYSTEM_INSTRUCTIONS).not.toContain(title);
    });
});

describe('v1.65 the qualities the anchors stood for are kept', () => {
    it('§9 genre lock still tests vocabulary against genre and period', () => {
        expect(SYSTEM_INSTRUCTIONS).toMatch(/same\s+genre, set in the same period and level of technology/);
    });

    it('§10 narration still asks for concrete, practical prose', () => {
        expect(SYSTEM_INSTRUCTIONS).toContain('No author is the model for narration');
        expect(SYSTEM_INSTRUCTIONS).toMatch(/concrete action, clear geography, practical detail/);
    });

    it('§10 world content keeps how status works and stays out of dialogue', () => {
        expect(SYSTEM_INSTRUCTIONS).toMatch(/status changes law, vulnerability,\s+obligation/);
        expect(SYSTEM_INSTRUCTIONS).toMatch(/not how anyone talks about it/);
    });

    it('INTIMATE, COMBAT and VISCERAL_RENDER keep their register as description', () => {
        expect(REMINDER_SOURCE).toMatch(/formal hierarchy,\s+protocol, and how power exchange\s+works/);
        expect(REMINDER_SOURCE).toMatch(/the soldier's cynicism, exhaustion, and how a unit\s+actually works/);
        expect(REMINDER_SOURCE).toMatch(/Do not skip past the violence/);
        expect(REMINDER_SOURCE).toMatch(/Plain, unflinching physical consequence/);
        expect(REMINDER_SOURCE).toMatch(/same even voice for an ordinary moment and a horrific one/);
    });
});
