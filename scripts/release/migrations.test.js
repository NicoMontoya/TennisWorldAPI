import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertMigrationsListed, findUnlistedMigrations, parseAppliedList } from './migrations.mjs';

function fixture({ files, listed }) {
    const dir = mkdtempSync(join(tmpdir(), 'tw-mig-'));
    mkdirSync(join(dir, 'migrations'));
    for (const name of files) writeFileSync(join(dir, 'migrations', name), '-- x\n');
    writeFileSync(join(dir, 'migrations', 'applied.txt'), listed);
    return dir;
}

describe('applied migrations list', () => {
    it('parses comments and blank lines', () => {
        assert.deepEqual(parseAppliedList('# note\n\n0001_last_good.sql\n'), ['0001_last_good.sql']);
    });

    it('lists 0001 and 0002 and stops while 0003 and 0004 are unconfirmed', () => {
        const apiDir = join(new URL('../..', import.meta.url).pathname);
        const found = findUnlistedMigrations(apiDir);
        assert.deepEqual(found.listed, [
            '0001_last_good.sql',
            '0002_invites.sql',
        ]);
        assert.deepEqual(found.unlisted, [
            '0003_picks.sql',
            '0004_matchup.sql',
        ]);
        assert.throws(() => assertMigrationsListed(apiDir), /migrations\/0003_picks\.sql/);
        assert.throws(() => assertMigrationsListed(apiDir), /migrations\/0004_matchup\.sql/);
    });

    it('stops when a migration file is not on the list', () => {
        const dir = fixture({
            files: ['0001_last_good.sql', '0005_new.sql'],
            listed: '0001_last_good.sql\n',
        });
        const found = findUnlistedMigrations(dir);
        assert.deepEqual(found.unlisted, ['0005_new.sql']);
        assert.throws(() => assertMigrationsListed(dir), /migrations\/0005_new\.sql/);
        assert.throws(() => assertMigrationsListed(dir), /not on migrations\/applied\.txt/);
    });
});
