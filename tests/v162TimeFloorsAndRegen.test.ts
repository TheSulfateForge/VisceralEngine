import { describe, it, expect } from 'vitest';
import { presentActions, isNotHappeningNow } from '../utils/engine/activityEstimate';
import { estimateActivityMinutes, deriveWorldTime, dropContinuingActivities, nextActivityCredits } from '../utils/engine/timeUtils';
import { isSleepDeclaration, applyRecentWakeGuard } from '../utils/engine/sleepInference';
import { timeProgressionStep } from '../utils/pipeline/steps/02-timeProgression';

// Player inputs lifted from the 2026-11-28 Styg/Denhallow save.
const T70_PLANS = 'Your brother does not concern me, if he comes I will treat him as a guest. This week though I will lay with my wife, write a letter to my mother. I was wanting to go to the Lorrimer academy soo. And spar its people and see if any would be a challenge to me.';
const T22_MOMENT = 'I lay across Sania and then roll us so I am on the ground. After a moment I say "Once I have been husband to your daughter for some time I would lay with you again."';
const T27_SHOWER = 'I stand "Come with me and I will show you the master bedroom bath. The bed is large and comfortable also though I have only slept in it a few days." I lead her to the third floor and show her and I rinse off';
const T31_BEDTIME = 'You will sleep in that bed there tonight our bed, next to me. But in that bed when we sleep I will hold you and kiss you because you are my wife."';
const T32_SLEEP = 'I sleep holding my wife and her holding my cock.';

describe('v1.62 — only actions taken this turn count', () => {
    it('future, conditional and past clauses are not this turn', () => {
        expect(isNotHappeningNow('I will meet him')).toBe(true);
        expect(isNotHappeningNow('I was wanting to go to the academy')).toBe(true);
        expect(isNotHappeningNow('I have only slept in it a few days')).toBe(true);
        expect(isNotHappeningNow('I spar with the guard')).toBe(false);
        expect(isNotHappeningNow('I will take a bath now')).toBe(false);
    });
    it('a plan for the week is not practice this turn (turn 70)', () => {
        expect(presentActions(T70_PLANS).some(c => /spar/.test(c))).toBe(false);
        expect(estimateActivityMinutes(T70_PLANS).labels).not.toContain('practice');
    });
    it('"after a moment" is not waiting (turn 22)', () => {
        expect(presentActions(T22_MOMENT).join(' ')).not.toMatch(/moment/);
    });
    it('a present action still floors', () => {
        expect(estimateActivityMinutes('I take a bath.').labels).toContain('bath');
    });
});

describe('v1.62 — sleep declarations', () => {
    it('sleep talk inside dialogue is not sleep (turn 27)', () => {
        expect(isSleepDeclaration(T27_SHOWER)).toBe(false);
    });
    it('"when we sleep I will…" is not sleep (turn 31)', () => {
        expect(isSleepDeclaration(T31_BEDTIME)).toBe(false);
    });
    it('a real declaration still counts (turn 32)', () => {
        expect(isSleepDeclaration(T32_SLEEP)).toBe(true);
        expect(isSleepDeclaration('I go to bed.')).toBe(true);
        expect(isSleepDeclaration('I go to bed early tonight.')).toBe(true);
    });
});

describe('v1.62 — recent-wake guard', () => {
    const night = () => ({ narrative: 'x', scene_mode: 'NARRATIVE', biological_inputs: { sleep_hours: 9 }, time_passed_minutes: 540, time_mode: 'REST', time_beats: [{ beat: 'settle in', minutes: 4 }, { beat: 'sleep through the night', minutes: 540 }] } as any);
    it('a second night within three hours of waking is dropped', () => {
        const r = night();
        expect(applyRecentWakeGuard(r, 1000, 960)).toMatch(/SLEEP GUARD/);
        expect(r.biological_inputs.sleep_hours).toBe(0);
        expect(r.time_passed_minutes).toBe(4);
        expect(r.time_mode).toBeUndefined();
    });
    it('a sleep long after waking is left alone', () => {
        const r = night();
        expect(applyRecentWakeGuard(r, 1000, 600)).toBeNull();
        expect(r.time_passed_minutes).toBe(540);
    });
    it('a clock set back before the last wake makes no claim', () => {
        expect(applyRecentWakeGuard(night(), 900, 960)).toBeNull();
    });
});

describe('v1.62 — a continuing activity is floored once', () => {
    it('drops a label credited within the window', () => {
        const out = dropContinuingActivities({ minutes: 25, labels: ['bath 25m'] }, [{ label: 'bath', turn: 54 }], 56);
        expect(out.minutes).toBe(0);
        expect(out.dropped).toEqual(['bath 25m']);
    });
    it('keeps it once the window has passed', () => {
        expect(dropContinuingActivities({ minutes: 20, labels: ['bath'] }, [{ label: 'bath', turn: 50 }], 56).minutes).toBe(20);
    });
    it('credits roll forward and expire', () => {
        expect(nextActivityCredits([{ label: 'bath', turn: 50 }], ['meal 30m'], 56)).toEqual([{ label: 'meal', turn: 56 }]);
    });
    it('the time step skips the second floor and records credits', () => {
        const mk = (turn: number, credits?: any) => ({
            sanitisedResponse: { narrative: 'We soak.', scene_mode: 'NARRATIVE', time_passed_minutes: 6 },
            playerInput: 'I sit and soak in the tub.', currentTurn: turn,
            previousWorld: { time: deriveWorldTime(600), location: 'House — Bath', recentActivityCredits: credits },
            worldUpdate: {}, debugLogs: [], effectiveTimeMode: 'SCENE',
        } as any);
        const first = timeProgressionStep.execute(mk(54)) as any;
        expect(first.newTime.totalMinutes - 600).toBe(20);
        const second = timeProgressionStep.execute(mk(56, first.worldUpdate.recentActivityCredits)) as any;
        expect(second.newTime.totalMinutes - 600).toBe(6);
        expect(second.debugLogs.map((l: any) => l.message).join('\n')).toMatch(/not floored again: bath/);
    });
    it('a sleep turn stamps when the sleep ended', () => {
        const ctx: any = {
            sanitisedResponse: { narrative: 'I sleep.', scene_mode: 'NARRATIVE', time_passed_minutes: 480, biological_inputs: { sleep_hours: 8 } },
            playerInput: 'I go to bed.', currentTurn: 31,
            previousWorld: { time: deriveWorldTime(1320), location: 'House' },
            worldUpdate: {}, debugLogs: [], effectiveTimeMode: 'REST',
        };
        const out = timeProgressionStep.execute(ctx) as any;
        expect(out.worldUpdate.lastSleepEndTotalMinutes).toBe(out.newTime.totalMinutes);
    });
});
