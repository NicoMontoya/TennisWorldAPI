import { cache } from '../cache.js';
import { rapidAPI } from '../apiClient.js';
import { TTL } from '../config.js';
import { parseTour, parseTourForId, parseTournamentKey, requireFeedTour } from '../security.js';
import {
    applyFixtureOverlay,
    fixtureCompositeKey,
    normalizeFixturesFeed,
    tagWalkoverKind,
    walkoverKindOf,
    withTrustedStart,
} from '../transforms/fixturesFeed.js';
import { activeTourEvents, dedupeFixtures, fixtureTier, orderFixturesByTier, selectTourTarget } from '../transforms/fixtureTier.js';
import { readAsOf, tagAsOf } from '../asOf.js';
import { oldestFetchedAt, stampFetchedAt, takeFetchedAt } from '../fetchedAt.js';
import { DRAWS_CACHE_RESOURCE } from '../officialDraw.js';
import { readDraw, readFixtures, readTournaments, rememberFixtures, touchFixtureFreshness } from '../d1Store.js';
import { picksNow } from '../picksClock.js';
import { chosenCount, earlierSlotJobs, lastChosenSlot, readSlotJobs, slotWhen, writeSlotJobs } from '../slotJobs.js';
import { GROUP_SCHEDULE } from '../feedBudget.js';

// Two upstream calls, same as before. The first is a tournament-specific
// fixtures read only when a live tour event is already in a calendar copy
// younger than CALENDAR_TARGET_MAX_AGE_MS (D1 or the calendar-year cache;
// no calendar fetch). The remaining call is one page of the general feed.
// A stale copy, or no live tour event, keeps both calls on the general feed.
// Never a third page, and both calls still go through rapidFetch
// (claimCallSlot + hard stop).
const MAX_CALLS = 2;
const PAGE_SIZE = 100;
const CALENDAR_KEY = 'calendar-year';
const CALENDAR_TARGET_MAX_AGE_MS = 48 * 60 * 60 * 1000;

function httpError(status, message) {
    throw Object.assign(new Error(message), { status });
}

function parseDay(raw) {
    if (raw == null || String(raw).trim() === '') return undefined;
    const day = String(raw).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        httpError(400, 'Invalid date. Expected YYYY-MM-DD.');
    }
    return day;
}

function calendarItems(cached) {
    const data = cached?.data;
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.data)) return data.data;
    return [];
}

function calendarCopyFresh(iso, now) {
    const ms = Date.parse(iso || '');
    if (!Number.isFinite(ms)) return false;
    const age = now.getTime() - ms;
    return age >= -60_000 && age <= CALENDAR_TARGET_MAX_AGE_MS;
}

// Calendar rows already on hand, and only from a copy younger than 48h.
// Does not call RapidAPI. A missing timestamp is not fresh.
async function storedCalendarItems(env, tour, now, { anyAge = false } = {}) {
    const items = [];
    try {
        const saved = await readTournaments(env, tour);
        // The schedule refresh (anyAge) uses the stored D1 calendar whatever its age:
        // the calendar is refreshed once a week per tour, so it is older than 48 h on
        // most days, and dropping it hid events between rounds. activeTourEvents still
        // bounds events by start date and lookback and skips finished events.
        if (saved?.hadRows && (anyAge || calendarCopyFresh(saved.asOf, now))) items.push(...saved.rows);
    } catch { /* D1 miss is not a reason to fetch */ }

    const year = now.getUTCFullYear();
    for (const y of [year - 1, year, year + 1]) {
        const key = [CALENDAR_KEY, tour, String(y)];
        try {
            const cached = await cache.get(env, ...key);
            if (calendarCopyFresh(cached?.cachedAt, now)) items.push(...calendarItems(cached));
        } catch { /* cache miss */ }
        try {
            const stale = await cache.getStale(env, ...key);
            if (calendarCopyFresh(stale?.cachedAt, now)) items.push(...calendarItems(stale));
        } catch { /* no stale copy */ }
    }
    return items;
}

function rowInRange(row, { dateStart, dateStop }) {
    const date = row?.date || '';
    if (!date) return true;
    if (dateStart && date < dateStart) return false;
    if (dateStop && date > dateStop) return false;
    return true;
}

export async function pullFixtures(env, query) {
    const { tour, tournamentKey, dateStart, dateStop } = query;
    if (tournamentKey) {
        const raw = await rapidAPI.tournamentFixtures(env, requireFeedTour(tour), tournamentKey);
        return orderFixturesByTier(normalizeFixturesFeed(raw, query));
    }

    const parts = [];
    let calls = 0;
    const now = new Date();
    const target = selectTourTarget(await storedCalendarItems(env, tour, now), now, query);
    if (target && calls < MAX_CALLS) {
        calls += 1;
        const raw = await rapidAPI.tournamentFixtures(env, tour, target.id);
        const targeted = normalizeFixturesFeed(raw, {
            tour,
            tournamentKey: target.id,
            tournamentName: target.name,
        }).filter(row => rowInRange(row, query));
        parts.push(...targeted);
    }

    for (let pageNo = 1; calls < MAX_CALLS; pageNo++) {
        calls += 1;
        const json = await rapidAPI.fixturesFeed(env, tour, {
            dateStart, dateStop, pageNo, pageSize: PAGE_SIZE,
        });
        const page = Array.isArray(json?.data) ? json.data : [];
        parts.push(...normalizeFixturesFeed({ data: page }, { tour }));
        if (!page.length || json?.hasNextPage === false || page.length < PAGE_SIZE) break;
    }

    return orderFixturesByTier(dedupeFixtures(parts));
}

// GET /api/fixtures?tour=ATP|WTA&dateStart=YYYY-MM-DD&dateStop=YYYY-MM-DD&tournamentKey=123
// RapidAPI list rows are `{ id, date, roundId, tournament, player1, player2 }`.
// Mapping them with the api-tennis event_key normalizer yields blank keys.
export async function handleFixtures(request, env) {
    const { searchParams } = new URL(request.url);
    const tournamentKey = parseTournamentKey(searchParams.get('tournamentKey'));
    const tour = tournamentKey ? parseTourForId(searchParams.get('tour')) : parseTour(searchParams.get('tour'));
    const dateStart = parseDay(searchParams.get('dateStart'));
    const dateStop = parseDay(searchParams.get('dateStop'));

    // fixtures5: rows carry `tier` and tour events are requested before the
    // general feed, so a fixtures4 entry is the previous order.
    const cacheKey = ['fixtures5', tour, tournamentKey || 'all', dateStart || '', dateStop || ''];
    const query = { tour, tournamentKey, dateStart, dateStop };

    // Repeat views within a minute skip KV. The body is the public merge only.
    const edged = await readMergedEdge(query);
    if (edged) return edged;

    let cached = null;
    try {
        cached = await cache.get(env, ...cacheKey);
    } catch {
        cached = null;
    }
    if (cached && Array.isArray(cached.data)) {
        const live = cached.data.filter(row => row?.matchKey);
        if (live.length) return deliverFixtures(env, query, live);
        // Short-TTL empty. Do not pay for another pull until it expires,
        // and do not hide D1 last-good behind that [].
        if (cached.data.length === 0) return deliverFixtures(env, query, await serveStoredFixtures(env, cacheKey, query));
    }

    if (env?.PUBLIC_READ) {
        return deliverFixtures(env, query, await serveStoredFixtures(env, cacheKey, query));
    }

    try {
        const data = await pullFixtures(env, query);
        const live = data.filter(row => row?.matchKey);
        if (!live.length) {
            // Cache the miss briefly. skipStale keeps a previous no-expiry
            // backup; rememberFixtures must not replace saved rows with [].
            try {
                await cache.set(env, TTL.fixturesEmpty, [], ...cacheKey, { skipStale: true });
            } catch { /* cache is fail-soft */ }
            return deliverFixtures(env, query, await serveStoredFixtures(env, cacheKey, query));
        }
        try { await rememberFixtures(env, tour, live); } catch { /* last-good is best-effort */ }
        // Store the schedule only. Status is overlaid on the way out so a
        // 24h fixtures entry cannot freeze a live score or its statusAsOf.
        try { await cache.set(env, TTL.fixtures, live, ...cacheKey); } catch { /* cache is fail-soft */ }
        return deliverFixtures(env, query, live);
    } catch {
        return deliverFixtures(env, query, await serveStoredFixtures(env, cacheKey, query));
    }
}

async function serveStoredFixtures(env, cacheKey, query) {
    const today = new Date().toISOString().slice(0, 10);
    const saved = await readFixtures(env, {
        ...query,
        upcomingFrom: query.dateStart || query.dateStop || query.tournamentKey ? undefined : today,
    });
    if (saved?.hadRows) return tagAsOf(orderFixturesByTier(saved.rows), saved.asOf);

    try {
        const stale = await cache.getStale(env, ...cacheKey);
        const rows = Array.isArray(stale?.data) ? stale.data.filter(row => row?.matchKey) : [];
        if (rows.length) return tagAsOf(orderFixturesByTier(rows), stale.cachedAt || stale.fetchedAt);
    } catch { /* KV miss is an empty board */ }

    return [];
}

const PROGRESSED = new Set(['Delayed', 'Live', 'Finished', 'Walkover', 'Cancelled']);
const statusMemory = new Map();

export function resetFixtureStatusMemoryForTests() {
    statusMemory.clear();
}

function stickyId(tour, row) {
    const matchKey = row?.matchKey == null || row.matchKey === '' ? '' : String(row.matchKey);
    if (!matchKey) return '';
    return `${tour}:${matchKey}:${fixtureCompositeKey(row)}`;
}

function priorStatuses(tour, rows) {
    const out = [];
    for (const row of rows || []) {
        const saved = statusMemory.get(stickyId(tour, row));
        if (saved) out.push(saved);
    }
    return out;
}

function rememberStatuses(tour, rows) {
    for (const row of rows || []) {
        const id = stickyId(tour, row);
        if (!id) continue;
        if (!PROGRESSED.has(row?.status)) {
            statusMemory.delete(id);
            continue;
        }
        const saved = {
            matchKey: row.matchKey,
            player1Key: row.player1Key,
            player2Key: row.player2Key,
            tournamentKey: row.tournamentKey,
            roundId: row.roundId,
            status: row.status,
            isLive: row.status === 'Live',
            setScores: Array.isArray(row.setScores) ? row.setScores.slice() : [],
            winner: typeof row.winner === 'string' ? row.winner : '',
            currentGame: row.currentGame ?? null,
        };
        withTrustedStart(saved, row.startsAtUtc);
        tagWalkoverKind(saved, walkoverKindOf(row));
        statusMemory.set(id, saved);
    }
}

function envelopeTime(envelope) {
    if (!envelope || typeof envelope !== 'object') return '';
    for (const key of ['fetchedAt', 'cachedAt']) {
        const value = envelope[key];
        if (typeof value !== 'string' || !value) continue;
        const ms = Date.parse(value);
        if (!Number.isFinite(ms) || ms <= 0) continue;
        return new Date(ms).toISOString();
    }
    return '';
}

function livescoreRows(envelope) {
    const data = envelope?.data;
    if (!Array.isArray(data)) return [];
    return data.filter(row => row && typeof row === 'object');
}

export function cacheRowFinal(row) {
    const status = String(row?.status || '');
    return status === 'Finished' || status === 'Retired' || status === 'Walkover' || status === 'Cancelled';
}

function d1RowFinal(row) {
    const status = String(row?.status || '');
    if (status === 'Cancelled') return true;
    if (status === 'Retired') return Boolean(row?.winner);
    if (status === 'Finished') {
        return Boolean(row?.winner) && Array.isArray(row?.setScores) && row.setScores.length > 0;
    }
    return false;
}

function cacheRowOpen(row) {
    const status = String(row?.status || '');
    return status === 'Not Started' || status === 'Live' || status === 'Delayed';
}

export function d1MayReplace(cached, d1Row, d1At) {
    if (!cached) return true;
    if (cached.final || !cacheRowOpen(cached.row)) return false;
    if (!d1RowFinal(d1Row)) return false;
    const cacheAt = cached.at || '';
    const storedAt = typeof d1At === 'string' ? d1At : '';
    if (!cacheAt || !storedAt) return false;
    return storedAt > cacheAt;
}

function drawRows(envelope, tournamentKey) {
    const rounds = envelope?.data?.rounds;
    if (!Array.isArray(rounds)) return [];
    const out = [];
    for (const round of rounds) {
        const matches = round?.matches;
        if (!Array.isArray(matches)) continue;
        for (const match of matches) {
            if (!match || typeof match !== 'object' || match.synthetic) continue;
            out.push(match.tournamentKey ? match : { ...match, tournamentKey });
        }
    }
    return out;
}

export const MAX_FIXTURE_DRAW_READS = 5;
export const FIXTURE_OVERLAY_EDGE_TTL = 60;

function isTourRow(row) {
    if (row?.tier === 'tour') return true;
    if (row?.tier === 'challenger' || row?.tier === 'itf') return false;
    return fixtureTier({
        tournamentName: row?.tournamentName,
        eventType: row?.eventType,
    }) === 'tour';
}

// Requested tournamentKey first, then tour-tier events already on the page.
// Hard stop at 5 so an unauthenticated fixtures view cannot fan out draws.
function drawTournamentIds(query, rows) {
    const ids = [];
    const seen = new Set();
    const add = (value) => {
        if (value == null || value === '' || ids.length >= MAX_FIXTURE_DRAW_READS) return;
        const id = String(value);
        if (seen.has(id)) return;
        seen.add(id);
        ids.push(id);
    };
    add(query?.tournamentKey);
    for (const row of rows || []) {
        if (!isTourRow(row)) continue;
        add(row.tournamentKey);
    }
    return ids;
}

function overlayEdgeParts(query) {
    return [
        'fixtures-overlay',
        query.tour,
        query.tournamentKey || 'all',
        query.dateStart || '',
        query.dateStop || '',
    ];
}

async function readMergedEdge(query) {
    try {
        const hit = await cache.getEdge(...overlayEdgeParts(query));
        const data = hit?.data;
        if (Array.isArray(data)) return stampFetchedAt(data, hit?.fetchedAt);
        if (data && Array.isArray(data.rows)) {
            if (typeof data.asOf === 'string' && data.asOf) tagAsOf(data.rows, data.asOf);
            return stampFetchedAt(data.rows, data.fetchedAt || hit?.fetchedAt);
        }
    } catch { /* edge miss is not an error */ }
    return null;
}

async function writeMergedEdge(query, rows, asOf) {
    if (!Array.isArray(rows)) return;
    // JSON clone drops symbols and anything that is not public data.
    let value;
    try {
        value = JSON.parse(JSON.stringify(rows));
    } catch {
        return;
    }
    if (!Array.isArray(value)) return;
    const fetchedAt = takeFetchedAt(rows);
    const stored = { rows: value, asOf: asOf || undefined, fetchedAt: fetchedAt || undefined };
    try {
        await cache.setEdge(FIXTURE_OVERLAY_EDGE_TTL, stored, ...overlayEdgeParts(query));
    } catch { /* edge put is already fail-soft */ }
}

async function readCache(env, parts) {
    try {
        return await cache.get(env, ...parts);
    } catch {
        return null;
    }
}

// Plain cache/KV reads. Never calls handleLivescore or any RapidAPI path,
// so a cache miss cannot spend an upstream call.
async function loadCachedOverlay(env, query, rows) {
    const tour = query.tour;
    const overlays = [];
    let statusAsOf = '';
    const fetchedAts = [];
    const take = (envelope, list) => {
        if (!list.length) return;
        overlays.push(...list);
        const time = envelopeTime(envelope);
        if (time > statusAsOf) statusAsOf = time;
        if (typeof envelope?.fetchedAt === 'string') fetchedAts.push(envelope.fetchedAt);
    };

    const boards = [
        ['livescore3', tour, 'all'],
        ['livescore3', tour, 'all', 'last'],
    ];
    if (query.tournamentKey) {
        const tid = String(query.tournamentKey);
        boards.push(
            ['livescore3', tour, tid],
            ['livescore3', tour, tid, 'last'],
        );
    }
    const cachedAtByMatch = new Map();
    const noteCached = (envelope, list) => {
        const at = typeof envelope?.fetchedAt === 'string' ? envelope.fetchedAt : '';
        for (const row of list) {
            const key = String(row?.matchKey || '');
            if (!key) continue;
            const prev = cachedAtByMatch.get(key);
            if (!prev || cacheRowFinal(row) || (!prev.final && at > prev.at)) {
                cachedAtByMatch.set(key, { final: cacheRowFinal(row) || Boolean(prev?.final), at: prev?.final ? prev.at : at, row });
            }
        }
    };
    for (const parts of boards) {
        const envelope = await readCache(env, parts);
        const list = livescoreRows(envelope);
        take(envelope, list);
        noteCached(envelope, list);
    }
    for (const tid of drawTournamentIds(query, rows)) {
        const envelope = await readCache(env, [DRAWS_CACHE_RESOURCE, tid, tour]);
        const cachedRows = drawRows(envelope, tid);
        take(envelope, cachedRows);
        noteCached(envelope, cachedRows);
        try {
            const saved = await readDraw(env, tour, tid);
            if (saved?.payload) {
                const fill = drawRows({ data: saved.payload }, tid)
                    .filter(row => d1MayReplace(cachedAtByMatch.get(String(row.matchKey || '')), row, saved.asOf));
                take({ fetchedAt: saved.asOf }, fill);
            }
        } catch { /* stored copy only */ }
    }
    return { overlays, statusAsOf, fetchedAts };
}

// Cache-only board for picks. Does not read or write statusMemory: that map
// dies with the isolate, so a lock or a grade must not depend on it.
export async function readFixtureBoard(env, query, rows, now = new Date()) {
    if (!Array.isArray(rows) || rows.length === 0) {
        return { rows: Array.isArray(rows) ? rows : [], overlays: [] };
    }
    const { overlays, statusAsOf } = await loadCachedOverlay(env, query, rows);
    const when = now instanceof Date ? now : new Date(now);
    const merged = applyFixtureOverlay(rows, overlays, {
        now: when,
        statusAsOf: overlays.length ? statusAsOf : '',
    });
    return { rows: merged, overlays };
}

async function overlayFromCache(env, query, rows) {
    if (!Array.isArray(rows) || rows.length === 0) return Array.isArray(rows) ? rows : [];
    const loaded = await loadCachedOverlay(env, query, rows);
    const { overlays, statusAsOf } = loaded;
    overlayFromCache.fetchedAts = loaded.fetchedAts || [];
    const hadCache = overlays.length > 0;
    const prior = hadCache ? priorStatuses(query.tour, rows) : [];
    const merged = applyFixtureOverlay(rows, prior.concat(overlays), {
        now: new Date(),
        statusAsOf: hadCache ? statusAsOf : '',
    });
    if (hadCache) rememberStatuses(query.tour, merged);
    return merged;
}

async function deliverFixtures(env, query, rows) {
    const asOf = readAsOf(rows);
    let next = rows;
    try {
        next = await overlayFromCache(env, query, rows);
    } catch {
        next = Array.isArray(rows) ? applyFixtureOverlay(rows, [], { statusAsOf: '' }) : [];
    }
    if (asOf) tagAsOf(next, asOf);
    const fetchedAts = [...(overlayFromCache.fetchedAts || [])];
    overlayFromCache.fetchedAts = [];
    try {
        const cached = await cache.get(env, 'fixtures5', query.tour, query.tournamentKey || 'all', query.dateStart || '', query.dateStop || '');
        if (cached?.fetchedAt) fetchedAts.push(cached.fetchedAt);
    } catch { /* header stays omitted */ }
    const stamped = stampFetchedAt(next, oldestFetchedAt(fetchedAts));
    await writeMergedEdge(query, stamped, asOf);
    return stamped;
}

export const REFRESH_CALLS = 4;
export const REFRESH_CALLS_BUSY = 6;
const REFRESH_AHEAD_DAYS = 2;

async function eventsToRefresh(env, tour, now) {
    const nowMs = now.getTime();
    const items = await storedCalendarItems(env, tour, now, { anyAge: true });
    const events = new Map(activeTourEvents(items, now, REFRESH_AHEAD_DAYS)
        .map(event => [event.id, { ...event, tour, nextMs: Infinity }]));
    let saved = null;
    try { saved = await readFixtures(env, { tour }); } catch { saved = null; }
    for (const row of saved?.rows || []) {
        const id = String(row?.tournamentKey || '');
        const at = Date.parse(row?.startsAtUtc || '');
        if (!/^\d{1,20}$/.test(id) || !isTourRow(row) || !Number.isFinite(at)) continue;
        if (at < nowMs || at > nowMs + (REFRESH_AHEAD_DAYS + 1) * 86_400_000) continue;
        const event = events.get(id) || { id, name: row.tournamentName || '', tour, startMs: at, nextMs: Infinity };
        event.nextMs = Math.min(event.nextMs, at);
        events.set(id, event);
    }
    return { events: [...events.values()], hasCalendar: items.length > 0 };
}

function persistableJob(job) {
    if (job?.general) return { tour: job.tour, general: true };
    return { tour: job.tour, id: String(job.id), name: job.name || '' };
}

export async function refreshFixturesSchedule(env, tours = ['ATP', 'WTA'], now = new Date(picksNow())) {
    const slot = slotWhen(env, now);
    const held = await readSlotJobs(env, GROUP_SCHEDULE, slot);
    let jobs;
    if (Array.isArray(held?.jobs)) {
        jobs = held.jobs;
    } else {
        const found = {};
        for (const tour of tours) found[tour] = await eventsToRefresh(env, tour, slot);
        const nowMs = slot.getTime();
        const blind = tours.filter(tour => !found[tour].hasCalendar && !found[tour].events.length);
        // Events starting within the next 24 h count as active, so the day before a busy
        // week the refresh already gets 6 calls a run. It drops back to 4 on its own.
        const running = tours.flatMap(tour => found[tour].events).filter(event => event.startMs <= nowMs + 86_400_000
            && (Number.isFinite(event.nextMs) || nowMs - event.startMs < 7 * 86_400_000));
        const max = running.length + blind.length > REFRESH_CALLS ? REFRESH_CALLS_BUSY : REFRESH_CALLS;
        const order = event => (Number.isFinite(event.nextMs) ? event.nextMs
            : nowMs + (event.startMs > nowMs - 2 * 86_400_000 ? 4 : 5) * 86_400_000);
        const startOf = event => (Number.isFinite(event.startMs) ? event.startMs : Number.MAX_SAFE_INTEGER);
        // Slot selection uses stored start times, the numeric tournament key,
        // and which events earlier slots already chose. fetchedAt is left out
        // so a re-fire cannot pick a different set after the first fire
        // updates freshness.
        const earlier = await earlierSlotJobs(env, GROUP_SCHEDULE, slot);
        const chosenAt = event => lastChosenSlot(earlier, event.tour, event.id);
        const chosenTimes = event => chosenCount(earlier, event.tour, event.id);
        // A full tie at 00:00 alternates the first tour by UTC date so ATP
        // is not always first. Other slot times keep ATP, then WTA.
        const tieTour = slot.getUTCHours() === 0 && slot.getUTCMinutes() === 0 && slot.getUTCDate() % 2 === 1 ? 'WTA' : 'ATP';
        const keyCmp = (x, y) => {
            if (x.tour !== y.tour) return x.tour === tieTour ? -1 : 1;
            return Number(x.id) - Number(y.id);
        };
        const rotateCmp = (x, y) => chosenTimes(x) - chosenTimes(y) || chosenAt(x).localeCompare(chosenAt(y));
        const events = tours.flatMap(tour => found[tour].events);
        const unstored = events.filter(event => !Number.isFinite(event.nextMs))
            .sort((x, y) => rotateCmp(x, y) || startOf(x) - startOf(y) || keyCmp(x, y));
        const stored = events.filter(event => Number.isFinite(event.nextMs))
            .sort((x, y) => rotateCmp(x, y) || order(x) - order(y) || keyCmp(x, y));
        // Reserve half the slots for events with no stored upcoming match (3 busy,
        // 2 otherwise), in start order. Take more only when needed so that none of
        // them waits beyond the next run. Then refresh stored schedules, preferring
        // events chosen least recently today.
        const available = Math.max(0, max - blind.length);
        const share = Math.ceil(available / 2);
        const reserve = Math.min(available, unstored.length, Math.max(share, unstored.length - share));
        const live = [...unstored.slice(0, reserve), ...stored, ...unstored.slice(reserve)];
        jobs = [
            ...blind.map(tour => ({ tour, general: true })),
            ...live,
            ...tours.filter(tour => !blind.includes(tour)).map(tour => ({ tour, general: true })),
        ].slice(0, max).map(persistableJob);
        await writeSlotJobs(env, GROUP_SCHEDULE, slot, { jobs, cap: jobs.length });
    }

    // A re-fire of this slot may not spend more schedule calls than this
    // run's job list, even if a later selection would differ.
    const slotCap = Number.isFinite(Number(held?.cap)) ? Number(held.cap) : jobs.length;
    if (env && typeof env === 'object') env.UPSTREAM_SLOT_CAP = { group: GROUP_SCHEDULE, cap: slotCap };

    const results = [];
    const rows = Object.fromEntries(tours.map(tour => [tour, []]));
    const general = new Set();
    for (const job of jobs) {
        const label = `fixtures:${job.tour}:${job.general ? 'page' : job.id}`;
        try {
            const part = job.general
                ? normalizeFixturesFeed({ data: (await rapidAPI.fixturesFeed(env, job.tour, { pageNo: 1, pageSize: PAGE_SIZE }))?.data || [] }, { tour: job.tour })
                : normalizeFixturesFeed(await rapidAPI.tournamentFixtures(env, job.tour, job.id), {
                    tour: job.tour, tournamentKey: job.id, tournamentName: job.name,
                });
            const good = orderFixturesByTier(part).filter(row => row?.matchKey);
            if (job.general) general.add(job.tour);
            rows[job.tour].push(...good);
            results.push(`${label}:ok:${good.length}`);
        } catch (e) {
            results.push(`${label}:err:${e.message}`);
            // A duplicate fire of this slot stops here. Later jobs stay with
            // the fire that already claimed the earlier requests.
            if (e?.heldMarker) break;
        }
    }
    for (const tour of tours) {
        const fresh = orderFixturesByTier(dedupeFixtures(rows[tour]));
        if (!fresh.length) continue;
        try { await rememberFixtures(env, tour, fresh); } catch { /* last-good is best-effort */ }
        try {
            await touchFixtureFreshness(env, tour, fresh.map(row => row.matchKey));
        } catch { /* freshness stamp is best-effort */ }
        if (general.has(tour)) {
            try { await cache.set(env, TTL.fixtures, fresh, 'fixtures5', tour, 'all', '', ''); } catch { /* cache is fail-soft */ }
        }
    }
    return results;
}
