import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const APPLIED_LIST = 'migrations/applied.txt';

export function parseAppliedList(text) {
    return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
}

export function listMigrationFiles(migrationsDir) {
    return readdirSync(migrationsDir)
        .filter((name) => name.endsWith('.sql'))
        .sort();
}

export function findUnlistedMigrations(apiDir) {
    const migrationsDir = join(apiDir, 'migrations');
    const listed = new Set(parseAppliedList(readFileSync(join(apiDir, APPLIED_LIST), 'utf8')));
    const files = listMigrationFiles(migrationsDir);
    const unlisted = files.filter((name) => !listed.has(name));
    const missingFiles = [...listed].filter((name) => !files.includes(name));
    return { files, listed: [...listed], unlisted, missingFiles };
}

export function assertMigrationsListed(apiDir) {
    const result = findUnlistedMigrations(apiDir);
    if (result.unlisted.length) {
        const names = result.unlisted.join(', ');
        throw new Error(
            `Release stopped: migrations/${names} ${result.unlisted.length === 1 ? 'is' : 'are'} not on migrations/applied.txt. ` +
            'A release never applies migrations. Apply them yourself, confirm with ' +
            '`npx wrangler d1 migrations list tennisworld --remote`, then add the filename to migrations/applied.txt.',
        );
    }
    if (result.missingFiles.length) {
        throw new Error(
            `Release stopped: migrations/applied.txt lists ${result.missingFiles.join(', ')} but the file is missing.`,
        );
    }
    return result;
}
