import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decideRecheck, parseAttempt } from './recheck.mjs';

describe('master head recheck', () => {
    const deployed = { api: 'a1', ui: 'u1' };

    it('continues when both heads still match', () => {
        assert.deepEqual(
            decideRecheck({ deployed, current: { api: 'a1', ui: 'u1' }, attempt: 1 }),
            { action: 'continue', attempt: 1 },
        );
    });

    it('starts a new full run when the API head moved', () => {
        assert.deepEqual(
            decideRecheck({ deployed, current: { api: 'a2', ui: 'u1' }, attempt: 1 }),
            { action: 'rerun', attempt: 2 },
        );
    });

    it('starts a new full run when the UI head moved', () => {
        assert.deepEqual(
            decideRecheck({ deployed, current: { api: 'a1', ui: 'u2' }, attempt: 2 }),
            { action: 'rerun', attempt: 3 },
        );
    });

    it('stops after the fixed attempt limit', () => {
        assert.deepEqual(
            decideRecheck({ deployed, current: { api: 'a2', ui: 'u2' }, attempt: 5 }),
            { action: 'stop', attempt: 5 },
        );
    });

    it('defaults a missing attempt to 1', () => {
        assert.equal(parseAttempt(''), 1);
        assert.equal(parseAttempt(undefined), 1);
    });
});
