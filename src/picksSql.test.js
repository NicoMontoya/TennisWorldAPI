// Runs the shipped picks SQL on real SQLite with migration 0003 applied.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { upsertPick, readPick, lockPick, saveGrade } from './picksStore.js';

function sqliteEnv() {
    const db = new DatabaseSync(':memory:');
    db.exec(readFileSync('migrations/0003_picks.sql', 'utf8'));
    return { DB: { prepare(sql) {
        const st = db.prepare(sql);
        const ops = args => ({
            async run() { return { meta: { changes: Number(st.run(...args).changes) } }; },
            async first() { return st.get(...args) ?? null; },
            async all() { return { results: st.all(...args) }; },
        });
        return { ...ops([]), bind: (...args) => ops(args) };
    } } };
}
const row = (playerKey, lockAt, matchKey = '1') => ({ memberId: 'a@x.test', matchKey, playerKey, createdAt: 100, updatedAt: 100, lockAt, tour: 'ATP' });

it('saves, changes, locks and grades a pick on real SQLite', async () => {
    const env = sqliteEnv();
    expect(await upsertPick(env, row('10', 1000), 100)).toBe(1);
    expect(await readPick(env, 'a@x.test', '1')).toMatchObject({ picked_player_key: '10', result: 'pending', void_reason: '', tour: 'ATP', lock_at: 1000 });
    expect(await upsertPick(env, row('20', 1000), 500)).toBe(1);
    expect(await upsertPick(env, row('10', 1000), 1500)).toBe(0);
    expect(await upsertPick(env, row('10', 9000), 1500)).toBe(0);
    expect(await upsertPick(env, row('10', 1000, '2'), 1500)).toBe(0);
    expect(await lockPick(env, { lockedAt: 1500, player1Key: '10', player2Key: '20', rankGap: 3, memberId: 'a@x.test', matchKey: '1' })).toBe(1);
    expect(await saveGrade(env, { memberId: 'a@x.test', matchKey: '1', result: 'correct' })).toBe(1);
    expect((await readPick(env, 'a@x.test', '1')).result).toBe('correct');
});
