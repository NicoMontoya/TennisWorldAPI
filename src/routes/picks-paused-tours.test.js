import { describe, expect, it } from 'vitest';
import { pausedToursOf } from './picks.js';

const H = 3600e3;
const now = Date.parse('2027-01-02T00:00:00Z');

describe('pausedTours with an old tour refresh (spec 3.4)', () => {
    it('pauses a tour whose refresh is over 7 hours old even when it shows no upcoming matches', () => {
        expect(pausedToursOf({ matches: [], refreshAt: { ATP: now - 7 * H - 60e3, WTA: now - H } }, now)).toEqual(['ATP']);
    });
    it('does not pause at 6 hours 59 minutes with no upcoming matches', () => {
        expect(pausedToursOf({ matches: [], refreshAt: { ATP: now - 7 * H + 60e3, WTA: now - 7 * H + 60e3 } }, now)).toEqual([]);
    });
    it('does not pause a tour with no refresh time and no upcoming matches', () => {
        expect(pausedToursOf({ matches: [], refreshAt: { ATP: null, WTA: null } }, now)).toEqual([]);
    });
});
