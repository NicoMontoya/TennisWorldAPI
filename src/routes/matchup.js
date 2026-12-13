// GET /api/matchup?a={id}&b={id}
//
// Reads stored Sackmann rows (D1) and the existing H2H cache only.
// Never calls RapidAPI, playerPastMatches, or any other upstream.
// The pair is sorted here so a→b and b→a share one edge cache key.
//
// A player we list (standings roster, the Sackmann id map, or an H2H cache
// entry for this pair) always returns 200. No Sackmann link means the
// record and meetings come from that cache and every stat block is empty.
// An id that is not a known player, or a pair of the same id, is a generic
// 400 or 404. Those bodies never include the query text.

import { cache } from '../cache.js';
import { TTL } from '../config.js';
import { H2H_CACHE_VERSION } from './h2h.js';
import { rateLimit } from '../security.js';
import {
    PLAYER_ID_RE,
    MATCHUP_FILTER_KEYS,
    buildFilters,
    buildRecord,
    cleanText,
    emptyStat,
    meetingFromH2H,
    mergeMeetings,
    normMatchupSurface,
    shortenRound,
    sortPair,
    tourAverage,
} from '../matchupStats.js';
import {
    readIdMapProfiles,
    readPairMatches,
    readPlayerYears,
    readRosterProfiles,
    readStatsThrough,
} from '../matchupStore.js';

// Bumped from matchup-v2. Empty 0-0 payloads written before the import were
// stored under the previous key for 48h. There is no public purge parameter.
export const MATCHUP_CACHE_VERSION = 'matchup-v3';

// Phones keep a non-empty pair for 5 minutes. s-maxage is the shared-cache
// lifetime. The Workers Cache API entry is stored separately with max-age
// TTL.matchup (48h) via cache.put.
export const MATCHUP_HTTP_CACHE = 'public, max-age=300, s-maxage=172800';

// One roster read, one id-map read, one meta read, one pair read, one
// summary read. H2H is at most both orders on both tours.
export const MATCHUP_MAX_D1_READS = 5;
export const MATCHUP_MAX_KV_READS = 4;

const TOURS = ['ATP', 'WTA'];

function httpError(status, message) {
    throw Object.assign(new Error(message), { status });
}

function sideFromRow(row, prefix) {
    return {
        svpt: row[`${prefix}_svpt`],
        firstIn: row[`${prefix}_first_in`],
        firstWon: row[`${prefix}_first_won`],
        secondWon: row[`${prefix}_second_won`],
        svGms: row[`${prefix}_sv_gms`],
        ace: row[`${prefix}_ace`],
        df: row[`${prefix}_df`],
        bpSaved: row[`${prefix}_bp_saved`],
        bpFaced: row[`${prefix}_bp_faced`],
    };
}

function meetingFromRow(row) {
    const date = String(row.match_date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    return {
        date,
        event: cleanText(row.event, 200),
        surface: normMatchupSurface(row.surface),
        round: shortenRound(row.round),
        score: cleanText(row.score, 80),
        winnerId: String(row.winner_id || ''),
        hasStats: Number(row.has_stats) === 1,
        level: row.level === 'challenger' ? 'challenger' : 'tour',
    };
}

async function readH2H(env, idA, idB) {
    const meetings = [];
    const names = new Map();
    let hit = false;
    for (const tour of TOURS) {
        for (const [left, right] of [[idA, idB], [idB, idA]]) {
            const cached = await cache.get(env, H2H_CACHE_VERSION, tour, left, right);
            if (!cached) continue;
            hit = true;
            const list = cached?.data?.h2hMatches;
            if (!Array.isArray(list)) continue;
            for (const match of list) {
                const p1 = String(match?.player1Key || '');
                const p2 = String(match?.player2Key || '');
                if (p1 && match?.player1Name) names.set(p1, cleanText(match.player1Name, 120));
                if (p2 && match?.player2Name) names.set(p2, cleanText(match.player2Name, 120));
                const meeting = meetingFromH2H(match);
                if (meeting && (meeting.winnerId === idA || meeting.winnerId === idB)) meetings.push(meeting);
            }
        }
    }
    return { hit, meetings, names };
}

function profile(id, roster, mapped, h2hNames) {
    const fromRoster = roster.get(id);
    const fromMap = mapped.get(id);
    const rank = fromRoster?.rank ?? null;
    const name = fromRoster?.name || fromMap?.name || h2hNames.get(id) || '';
    return { id, name, rank };
}

// A pair opened before any rows exist is 0-0 with n=0 on every block.
// That response must not be stored: the import would stay invisible for
// the rest of the edge TTL. A meeting, or any stat/tour-average n, is
// cacheable.
export function matchupResponseIsEmpty(data) {
    if (!data || typeof data !== 'object') return false;
    if (Array.isArray(data.meetings) && data.meetings.length > 0) return false;
    if (data.stats && typeof data.stats === 'object') {
        for (const block of Object.values(data.stats)) {
            if (block && typeof block === 'object' && Number(block.n) > 0) return false;
        }
    }
    if (data.tourAvg && typeof data.tourAvg === 'object') {
        for (const [key, block] of Object.entries(data.tourAvg)) {
            if (key === 'includesChallenger' || !block || typeof block !== 'object') continue;
            if (Number(block.n) > 0 || Number(block.a?.n) > 0 || Number(block.b?.n) > 0) return false;
        }
    }
    return true;
}

function emptyFilters() {
    const stats = {};
    for (const key of MATCHUP_FILTER_KEYS) {
        stats[key] = { n: 0, a: emptyStat(), b: emptyStat() };
    }
    return stats;
}

export async function handleMatchup(request, env) {
    await rateLimit(env, request, 'matchup', {
        retryAfter: true,
        message: (seconds) => `Too many requests. Try again in ${seconds}s.`,
    });

    const params = new URL(request.url).searchParams;
    const rawA = params.get('a');
    const rawB = params.get('b');
    const idA = typeof rawA === 'string' ? rawA.trim() : '';
    const idB = typeof rawB === 'string' ? rawB.trim() : '';
    // Same-id and malformed ids stop before any stored read. The message is
    // fixed: it does not repeat either query value.
    if (!PLAYER_ID_RE.test(idA) || !PLAYER_ID_RE.test(idB) || idA === idB) {
        httpError(400, 'Invalid matchup.');
    }

    const [lo, hi] = sortPair(idA, idB);
    const edge = await cache.getEdge(MATCHUP_CACHE_VERSION, lo, hi);
    if (edge?.data?.players?.[0]?.id === lo && edge.data.players?.[1]?.id === hi && edge.data.stats) {
        return edge.data;
    }

    const roster = await readRosterProfiles(env, lo, hi);
    const mapped = await readIdMapProfiles(env, lo, hi);
    const h2h = await readH2H(env, lo, hi);
    const known = (id) => roster.has(id) || mapped.has(id) || h2h.hit;
    if (!known(lo) || !known(hi)) httpError(404, "We couldn't find this matchup.");

    const [statsThrough, pairRows, yearRows] = await Promise.all([
        readStatsThrough(env),
        readPairMatches(env, lo, hi),
        readPlayerYears(env, lo, hi),
    ]);

    const storedMeetings = [];
    const statMatches = [];
    for (const row of pairRows) {
        const meeting = meetingFromRow(row);
        if (!meeting || (meeting.winnerId !== lo && meeting.winnerId !== hi)) continue;
        storedMeetings.push(meeting);
        // Head-to-head percentages use tour meetings only. Challenger rows
        // stay on the meetings list.
        if (meeting.hasStats && meeting.level === 'tour') {
            statMatches.push({
                date: meeting.date,
                surface: meeting.surface,
                a: sideFromRow(row, 'lo'),
                b: sideFromRow(row, 'hi'),
            });
        }
    }

    const meetings = mergeMeetings(storedMeetings, h2h.meetings);
    const tourMeetings = meetings.filter(meeting => meeting.level !== 'challenger');
    const record = buildRecord(tourMeetings, lo);
    const tourAvg = tourAverage(yearRows, lo, hi, statsThrough);
    // Tour-average month rows include Challenger main draws and qualifying
    // rounds (Q1, Q2, …). Quarterfinals (QF) are main draw, not qualifying.
    // The flag is true whenever those non-tour-main-draw rows contribute.
    tourAvg.includesChallenger = true;
    const payload = {
        players: [
            profile(lo, roster, mapped, h2h.names),
            profile(hi, roster, mapped, h2h.names),
        ],
        record,
        lastMeeting: tourMeetings[0] || null,
        meetings,
        stats: statMatches.length ? buildFilters(statMatches, statsThrough) : emptyFilters(),
        tourAvg,
        statsThrough,
        recordAsOf: tourMeetings[0]?.date || null,
    };

    if (!matchupResponseIsEmpty(payload)) {
        await cache.setEdge(TTL.matchup, payload, MATCHUP_CACHE_VERSION, lo, hi);
    }
    return payload;
}
