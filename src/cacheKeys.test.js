import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { H2H_CACHE_VERSION } from './routes/h2h.js';

function walk(dir, out = []) {
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path, out);
        else if (path.endsWith('.js')) out.push(path);
    }
    return out;
}

describe('stored head-to-head and predict cache keys', () => {
    it('uses h2h-v13 and predict-v3 everywhere under src', () => {
        expect(H2H_CACHE_VERSION).toBe('h2h-v13');
        const hits = [];
        for (const file of walk(new URL('.', import.meta.url).pathname)) {
            const text = readFileSync(file, 'utf8');
            const oldH2H = ['h2h', 'v11'].join('-');
            const oldPredict = ['predict', 'v1'].join('-');
            if (text.includes(oldH2H) || new RegExp(`${oldPredict}\\b`).test(text)) hits.push(file);
        }
        expect(hits).toEqual([]);
    });
});
