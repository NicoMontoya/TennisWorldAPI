// import-matchup.ts
// Chunked Sackmann → D1 import for GET /api/matchup.
//
// Reads the local Jeff Sackmann clone (../tennis_atp or ../tennis_wta, or
// --data-dir). Posts three admin chunks to POST /api/admin/import-matchup:
//   1. id-map     roster ↔ Sackmann ids, plus the top-200 unmatched/ambiguous log
//   2. summaries  one absolute row per player, surface, and month (tour average)
//   3. matches    1991+ tour and Challenger results (carpet stored as hard)
//
// The server cap is D1_BACKFILL_BATCH (default 40, hard max 200). This script
// sends that many rows per POST. A re-run upserts; it does not duplicate.
// If a chunk comes back budget:true, stop and resume next UTC day with the
// printed --offset / --summary-offset. Do not point this at production until
// Nico has applied migrations/0004_matchup.sql and approved the import.
//
//   bun run scripts/import-matchup.ts --tour ATP --dry
//   export ADMIN_SECRET='…'
//   bun run scripts/import-matchup.ts --tour ATP --write --chunk 40
//   bun run scripts/import-matchup.ts --tour ATP --write --chunk 40 --offset 800
//   bun run scripts/import-matchup.ts --tour ATP --write --summary-offset 2000 --offset 999999
//
// --dry does not POST. It still prints the top-200 log and, when the CSVs
// include them, the Sinner–Alcaraz counting stats.
// --write defaults to http://127.0.0.1:8787. A workers.dev host needs
// --allow-remote so a local dry-run cannot hit production by accident.
// The worker import itself never calls RapidAPI. This script's standings GET
// can, unless you pass --roster-file (a JSON array of {playerId,name,rank}).

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
    argFlag,
    argValue,
    loadAdminSecret,
    resolveDataDir,
    resolveWorkerUrl,
} from './lib/backfill-cli.ts';
import {
    addSides,
    buildFilters,
    classifySackmannRow,
    emptyCounts,
    normMatchupSurface,
    normPlayerName,
} from '../src/matchupStats.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoDir = join(here, '..');
const argv = process.argv.slice(2);
const dryRun = !argFlag(argv, '--write') || argFlag(argv, '--dry');
const tourArg = (argValue(argv, '--tour') || 'ATP').toUpperCase();
const chunkSize = Math.min(200, Math.max(1, Number(argValue(argv, '--chunk') || 40) || 40));
const matchOffset = Math.max(0, Number(argValue(argv, '--offset') || 0) || 0);
const summaryOffset = Math.max(0, Number(argValue(argv, '--summary-offset') || 0) || 0);
const WORKER = resolveWorkerUrl(argv);

if (tourArg !== 'ATP' && tourArg !== 'WTA') {
    console.error('--tour must be ATP or WTA');
    process.exit(1);
}

if (!dryRun && /workers\.dev$/i.test(new URL(WORKER).hostname) && !argFlag(argv, '--allow-remote')) {
    console.error('Refusing to post to a workers.dev host without --allow-remote.');
    console.error('Apply migrations/0004_matchup.sql first. Nico approves the prod import.');
    process.exit(1);
}

const ADMIN_SECRET = dryRun ? '' : loadAdminSecret(repoDir, { required: true });

type Side = {
    svpt: number; firstIn: number; firstWon: number; secondWon: number;
    svGms: number; ace: number; df: number; bpSaved: number; bpFaced: number;
};

function rowsOf(text: string): string[][] {
    return text.replace(/^\uFEFF/, '').trim().split('\n').map(line => line.split(','));
}

function numAt(cols: string[], index: number): number | null {
    if (index < 0) return null;
    const raw = (cols[index] || '').trim();
    if (!/^\d+$/.test(raw)) return null;
    return Number(raw);
}

function cell(cols: string[], index: number): string {
    if (index < 0) return '';
    return (cols[index] || '').trim();
}

function isoDate(raw: string): string {
    const d = (raw || '').trim();
    if (/^\d{8}$/.test(d)) return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
    return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : '';
}

function sideAt(cols: string[], ix: Record<string, number>, prefix: 'w' | 'l'): Side | null {
    const pick = (name: string) => numAt(cols, ix[`${prefix}_${name}`]);
    const svpt = pick('svpt');
    const firstIn = pick('1stIn');
    const firstWon = pick('1stWon');
    const secondWon = pick('2ndWon');
    const svGms = pick('SvGms');
    const ace = pick('ace');
    const df = pick('df');
    const bpSaved = pick('bpSaved');
    const bpFaced = pick('bpFaced');
    if ([svpt, firstIn, firstWon, secondWon, svGms, ace, df, bpSaved, bpFaced].some(n => n == null)) {
        return null;
    }
    return {
        svpt: svpt as number,
        firstIn: firstIn as number,
        firstWon: firstWon as number,
        secondWon: secondWon as number,
        svGms: svGms as number,
        ace: ace as number,
        df: df as number,
        bpSaved: bpSaved as number,
        bpFaced: bpFaced as number,
    };
}

function headerIndex(header: string[]) {
    const at = (name: string) => header.indexOf(name);
    return {
        level: at('tourney_level'),
        name: at('tourney_name'),
        surface: at('surface'),
        date: at('tourney_date'),
        num: at('match_num'),
        tid: at('tourney_id'),
        wid: at('winner_id'),
        wname: at('winner_name'),
        lid: at('loser_id'),
        lname: at('loser_name'),
        score: at('score'),
        round: at('round'),
        w_svpt: at('w_svpt'),
        w_1stIn: at('w_1stIn'),
        w_1stWon: at('w_1stWon'),
        w_2ndWon: at('w_2ndWon'),
        w_SvGms: at('w_SvGms'),
        w_ace: at('w_ace'),
        w_df: at('w_df'),
        w_bpSaved: at('w_bpSaved'),
        w_bpFaced: at('w_bpFaced'),
        l_svpt: at('l_svpt'),
        l_1stIn: at('l_1stIn'),
        l_1stWon: at('l_1stWon'),
        l_2ndWon: at('l_2ndWon'),
        l_SvGms: at('l_SvGms'),
        l_ace: at('l_ace'),
        l_df: at('l_df'),
        l_bpSaved: at('l_bpSaved'),
        l_bpFaced: at('l_bpFaced'),
    };
}

async function post(kind: string, payload: Record<string, unknown>) {
    const res = await fetch(`${WORKER}/api/admin/import-matchup`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Origin: new URL(WORKER).origin,
            'x-admin-secret': ADMIN_SECRET,
        },
        body: JSON.stringify({ kind, ...payload }),
    });
    const text = await res.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch { body = null; }
    if (!res.ok || body?.ok === false) {
        const message = typeof body?.error === 'string' ? body.error : `HTTP ${res.status}`;
        throw new Error(`${kind} chunk failed: ${message}`);
    }
    return body?.data || {};
}

async function loadRoster(tour: string) {
    const file = argValue(argv, '--roster-file');
    if (file) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        const list = Array.isArray(parsed) ? parsed : parsed?.roster;
        if (!Array.isArray(list)) throw new Error('--roster-file must be a JSON array');
        return list.map((row: any) => ({
            playerId: String(row.playerId || row.playerKey || ''),
            name: String(row.name || ''),
            rank: Number(row.rank) || null,
        }));
    }
    if (dryRun) return [];
    const res = await fetch(`${WORKER}/api/standings?tour=${tour}`);
    const body = await res.json() as { ok?: boolean; data?: Array<{ playerKey: string; name: string; rank: number }> };
    if (!res.ok || body?.ok === false) throw new Error('standings fetch failed');
    return (body.data || []).map(row => ({
        playerId: String(row.playerKey),
        name: row.name,
        rank: row.rank,
    }));
}

function ourId(sackmannId: string, map: Map<string, string>) {
    return map.get(sackmannId) || `s${sackmannId}`;
}

async function main() {
    const slug = tourArg.toLowerCase();
    const dataDir = resolveDataDir(repoDir, tourArg as 'ATP' | 'WTA', argv);
    if (!existsSync(dataDir)) {
        console.error(`No Sackmann clone at ${dataDir}`);
        console.error('Clone https://github.com/JeffSackmann/tennis_atp (or tennis_wta) or pass --data-dir.');
        process.exit(dryRun ? 0 : 1);
    }

    const files = readdirSync(dataDir).filter(name =>
        new RegExp(`^${slug}_matches_\\d{4}\\.csv$`).test(name)
        || new RegExp(`^${slug}_matches_qual_chall_\\d{4}\\.csv$`).test(name)
        || new RegExp(`^${slug}_matches_qual_itf_\\d{4}\\.csv$`).test(name),
    ).sort();
    if (!files.length) {
        console.error(`No match CSVs in ${dataDir}`);
        process.exit(dryRun ? 0 : 1);
    }

    const playersPath = join(dataDir, `${slug}_players.csv`);
    const byName = new Map<string, string[]>();
    if (existsSync(playersPath)) {
        const table = rowsOf(readFileSync(playersPath, 'utf8'));
        const header = table[0] || [];
        const iId = header.indexOf('player_id');
        const iFirst = header.indexOf('name_first');
        const iLast = header.indexOf('name_last');
        for (const cols of table.slice(1)) {
            const id = (cols[iId] || '').trim();
            if (!/^\d{1,10}$/.test(id)) continue;
            const norm = normPlayerName(`${cols[iFirst] || ''} ${cols[iLast] || ''}`);
            if (!norm) continue;
            const list = byName.get(norm) || [];
            if (!list.includes(id)) list.push(id);
            byName.set(norm, list);
        }
    }

    const roster = await loadRoster(tourArg);
    const nameToIds: Record<string, string[]> = {};
    if (roster.length) {
        const wanted = new Set(roster.map(row => normPlayerName(row.name)).filter(Boolean));
        for (const [norm, ids] of byName) {
            if (wanted.has(norm)) nameToIds[norm] = ids;
        }
    }

    console.log(`${dryRun ? 'DRY' : 'WRITE'} ${tourArg}  files=${files.length}  chunk=${chunkSize}  worker=${WORKER}`);

    let sackmannToPlayer = new Map<string, string>();
    if (!dryRun) {
        let offset = 0;
        for (;;) {
            const data = await post('id-map', {
                tour: tourArg,
                roster,
                byName: nameToIds,
                offset,
            });
            if (offset === 0) {
                console.log(`Mapped ${data.mapped ?? 0} roster names.`);
                console.log(`Unmatched top 200 (${(data.unmatchedTop200 || []).length}):`);
                for (const row of data.unmatchedTop200 || []) {
                    console.log(`  #${row.rank}  ${row.name}  player ${row.playerId}`);
                }
                console.log(`Ambiguous top 200 (${(data.ambiguousTop200 || []).length}):`);
                for (const row of data.ambiguousTop200 || []) {
                    console.log(`  #${row.rank}  ${row.name}  player ${row.playerId}  sackmann ${(row.sackmannIds || []).join(',')}`);
                }
            }
            if (data.budget) {
                console.error('STOPPED on the daily D1 budget during id-map. Resume with the same command (id-map is idempotent).');
                process.exit(0);
            }
            if (data.nextOffset == null) break;
            offset = data.nextOffset;
        }
    } else if (roster.length) {
        console.log('(dry) id-map not posted. Pass --write to print the top-200 log from the worker.');
    }

    // The dry run has no worker map. Build the same unique-name map locally
    // so match ids and the spot check use RapidAPI keys when a roster was given.
    if (roster.length) {
        const seen = new Map<string, number>();
        for (const row of roster) {
            const norm = normPlayerName(row.name);
            seen.set(norm, (seen.get(norm) || 0) + 1);
        }
        for (const row of roster) {
            const norm = normPlayerName(row.name);
            const ids = byName.get(norm) || [];
            if (seen.get(norm) === 1 && ids.length === 1) sackmannToPlayer.set(ids[0], String(row.playerId));
        }
    }

    const matches: any[] = [];
    const summaries = new Map<string, any>();
    const spot: Array<{ date: string; surface: string; winner: string; score: string; sinner: Side; alcaraz: Side }> = [];
    let statsThrough = '';
    let statRows = 0;

    for (const file of files) {
        const table = rowsOf(readFileSync(join(dataDir, file), 'utf8'));
        const ix = headerIndex(table[0] || []);
        if (ix.wid < 0 || ix.lid < 0 || ix.date < 0 || ix.tid < 0 || ix.num < 0) {
            console.error(`Skipping ${file}: missing id or date columns`);
            continue;
        }
        const challengerFile = /qual_chall|qual_itf/.test(file);
        for (const cols of table.slice(1)) {
            const date = isoDate(cell(cols, ix.date));
            if (!date || date < '1991-01-01') continue;
            const wid = cell(cols, ix.wid);
            const lid = cell(cols, ix.lid);
            if (!/^\d{1,10}$/.test(wid) || !/^\d{1,10}$/.test(lid) || wid === lid) continue;
            const playerA = ourId(wid, sackmannToPlayer);
            const playerB = ourId(lid, sackmannToPlayer);
            if (!/^(?:s\d{1,10}|\d{1,10})$/.test(playerA) || !/^(?:s\d{1,10}|\d{1,10})$/.test(playerB)) continue;
            const wSide = sideAt(cols, ix, 'w');
            const lSide = sideAt(cols, ix, 'l');
            const hasStats = !!(wSide && lSide);
            const wname = cell(cols, ix.wname);
            const lname = cell(cols, ix.lname);
            const surface = normMatchupSurface(cell(cols, ix.surface));
            const kind = classifySackmannRow(cell(cols, ix.level), cell(cols, ix.round))
                || (challengerFile ? 'qualifying' : 'tour');
            // Qualifying (Q1, Q2, …) is not a meeting. It can still feed the
            // tour-average summary below. QF is a quarterfinal, not qualifying.
            const level = kind === 'challenger' ? 'challenger' : 'tour';
            const matchTour = kind === 'challenger' ? `${tourArg}CH` : tourArg;
            if (kind !== 'qualifying') matches.push({
                tour: matchTour,
                matchKey: `${cell(cols, ix.tid)}-${cell(cols, ix.num)}`,
                playerA,
                playerB,
                winnerId: playerA,
                date,
                event: cell(cols, ix.name),
                surface,
                round: cell(cols, ix.round),
                score: cell(cols, ix.score),
                hasStats,
                level,
                a: wSide,
                b: lSide,
            });
            if (kind === 'tour' && hasStats && date > statsThrough) statsThrough = date;
            if (hasStats) {
                statRows += 1;
                addSummary(summaries, playerA, surface, date, wSide as Side, lSide as Side);
                addSummary(summaries, playerB, surface, date, lSide as Side, wSide as Side);
            }
            const wn = normPlayerName(wname);
            const ln = normPlayerName(lname);
            const sinnerWin = wn === 'jannik sinner' && ln === 'carlos alcaraz';
            const alcarazWin = wn === 'carlos alcaraz' && ln === 'jannik sinner';
            if ((sinnerWin || alcarazWin) && wSide && lSide && kind !== 'qualifying') {
                spot.push({
                    date,
                    surface,
                    level,
                    winner: sinnerWin ? 'Sinner' : 'Alcaraz',
                    score: cell(cols, ix.score),
                    sinner: sinnerWin ? wSide : lSide,
                    alcaraz: sinnerWin ? lSide : wSide,
                });
            }
        }
    }

    printSpot(spot, statsThrough);
    console.log(`Matches ${matches.length.toLocaleString()}  with stats ${statRows.toLocaleString()}  months ${summaries.size.toLocaleString()}  statsThrough ${statsThrough || '(none)'}`);

    if (dryRun) {
        const matchChunks = Math.ceil(Math.max(0, matches.length - matchOffset) / chunkSize);
        const summaryChunks = Math.ceil(Math.max(0, summaries.size - summaryOffset) / chunkSize);
        console.log(`Would POST about ${matchChunks} match chunks and ${summaryChunks} summary chunks.`);
        console.log('No request was sent.');
        return;
    }

    const monthRows = [...summaries.values()];
    for (let i = summaryOffset; i < monthRows.length; i += chunkSize) {
        const data = await post('summaries', { rows: monthRows.slice(i, i + chunkSize) });
        if (data.budget) {
            console.error(`STOPPED on the daily D1 budget. Resume with --summary-offset ${i} --offset ${matchOffset}`);
            process.exit(0);
        }
        process.stdout.write(`\r  summaries ${Math.min(i + chunkSize, monthRows.length)}/${monthRows.length}`);
    }
    if (monthRows.length) process.stdout.write('\n');

    for (let i = matchOffset; i < matches.length; i += chunkSize) {
        const data = await post('matches', { matches: matches.slice(i, i + chunkSize) });
        if (data.budget) {
            console.error(`STOPPED on the daily D1 budget. Resume with --summary-offset ${monthRows.length} --offset ${i}`);
            process.exit(0);
        }
        process.stdout.write(`\r  matches ${Math.min(i + chunkSize, matches.length)}/${matches.length}`);
    }
    if (matches.length) process.stdout.write('\n');
    console.log('Import finished. Re-running the same command upserts; it does not duplicate rows.');
}

function addSummary(map: Map<string, any>, playerId: string, surface: string, date: string, side: Side, opp: Side) {
    const year = Number(date.slice(0, 4));
    const month = Number(date.slice(5, 7));
    const key = `${playerId}|${surface}|${year}|${month}`;
    let row = map.get(key);
    if (!row) {
        row = { playerId, surface, year, month, ...emptyCounts() };
        map.set(key, row);
    }
    addSides(row, side, opp);
}

function printSpot(spot: Array<{ date: string; surface: string; level: string; winner: string; score: string; sinner: Side; alcaraz: Side }>, statsThrough: string) {
    console.log('\nSinner–Alcaraz from this local scan (not a production import):');
    const tour = spot.filter(row => row.level !== 'challenger');
    if (!tour.length) {
        console.log('  No tour-level Sinner–Alcaraz meetings with serve stats in these files.');
        return;
    }
    const sinnerWins = tour.filter(row => row.winner === 'Sinner').length;
    const filters = buildFilters(tour.map(row => ({
        date: row.date,
        surface: row.surface,
        a: row.sinner,
        b: row.alcaraz,
    })), statsThrough || tour.map(row => row.date).sort().at(-1) || null);
    const career = filters['career-all'];
    const challengers = spot.length - tour.length;
    console.log(`  tour meetings with stats: ${tour.length}   Sinner ${sinnerWins}–${tour.length - sinnerWins} Alcaraz`);
    console.log(`  challenger meetings kept on the list: ${challengers}`);
    console.log(`  newest tour stat meeting: ${tour.map(row => row.date).sort().at(-1)}`);
    console.log(`  tour statsThrough: ${statsThrough || '(none)'}`);
    console.log(`  career-all n=${career.n}`);
    console.log(`  total points won %     Sinner ${career.a.pointsWonPct}   Alcaraz ${career.b.pointsWonPct}`);
    console.log(`  service games held %   Sinner ${career.a.serviceGamesHeldPct}   Alcaraz ${career.b.serviceGamesHeldPct}`);
    console.log(`  1st serve in %         Sinner ${career.a.firstServeInPct}   Alcaraz ${career.b.firstServeInPct}`);
    console.log(`  aces / service game    Sinner ${career.a.acesPerServiceGame}   Alcaraz ${career.b.acesPerServiceGame}`);
    console.log(`  break points converted Sinner ${career.a.breakPointsWon}/${career.a.breakPointChances}   Alcaraz ${career.b.breakPointsWon}/${career.b.breakPointChances}`);
}

await main();
