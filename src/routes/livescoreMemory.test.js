import { describe, expect, it } from 'vitest';
import {
    livescoreMemorySizesForTests,
    resetLivescoreFetchMemoryForTests,
    seedLivescoreMemoryForTests,
} from './livescore.js';

describe('livescore isolate memory cap', () => {
    it('keeps mergedMemo and lastBoard at 64 entries after 65 inserts', () => {
        resetLivescoreFetchMemoryForTests();
        for (let i = 1; i <= 65; i++) seedLivescoreMemoryForTests(1000 + i);
        const sizes = livescoreMemorySizesForTests();
        expect(sizes.mergedMemo).toBeLessThanOrEqual(64);
        expect(sizes.lastBoard).toBeLessThanOrEqual(64);
        expect(sizes.lastFetchAt).toBeLessThanOrEqual(64);
        resetLivescoreFetchMemoryForTests();
    });
});
