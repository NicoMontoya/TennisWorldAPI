// Scheduled fill for active tour events. One results call and one fixtures
// call store the draw, fixtures, results, and live-score board together.

import { cache } from './cache.js';
import { rapidAPI } from './apiClient.js';
import { TTL } from './config.js';
import { DRAWS_CACHE_RESOURCE } from './officialDraw.js';
import { readDraw, readFixtures, readTournaments, rememberDraw, rememberFixtures } from './d1Store.js';
import { withEffectiveStart } from './effectiveStart.js';
import { requireFeedTour } from './security.js';
import { fixtureTier } from './transforms/fixtureTier.js';
import { normalizeFixturesFeed } from './transforms/fixturesFeed.js';
import { GROUP_EVENTS, GROUP_LIVE } from './feedBudget.js';
import { drawFinalDone } from './drawBuild.js';
import { followUpState, markFollowUpDone, noteFinalStored } from './finalFollowUp.js';

const DAY_MS = 86_400_000;
const ROUND_NAME = {
    12: 'Final',
    10: 'Semi-finals',
    9: 'Quarter-finals',
    7: 'Round of 16',
    6: 'Round of 32',
    5: 'Round of 64',
    4: 'Round of 128',
    8: 'Round Robin',
    11: 'Bronze Play-off',
};

function calendarRows(cached) {
    const data = cached?.data;
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.data)) return data.data;
    return [];
}

function isTourEvent(item) {
    return fixtureTier({
        tournamentName: item?.name || item?.tournamentName,
        rankName: item?.tier || item?.rank?.name,
        rankId: item?.rankId ?? item?.rank?.id,
    }) === 'tour';
}

function eventBounds(item, calendarItem = item) {
    const start = Date.parse(item?.date || item?.startDate || '');
    const calendarStart = Date.parse(calendarItem?.date || calendarItem?.startDate || '');
    if (!Number.isFinite(start)) return null;
    const slam = /\bgrand slam\b|\baustralian open\b/i.test(`${item?.name || ''} ${item?.tier || ''}`);
    const endAnchor = Number.isFinite(calendarStart) ? Math.max(start, calendarStart) : start;
    return { start, end: endAnchor + (slam ? 14 : 8) * DAY_MS };
}

async function storedCalendar(env, tour, now) {
    const rows = [];
    try {
        const saved = await readTournaments(env, tour);
        if (saved?.rows) rows.push(...saved.rows);
    } catch { /* stored copy only */ }
    const year = now.getUTCFullYear();
    for (const y of [year - 1, year, year + 1]) {
        try {
            const cached = await cache.get(env, 'calendar-year', tour, String(y));
            rows.push(...calendarRows(cached));
        } catch { /* stored copy only */ }
    }
    return rows;
}

function drawHasFinal(payload) {
    const rounds = payload?.rounds;
    if (!Array.isArray(rounds)) return false;
    return rounds.some(round => /^final$/i.test(String(round?.round || ''))
        && (round.matches || []).some(match => match?.winner && !match?.synthetic));
}

function refreshKey(tour, tournamentKey) {
    return ['event-refresh', tour, tournamentKey];
}

async function lastRefreshAt(env, tour, tournamentKey) {
    try {
        const mark = await cache.get(env, ...refreshKey(tour, tournamentKey));
        const at = Date.parse(mark?.data?.at || '');
        return Number.isFinite(at) ? at : 0;
    } catch {
        return 0;
    }
}

async function markRefresh(env, tour, tournamentKey, now) {
    try {
        await cache.set(env, 36 * 60 * 60, { at: now.toISOString() }, ...refreshKey(tour, tournamentKey), { skipStale: true });
    } catch { /* scheduled marker is best-effort */ }
}

function shapeDraw(tour, tournamentKey, name, resultsData, fixturesData) {
    const completed = resultsData?.data?.singles || [];
    const upcoming = (fixturesData?.data || []).filter(row =>
        !row?.player1?.name?.includes('/') && !row?.player2?.name?.includes('/'),
    );
    const rounds = {};
    const add = (match, winner) => {
        const roundId = match.roundId;
        if (roundId == null || !ROUND_NAME[roundId]) return;
        if (!rounds[roundId]) {
            rounds[roundId] = { round: ROUND_NAME[roundId], order: roundId, matches: [] };
        }
        rounds[roundId].matches.push({
            matchKey: String(match.id || ''),
            player1Name: match.player1?.name || '',
            player1Key: String(match.player1Id || ''),
            player2Name: match.player2?.name || '',
            player2Key: String(match.player2Id || ''),
            winner,
            setScores: String(match.result || '').trim() ? String(match.result).trim().split(/\s+/) : [],
            round: ROUND_NAME[roundId],
            roundId,
            status: winner ? 'Finished' : 'Not Started',
            isLive: false,
            date: match.date || null,
            tournamentKey: String(tournamentKey),
            tournamentName: name,
            eventType: `${tour} Singles`,
        });
    };
    for (const match of completed) {
        const won = match.match_winner;
        add(match, won ? (won === match.player1Id ? 'player1' : 'player2') : null);
    }
    for (const match of upcoming) add(match, null);
    const list = Object.values(rounds);
    return {
        tournamentKey: String(tournamentKey),
        name: name || '',
        totalMatches: completed.length,
        rounds: list,
    };
}

export function boardFromPull(tour, event, resultsData, fixturesData, now) {
    const today = now.toISOString().slice(0, 10);
    const fixtures = normalizeFixturesFeed(fixturesData, {
        tour,
        tournamentKey: event.id,
        tournamentName: event.name,
    });
    const results = (resultsData?.data?.singles || []).map(match => ({
        matchKey: String(match.id || ''),
        tournamentKey: event.id,
        tournamentName: event.name,
        player1Name: match.player1?.name || '',
        player1Key: String(match.player1Id || ''),
        player2Name: match.player2?.name || '',
        player2Key: String(match.player2Id || ''),
        winner: match.match_winner ? String(match.match_winner) : '',
        setScores: String(match.result || '').trim() ? String(match.result).trim().split(/\s+/) : [],
        round: ROUND_NAME[match.roundId] || '',
        roundId: match.roundId,
        status: match.match_winner ? 'Finished' : 'Not Started',
        isLive: false,
        date: match.date ? String(match.date).slice(0, 10) : today,
        tour,
    }));
    const todayFixtures = fixtures.filter(row => !row.date || String(row.date).startsWith(today));
    const todayResults = results.filter(row => !row.date || String(row.date).startsWith(today));
    return { fixtures, board: [...todayFixtures, ...todayResults] };
}

function hasScheduledPlay(draw, fixtures, now) {
    if (!draw && !(fixtures || []).length) return true;
    const today = now.toISOString().slice(0, 10);
    const rows = fixtures || [];
    if (rows.some(row => !row?.winner && (!row?.date || String(row.date).slice(0, 10) >= today))) return true;
    const matches = (draw?.rounds || []).flatMap(round => round.matches || []);
    if (!matches.length) return true;
    return matches.some(match => !match?.winner && !match?.synthetic);
}

export async function listActiveTourEvents(env, now = new Date()) {
    const out = [];
    for (const tour of ['ATP', 'WTA']) {
        const seen = new Set();
        let fixtureRows = [];
        try {
            const savedFixtures = await readFixtures(env, { tour });
            if (savedFixtures?.rows) fixtureRows = savedFixtures.rows;
        } catch { /* stored fixtures only */ }
        for (const raw of await storedCalendar(env, tour, now)) {
            const item = withEffectiveStart(raw, fixtureRows);
            const id = item?.id ?? item?.tournamentKey;
            if (id == null || id === '' || seen.has(String(id))) continue;
            if (!isTourEvent(item)) continue;
            const bounds = eventBounds(item, raw);
            if (!bounds) continue;
            if (now.getTime() < bounds.start - DAY_MS || now.getTime() > bounds.end) continue;
            seen.add(String(id));
            out.push({
                tour,
                id: String(id),
                name: item.name || item.tournamentName || '',
            });
        }
    }
    return out;
}

async function storedFixtures(env, tour, tournamentKey) {
    try {
        const cached = await cache.get(env, 'fixtures5', tour, tournamentKey, '', '');
        if (Array.isArray(cached?.data)) return cached.data;
    } catch { /* stored copy only */ }
    return [];
}

export async function refreshActiveEvents(env, now = new Date(), { live = false } = {}) {
    const group = live ? GROUP_LIVE : GROUP_EVENTS;
    const callEnv = { ...env, UPSTREAM_CLASS: 'scheduled', UPSTREAM_GROUP: group, UPSTREAM_NOW: now };
    const events = await listActiveTourEvents(env, now);
    const seen = new Set(events.map(event => `${event.tour}:${event.id}`));
    for (const tour of ['ATP', 'WTA']) {
        for (const item of await storedCalendar(env, tour, now)) {
            const id = String(item?.id ?? item?.tournamentKey ?? '');
            if (!id || seen.has(`${tour}:${id}`) || !isTourEvent(item)) continue;
            const saved = await readDraw(env, tour, id);
            const follow = await followUpState(env, tour, id, saved?.payload, now);
            if (!follow.pending) continue;
            seen.add(`${tour}:${id}`);
            events.push({ tour, id, name: item.name || item.tournamentName || '' });
        }
    }
    const ranked = [];
    for (const event of events) {
        const saved = await readDraw(env, event.tour, event.id);
        const follow = await followUpState(env, event.tour, event.id, saved?.payload, now);
        if (saved?.payload && (drawHasFinal(saved.payload) || drawFinalDone(saved.payload.rounds)) && !follow.pending) continue;
        if (follow.pending && !follow.due) continue;
        const fixtures = await storedFixtures(env, event.tour, event.id);
        if (!follow.pending && !hasScheduledPlay(saved?.payload, fixtures, now)) continue;
        ranked.push({ ...event, followUp: !!(follow.pending && follow.due), waited: await lastRefreshAt(env, event.tour, event.id) });
    }
    ranked.sort((a, b) => a.waited - b.waited || a.tour.localeCompare(b.tour) || a.id.localeCompare(b.id));

    const refreshed = [];
    for (const event of ranked) {
        let resultsData;
        let fixturesData;
        try {
            const tour = requireFeedTour(event.tour);
            resultsData = await rapidAPI.tournamentResults(callEnv, tour, event.id);
            fixturesData = await rapidAPI.tournamentFixtures(callEnv, tour, event.id);
        } catch {
            break;
        }
        const draw = shapeDraw(event.tour, event.id, event.name, resultsData, fixturesData);
        const { fixtures, board } = boardFromPull(event.tour, event, resultsData, fixturesData, now);
        try { await rememberDraw(env, event.tour, event.id, draw); } catch { /* last-good is best-effort */ }
        await noteFinalStored(env, event.tour, event.id, draw, now);
        if (event.followUp) await markFollowUpDone(env, event.tour, event.id, now);
        try { await rememberFixtures(env, event.tour, fixtures); } catch { /* last-good is best-effort */ }
        const pulledAt = now.toISOString();
        try { await cache.set(env, TTL.fixtures, draw, DRAWS_CACHE_RESOURCE, event.id, event.tour, { fetchedAt: pulledAt }); } catch { /* cache is fail-soft */ }
        try { await cache.set(env, TTL.fixtures, fixtures, 'fixtures5', event.tour, event.id, '', '', { fetchedAt: pulledAt }); } catch { /* cache is fail-soft */ }
        try { await cache.set(env, TTL.fixtures, fixtures, 'fixtures5', event.tour, 'all', '', '', { fetchedAt: pulledAt }); } catch { /* cache is fail-soft */ }
        let fetchedAt = null;
        try {
            const previous = await cache.get(env, 'livescore3', event.tour, 'all');
            fetchedAt = previous?.fetchedAt || null;
        } catch { /* keep the previous feed time */ }
        const writeBoard = (parts) => (fetchedAt
            ? cache.set(env, TTL.livescoreSeen, board, ...parts, { fetchedAt })
            : cache.set(env, TTL.livescoreSeen, board, ...parts));
        try {
            await writeBoard(['livescore3', event.tour, 'all']);
        } catch { /* cache is fail-soft */ }
        try {
            await writeBoard(['livescore3', event.tour, event.id]);
        } catch { /* cache is fail-soft */ }
        await markRefresh(env, event.tour, event.id, now);
        refreshed.push({ tour: event.tour, id: event.id, calls: 2 });
    }
    return refreshed;
}

export function tourMatchesShouldBeOn(now = new Date()) {
    const hour = now.getUTCHours();
    return hour >= 6 && hour <= 22;
}
