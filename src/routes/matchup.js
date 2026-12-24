// GET /api/matchup?a={id}&b={id}&tour={ATP|WTA}
//
// Reads stored Sackmann rows (D1), the per-player match logs in KV, and the
// existing H2H cache only. Never calls RapidAPI, playerPastMatches, or any
// other upstream. When D1 has fewer meetings than the log, the log fills
// the record. Log dates are tournament start dates.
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
import { MATCHLOG_MAX, readMatchLog } from './playerMatches.js';
import { rateLimit } from '../security.js';
import {
    PLAYER_ID_RE,
    MATCHUP_FILTER_KEYS,
    buildFilters,
    buildRecord,
    countedMeetings,
    cleanText,
    emptyStat,
    meetingFromH2H,
    meetingFromLog,
    mergeLogMeetings,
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

// Bumped from matchup-v3. Empty 0-0 payloads written while D1 had no rows
// were stored under the previous key for 48h. There is no public purge parameter.
export const MATCHUP_CACHE_VERSION = 'matchup-v7';

// Phones keep a non-empty pair for 5 minutes. s-maxage is the shared-cache
// lifetime. The Workers Cache API entry is stored separately with max-age
// TTL.matchup (48h) via cache.put.
export const MATCHUP_HTTP_CACHE = 'public, max-age=300, s-maxage=172800';

// One roster read, one id-map read, one meta read, one pair read, one
// summary read. H2H is at most both orders on both tours. Match logs are
// at most both players on both tours, and each log is scanned up to
// MATCHLOG_MAX rows.
export const MATCHUP_MAX_D1_READS = 5;
export const MATCHUP_MAX_KV_READS = 8;

const SACKMANN_SOURCE = {
    name: 'Jeff Sackmann / Tennis Abstract',
    license: 'CC BY-NC-SA 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
};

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
        // Sackmann match_date is the tournament start, not the day played.
        dateKind: 'eventStart',
        event: cleanText(row.event, 200),
        surface: normMatchupSurface(row.surface),
        round: shortenRound(row.round),
        score: cleanText(row.score, 80),
        winnerId: String(row.winner_id || ''),
        hasStats: Number(row.has_stats) === 1,
        level: row.level === 'challenger' ? 'challenger' : 'tour',
        matchKey: cleanText(row.match_key, 120),
    };
}

function toursOf(id, roster, mapped) {
    const out = new Set();
    for (const source of [roster?.tours, mapped?.tours]) {
        const found = source && source.get(id);
        if (!found) continue;
        for (const tour of found) out.add(tour);
    }
    return out;
}

function commonTours(roster, mapped, idA, idB) {
    const a = toursOf(idA, roster, mapped);
    const b = toursOf(idB, roster, mapped);
    return TOURS.filter(tour => a.has(tour) && b.has(tour));
}

export function matchupPagePath(tour, idA, idB) {
    const [lo, hi] = sortPair(idA, idB);
    return `/matchup/${String(tour).toLowerCase()}/${lo}-${hi}`;
}

function profileOnTour(id, tour, roster, mapped, h2hNames) {
    const fromRoster = roster?.byTour?.get(id)?.get(tour);
    const fromMap = mapped?.byTour?.get(id)?.get(tour);
    const rank = fromRoster?.rank ?? null;
    const name = fromRoster?.name || fromMap?.name || h2hNames.get(id) || '';
    return { id, name, rank };
}

function rowMatchesTour(rowTour, tour) {
    const value = String(rowTour || '').toUpperCase();
    if (tour === 'ATP') return value === 'ATP' || value === 'ATPCH';
    if (tour === 'WTA') return value === 'WTA' || value === 'WTACH';
    return false;
}

async function h2hToursForPair(env, idA, idB) {
    const found = [];
    for (const tour of TOURS) {
        for (const [left, right] of [[idA, idB], [idB, idA]]) {
            const cached = await cache.get(env, H2H_CACHE_VERSION, tour, left, right);
            if (cached) {
                found.push(tour);
                break;
            }
        }
    }
    return found;
}

function missingMatchup() {
    throw Object.assign(new Error("We couldn't find this matchup."), {
        status: 404,
        rankings: '/rankings',
        rankingsLabel: 'See rankings',
    });
}

async function readLogMeetings(env, tour, idA, idB) {
    if (tour !== 'ATP' && tour !== 'WTA') return [];
    const [logA, logB] = await Promise.all([
        readMatchLog(env, tour, idA).catch(() => []),
        readMatchLog(env, tour, idB).catch(() => []),
    ]);
    const byKey = new Map();
    const take = (rows, owner, opponent) => {
        const list = Array.isArray(rows) ? rows.slice(0, MATCHLOG_MAX) : [];
        for (const rec of list) {
            const meeting = meetingFromLog(rec, owner, opponent);
            if (!meeting) continue;
            const key = meeting.matchKey || `${meeting.date}|${meeting.winnerId}|${meeting.score}`;
            if (!byKey.has(key)) byKey.set(key, meeting);
        }
    };
    take(logA, idA, idB);
    take(logB, idB, idA);
    return [...byKey.values()];
}

async function logMeetingsForPair(env, tour, idA, idB) {
    return readLogMeetings(env, tour, idA, idB);
}

function publicMeeting(meeting) {
    if (!meeting) return null;
    const { matchKey, fromLog, ...rest } = meeting;
    return rest;
}

async function readH2H(env, tour, idA, idB) {
    const meetings = [];
    const names = new Map();
    let hit = false;
    if (tour !== 'ATP' && tour !== 'WTA') return { hit, meetings, names };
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
    return { hit, meetings, names };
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

    const rawTour = params.get('tour');
    let requestedTour = null;
    if (rawTour != null && String(rawTour).trim() !== '') {
        const tourValue = String(rawTour).trim().toUpperCase();
        if (tourValue !== 'ATP' && tourValue !== 'WTA') httpError(400, 'Invalid matchup.');
        requestedTour = tourValue;
    }

    const [lo, hi] = sortPair(idA, idB);
    const cachedTourPayload = async (candidate) => {
        const edge = await cache.getEdge(MATCHUP_CACHE_VERSION, candidate, lo, hi);
        if (edge?.data?.players?.[0]?.id === lo && edge.data.players?.[1]?.id === hi
            && edge.data.stats && edge.data.tour === candidate) {
            return edge.data;
        }
        return null;
    };
    if (requestedTour) {
        const cached = await cachedTourPayload(requestedTour);
        if (cached) return cached;
    } else {
        const cachedHits = [];
        for (const candidate of TOURS) {
            const cached = await cachedTourPayload(candidate);
            if (cached) cachedHits.push(cached);
        }
        // One cached tour can be served. Two cached tours stay unresolved so
        // the lookup below can return the choice instead of guessing.
        if (cachedHits.length === 1) return cachedHits[0];
    }

    const roster = await readRosterProfiles(env, lo, hi);
    const mapped = await readIdMapProfiles(env, lo, hi);
    let available = commonTours(roster, mapped, lo, hi);
    if (!available.length) available = await h2hToursForPair(env, lo, hi);

    let tour = requestedTour;
    if (tour) {
        const onTour = (id) => toursOf(id, roster, mapped).has(tour);
        if (!(onTour(lo) && onTour(hi))) {
            const h2hHit = (await readH2H(env, tour, lo, hi)).hit;
            if (!h2hHit) missingMatchup();
        }
    } else if (available.length === 1) {
        tour = available[0];
    } else if (available.length > 1) {
        const choices = available.map(candidate => ({
            tour: candidate,
            players: [
                profileOnTour(lo, candidate, roster, mapped, new Map()),
                profileOnTour(hi, candidate, roster, mapped, new Map()),
            ],
        }));
        throw Object.assign(new Error('ambiguous_tour'), {
            status: 409,
            heading: 'Which matchup?',
            tours: choices,
        });
    } else {
        missingMatchup();
    }

    const cached = await cachedTourPayload(tour);
    if (cached) return cached;

    const h2h = await readH2H(env, tour, lo, hi);

    const [statsThrough, pairRows, yearRows] = await Promise.all([
        readStatsThrough(env),
        readPairMatches(env, lo, hi),
        readPlayerYears(env, lo, hi),
    ]);

    const storedMeetings = [];
    const statMatches = [];
    for (const row of pairRows) {
        if (!rowMatchesTour(row.tour, tour)) continue;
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

    const logMeetings = await logMeetingsForPair(env, tour, lo, hi);
    const withLog = mergeLogMeetings(storedMeetings, logMeetings);
    const meetings = mergeMeetings(withLog, h2h.meetings);
    const tourMeetings = countedMeetings(meetings.filter(meeting => meeting.level !== 'challenger'));
    const record = buildRecord(tourMeetings, lo);
    const tourAvg = tourAverage(yearRows, lo, hi, statsThrough);
    // Tour-average month rows include Challenger main draws and qualifying
    // rounds (Q1, Q2, …). Quarterfinals (QF) are main draw, not qualifying.
    // The flag is true whenever those non-tour-main-draw rows contribute.
    tourAvg.includesChallenger = true;
    const newest = tourMeetings[0] || null;
    const fromLog = meetings.some(meeting => meeting.fromLog);
    const payload = {
        tour,
        path: matchupPagePath(tour, lo, hi),
        players: [
            profileOnTour(lo, tour, roster, mapped, h2h.names),
            profileOnTour(hi, tour, roster, mapped, h2h.names),
        ],
        record,
        lastMeeting: publicMeeting(newest),
        meetings: meetings.map(publicMeeting),
        stats: statMatches.length ? buildFilters(statMatches, statsThrough) : emptyFilters(),
        tourAvg,
        statsThrough,
        recordAsOf: newest?.date || null,
        // Newest stored event. The date is that event's start, not the day played.
        recordThrough: newest ? {
            event: newest.event,
            year: Number(String(newest.date).slice(0, 4)),
            dateKind: newest.dateKind || null,
        } : null,
        history: { stored: meetings.length > 0 },
        source: {
            ...SACKMANN_SOURCE,
            matchLog: fromLog,
        },
    };

    if (!matchupResponseIsEmpty(payload)) {
        await cache.setEdge(TTL.matchup, payload, MATCHUP_CACHE_VERSION, tour, lo, hi);
    }
    return payload;
}
