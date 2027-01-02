// ===================================
// TennisWorld API — Cloudflare Worker
// ===================================
// Entry point. Handles routing, CORS, and error formatting.
// All business logic lives in src/routes/*.

import { handleStandings, refreshStandings } from './routes/standings.js';
import { handlePlayerStats }      from './routes/playerStats.js';
import { handleLivescore, recallLivescoreFetchedAt } from './routes/livescore.js';
import { handleFixtures, refreshFixturesSchedule } from './routes/fixtures.js';
import { handlePlayer }           from './routes/players.js';
import { handleH2H }              from './routes/h2h.js';
import { handleMatchup, matchupResponseIsEmpty, MATCHUP_HTTP_CACHE } from './routes/matchup.js';
import { handleTournaments }      from './routes/tournaments.js';
import { handleHub }              from './routes/hub.js';
import { handleDraws }            from './routes/draws.js';
import { handleCalendar }         from './routes/calendar.js';
import { handlePlayerHistory }     from './routes/playerHistory.js';
import { handleVintageRoster, handlePlayerVintage, handleImportVintage } from './routes/vintage.js';
import { handleVintageRankByAge, handleImportVintageRankByAge } from './routes/vintageRankByAge.js';
import { handlePlayerRankHistory, seedRankSnapshots } from './routes/playerRankHistory.js';
import { getCalendarYear } from './calendarYear.js';
import { warmWeekDraws } from './cronDraws.js';
import { activeGroupCap, GROUP_EVENTS as EVENTS_GROUP } from './feedBudget.js';
import { cache } from './cache.js';
import { refreshLiveScores } from './liveRefresh.js';
import { runScheduledRefresh, resetCronDay, RANK_SEED_UTC_HOUR as SCHEDULED_RANK_SEED_UTC_HOUR } from './cronSchedule.js';
import { FEED_LIMITS, GROUP_EVENTS, GROUP_LIVE, GROUP_RANKINGS, GROUP_SCHEDULE } from './feedBudget.js';
import { isQuotaStop } from './quotaStop.js';
import { LIVESCORE_FETCHED_AT_UNKNOWN, normalizeFetchedAt, takeFetchedAt } from './fetchedAt.js';
import { readAsOf } from './asOf.js';
import { PLAYER_ID_RE } from './matchupStats.js';
import { publicErrorMessage } from './publicError.js';
import { handleBackfillRankings, handleClearRankHistory, handleImportRankHistory, handleImportMatches } from './routes/adminBackfill.js';
import { handleBackfillLastGood } from './routes/adminLastGood.js';
import { handleImportMatchup } from './routes/matchupImport.js';
import { handleImportOfficialDraw } from './routes/officialDrawAdmin.js';
import { handleRankingsHistory, handleImportRankingsHistory } from './routes/rankingsHistory.js';
import { handleSurfaceForm } from './routes/surfaceForm.js';
import {
    handleRegister, handleLogin, handleLogout, handleRedeem, handleMe,
    handleUpdateProfile, handleChangePassword, handleAdminRevokeMember,
    assertMember, isMemberRoute, takeSetCookies,
} from './routes/auth.js';
import { handleCreateInvite, handleRevokeInvite, handleListInvites } from './routes/invites.js';
import { handleFavorites, handleFavoritesToggle }              from './routes/favorites.js';
import { handlePicksOpen, handlePicksSave, handlePicksMine, handleLeaderboard } from './routes/picks.js';
import { handlePredict }      from './routes/predict.js';
import { guardPublicGet, isEmptyPublicPayload } from './publicGetGuard.js';
import { UPSTREAM_PUBLIC, UPSTREAM_RESULTS, UPSTREAM_SCHEDULED, visitorChoseIdOrDate, withPublicRead, withScheduleSlot, withUpstreamClass } from './upstreamClass.js';
import { handleBracketSave, handleBracketMine, handleBracketLeaders, handleBracketPublic } from './routes/userBrackets.js';

// ── Route table (GET) ─────────────────────────────────────────────────────────
const GET_ROUTES = {
    '/api/standings':         handleStandings,
    '/api/player-stats':      handlePlayerStats,
    '/api/livescore':         handleLivescore,
    '/api/fixtures':          handleFixtures,
    '/api/players':           handlePlayer,
    '/api/h2h':               handleH2H,
    '/api/matchup':           handleMatchup,
    '/api/tournaments':       handleTournaments,
    '/api/hub':               handleHub,
    '/api/draws':             handleDraws,
    '/api/predict':           handlePredict,
    '/api/calendar':          handleCalendar,
    '/api/player-history':         handlePlayerHistory,
    '/api/vintage-roster':         handleVintageRoster,
    '/api/player-vintage':         handlePlayerVintage,
    '/api/vintage-rank-by-age':    handleVintageRankByAge,
    '/api/player-ranking-history':      handlePlayerRankHistory,
    '/api/rankings-history':            handleRankingsHistory,
    '/api/rankings/surface-form':       handleSurfaceForm,
    '/api/auth/me':           handleMe,
    '/api/favorites':         handleFavorites,
    '/api/bracket/mine':      handleBracketMine,
    '/api/bracket/leaders':   handleBracketLeaders,
    '/api/bracket/public':    handleBracketPublic,
    '/api/picks/open':        handlePicksOpen,
    '/api/picks/mine':        handlePicksMine,
    '/api/leaderboard':       handleLeaderboard,
};

// ── Route table (POST) ────────────────────────────────────────────────────────
const POST_ROUTES = {
    '/api/auth/register':         handleRegister,
    '/api/auth/login':            handleLogin,
    '/api/auth/logout':           handleLogout,
    '/api/auth/redeem':           handleRedeem,
    '/api/auth/update-profile':   handleUpdateProfile,
    '/api/auth/change-password':  handleChangePassword,
    '/api/admin/invites':         handleCreateInvite,
    '/api/admin/invites/revoke':  handleRevokeInvite,
    '/api/admin/invites/list':    handleListInvites,
    '/api/admin/members/revoke':  handleAdminRevokeMember,
    '/api/favorites/toggle':          handleFavoritesToggle,
    '/api/picks':                     handlePicksSave,
    '/api/bracket/save':              handleBracketSave,
    '/api/admin/import-rank-history': handleImportRankHistory,
    '/api/admin/import-rankings-history': handleImportRankingsHistory,
    '/api/admin/import-vintage':          handleImportVintage,
    '/api/admin/import-vintage-rank-by-age': handleImportVintageRankByAge,
    '/api/admin/import-matches':          handleImportMatches,
    '/api/admin/import-official-draw':    handleImportOfficialDraw,
    '/api/admin/backfill-rankings':       handleBackfillRankings,
    '/api/admin/clear-rank-history':      handleClearRankHistory,
    '/api/admin/backfill-last-good':      handleBackfillLastGood,
    '/api/admin/import-matchup':          handleImportMatchup,
};

// Sprint 1 shell. The client router treats `/` as Today and `/rankings` as
// the mobile rankings screen. There is no mobile /scores screen; that URL
// stays the old scores page. The desktop pages live under /classic.
const SPRINT1_PATHS = new Set(['/', '/today', '/schedule', '/picks', '/rankings', '/me']);

// Fixed redirect targets only. Never concatenate the request path or query.
const CLASSIC_REDIRECTS = new Map([
    ['/classic', '/index.html'],
    ['/classic/scores', '/scores.html'],
    ['/classic/rankings', '/rankings.html'],
]);
const CLASSIC_LOCATIONS = new Set(['/index.html', '/scores.html', '/rankings.html']);

export function classicRedirectTarget(pathname) {
    if (typeof pathname !== 'string' || pathname.includes('//')) return null;
    const bare = pathname.length > 1 && pathname.endsWith('/')
        ? pathname.slice(0, -1)
        : pathname;
    const target = CLASSIC_REDIRECTS.get(bare);
    if (!CLASSIC_LOCATIONS.has(target)) return null;
    return target;
}

function classicRedirectResponse(target) {
    if (!CLASSIC_LOCATIONS.has(target)) {
        return jsonResponse({ error: 'Not found' }, 404, null, null);
    }
    return new Response(null, {
        status: 302,
        headers: {
            Location: target,
            'Cache-Control': 'no-store',
            'X-Robots-Tag': ROBOTS_TAG,
        },
    });
}

export function sprint1ShellPath(pathname) {
    if (typeof pathname !== 'string' || pathname.includes('//')) return null;
    const bare = pathname.length > 1 && pathname.endsWith('/')
        ? pathname.slice(0, -1)
        : pathname;
    return SPRINT1_PATHS.has(bare) ? bare : null;
}

// Player and tournament pages. New links are /p/{tour}/{id} and /t/{tour}/{id}
// with tour atp or wta, compared in lowercase, and a digits-only id. Legacy
// /p/{digits} and /t/{digits} still serve the shell so already-shared links
// keep working.
// 'invalid' is a /p or /t path that failed the check; the 404 must not echo
// the request. null is some other path. Check this before any storage read.
const ENTITY_TOURS = new Set(['atp', 'wta']);
const PLAYER_PAGE_ID_RE = /^\d{1,10}$/;
const TOURNAMENT_PAGE_ID_RE = /^\d{1,20}$/;

function entityIdOk(kind, id) {
    if (typeof id !== 'string') return false;
    return kind === 'p' ? PLAYER_PAGE_ID_RE.test(id) : TOURNAMENT_PAGE_ID_RE.test(id);
}

function entityPathUnsafe(pathname) {
    if (pathname.includes('//') || pathname.includes('\\') || pathname.includes('..')) return true;
    if (pathname.includes('%')) return true;
    for (let i = 0; i < pathname.length; i += 1) {
        const code = pathname.charCodeAt(i);
        if (code < 32 || code === 127) return true;
    }
    return false;
}

export function entityShellPath(pathname) {
    if (typeof pathname !== 'string') return null;
    if (pathname !== '/p' && pathname !== '/t'
        && !pathname.startsWith('/p/') && !pathname.startsWith('/t/')) {
        return null;
    }
    if (entityPathUnsafe(pathname)) return 'invalid';
    let bare = pathname;
    if (bare.length > 1 && bare.endsWith('/')) bare = bare.slice(0, -1);
    const parts = bare.split('/');
    if (parts.length === 3 && (parts[1] === 'p' || parts[1] === 't') && entityIdOk(parts[1], parts[2])) {
        return 'shell';
    }
    if (parts.length === 4
        && (parts[1] === 'p' || parts[1] === 't')
        && ENTITY_TOURS.has(String(parts[2] || '').toLowerCase())
        && entityIdOk(parts[1], parts[3])) {
        return 'shell';
    }
    return 'invalid';
}

const ENTITY_NOT_FOUND_HTML = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not found</title></head><body><p>This page is not available.</p><p><a href="/today">Today</a></p></body></html>';

function entityNotFoundResponse() {
    return new Response(ENTITY_NOT_FOUND_HTML, {
        status: 404,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Robots-Tag': ROBOTS_TAG,
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
        },
    });
}

const MATCHUP_NUMERIC_ID_RE = /^\d{1,10}$/;
const MATCHUP_PAGE_TOURS = new Set(['atp', 'wta']);

export function matchupPagePath(tour, idA, idB) {
    const left = String(idA);
    const right = String(idB);
    const leftFirst = Number(left) < Number(right) || (Number(left) === Number(right) && left <= right);
    const [lo, hi] = leftFirst ? [left, right] : [right, left];
    return `/matchup/${String(tour).toLowerCase()}/${lo}-${hi}`;
}

// Direct /matchup/{idA}-{idB} and /matchup/{atp|wta}/{idA}-{idB}.
// Old links keep serving the shell. New links accept only atp or wta plus
// numeric ids, lower id first. A swapped or uppercase new link redirects to
// that canonical path. Invalid segments are not echoed.
export function matchupShellPath(pathname) {
    if (typeof pathname !== 'string' || !pathname.startsWith('/matchup/')) return null;
    if (pathname.includes('//')) return { kind: 'invalid' };
    let bare = pathname;
    const trailing = bare.length > 1 && bare.endsWith('/');
    if (trailing) bare = bare.slice(0, -1);
    const rest = bare.slice('/matchup/'.length);
    if (!rest) return { kind: 'invalid' };
    const parts = rest.split('/');
    if (parts.length === 2) {
        const tourRaw = parts[0];
        const tour = tourRaw.toLowerCase();
        if (!MATCHUP_PAGE_TOURS.has(tour)) return { kind: 'invalid' };
        const ids = parts[1].split('-');
        if (ids.length !== 2 || !MATCHUP_NUMERIC_ID_RE.test(ids[0]) || !MATCHUP_NUMERIC_ID_RE.test(ids[1])
            || ids[0] === ids[1]) {
            return { kind: 'invalid' };
        }
        const location = matchupPagePath(tour, ids[0], ids[1]);
        if (trailing || tourRaw !== tour || pathname.replace(/\/$/, '') !== location) {
            return { kind: 'redirect', location };
        }
        return { kind: 'shell' };
    }
    if (parts.length !== 1) return { kind: 'invalid' };
    const ids = parts[0].split('-');
    if (ids.length !== 2 || !PLAYER_ID_RE.test(ids[0]) || !PLAYER_ID_RE.test(ids[1])) {
        return { kind: 'invalid' };
    }
    return { kind: 'shell' };
}

function matchupNotFoundPage() {
    const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Matchup</title></head><body><p>We couldn\'t find this matchup.</p><p><a href="/rankings">See rankings</a></p></body></html>';
    return new Response(html, {
        status: 404,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Robots-Tag': ROBOTS_TAG,
        },
    });
}

function matchupRedirectResponse(location) {
    if (typeof location !== 'string' || !/^\/matchup\/(?:atp|wta)\/\d{1,10}-\d{1,10}$/.test(location)) {
        return matchupNotFoundPage();
    }
    return new Response(null, {
        status: 302,
        headers: {
            Location: location,
            'Cache-Control': 'no-store',
            'X-Robots-Tag': ROBOTS_TAG,
        },
    });
}

// Session, invite, and per-user payloads. Browsers, shared proxies, and the
// edge must not store these. Public routes are absent on purpose.
const PRIVATE_NO_STORE = new Set([
    '/api/auth/register',
    '/api/auth/login',
    '/api/auth/logout',
    '/api/auth/redeem',
    '/api/auth/me',
    '/api/auth/update-profile',
    '/api/auth/change-password',
    '/api/favorites',
    '/api/favorites/toggle',
    '/api/bracket/mine',
    '/api/bracket/save',
    '/api/bracket/leaders',
    '/api/bracket/public',
    '/api/admin/invites',
    '/api/admin/invites/revoke',
    '/api/admin/invites/list',
    '/api/admin/members/revoke',
]);

export const ROBOTS_TAG = 'noindex, nofollow';
const ROBOTS_META = '<meta name="robots" content="noindex,nofollow">';
const ROBOTS_TXT = 'User-agent: *\nDisallow: /\n';

export function injectRobotsMeta(html) {
    if (typeof html !== 'string') return html;
    if (/<meta\s[^>]*name\s*=\s*["']robots["']/i.test(html)) return html;
    if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}${ROBOTS_META}`);
    if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => `${m}${ROBOTS_META}`);
    return ROBOTS_META + html;
}

function isPrivateNoStore(pathname) {
    return PRIVATE_NO_STORE.has(pathname) || isMemberRoute(pathname);
}

// Every state-changing POST: JSON body and a same-origin Origin. A missing
// or cross-site Origin is 403. The admin secret does not bypass this.
function assertJsonSameOrigin(request) {
    let expected = '';
    try { expected = new URL(request.url).origin; } catch { expected = ''; }
    const origin = request.headers.get('Origin');
    if (!origin || origin !== expected) {
        throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    const media = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    if (media !== 'application/json') {
        throw Object.assign(new Error('Content-Type must be application/json'), { status: 415 });
    }
}

// ── CORS headers ──────────────────────────────────────────────────────────────
// Production: honor the configured CORS_ORIGIN.
// Dev: reflect any localhost / 127.0.0.1 origin so the UI works on any port
// (3000, 8080, …) without re-pinning a single value.
function corsHeaders(env, request) {
    const requestOrigin = request && request.headers.get('Origin');
    const isLocal = requestOrigin &&
        /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(requestOrigin);
    const allowOrigin = isLocal ? requestOrigin : (env.CORS_ORIGIN || '*');
    return {
        'Access-Control-Allow-Origin':  allowOrigin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-admin-secret',
        'Vary': 'Origin',
    };
}

// ── Cron: background KV cache refresh ────────────────────────────────────────
// Triggered every 6h by wrangler.toml [[triggers.crons]] (`0 */6 * * *`).
// Standings stay warm on every run. Rank snapshots run only when the
// scheduled UTC hour is 12, and only for a feed ranking date that is not
// already stored (no rewrite of the same week).
// The calendar warm used to call /api/calendar with a date window nobody
// else requests; it now fills getCalendarYear for the current year and the
// next year, so a December rollover does not wait on a visitor request.
// A full calendar refresh and a full rankings refresh never share a UTC day.
// Scheduled calendar, rankings, and draws stay within 25 feed calls a day.
export const RANK_SEED_UTC_HOUR = SCHEDULED_RANK_SEED_UTC_HOUR;
export const SCHEDULED_CALL_BUDGET = FEED_LIMITS.scheduledTotal;
export { FEED_LIMITS };

function scheduledInstant(event) {
    const raw = event && typeof event === 'object' && 'scheduledTime' in event
        ? event.scheduledTime
        : event;
    if (raw instanceof Date) return new Date(raw.getTime());
    if (typeof raw === 'number' && Number.isFinite(raw)) return new Date(raw);
    return new Date();
}

export async function handleScheduled(env, event) {
    const when = scheduledInstant(event);
    const cron = typeof event?.cron === 'string' ? event.cron : '';
    const frequent = cron !== '' && cron !== '0 */6 * * *';
    if (frequent) {
        env = withScheduleSlot({ ...withUpstreamClass(env, UPSTREAM_SCHEDULED), UPSTREAM_GROUP: GROUP_LIVE, UPSTREAM_NOW: when }, when, GROUP_LIVE);
        const live = await refreshLiveScores(env, when);
        console.log('[cron] live refresh complete:', live.ok ? 'ok' : 'skip');
        return;
    }

    const drawsEnv = withScheduleSlot({
        ...withUpstreamClass(env, UPSTREAM_SCHEDULED),
        UPSTREAM_GROUP: GROUP_EVENTS,
        UPSTREAM_NOW: when,
    }, when, GROUP_EVENTS);
    try {
        const day = when.toISOString().slice(0, 10);
        let state = {};
        try {
            const cached = await cache.get(drawsEnv, 'cron-schedule');
            if (cached?.data && typeof cached.data === 'object') state = cached.data;
        } catch { /* first run */ }
        state = resetCronDay(state, day);
        const eventCap = await activeGroupCap(drawsEnv, EVENTS_GROUP, when);
        const left = Math.max(0, eventCap - (Number(state.drawCalls) || 0));
        const draws = await warmWeekDraws(drawsEnv, when, left);
        state.drawCalls = (Number(state.drawCalls) || 0) + draws.used;
        try { await cache.set(drawsEnv, 21 * 24 * 60 * 60, state, 'cron-schedule', { skipStale: true }); } catch { /* marker is best-effort */ }
    } catch (e) {
        console.log('[cron] event refresh failed:', e.message);
    }

    const rankEnv = withScheduleSlot({
        ...withUpstreamClass(env, UPSTREAM_SCHEDULED),
        UPSTREAM_GROUP: GROUP_RANKINGS,
        UPSTREAM_NOW: when,
    }, when, GROUP_RANKINGS);
    await runScheduledRefresh(rankEnv, when);
}

// ── Main fetch handler ────────────────────────────────────────────────────────
export default {
    async scheduled(event, env) {
        const cron = typeof event?.cron === 'string' ? event.cron : '';
        // The 15-minute cron stays on live scores. The fixtures refresh runs
        // first on the 6-hour cron, and when a caller omits the cron name.
        if (cron === '' || cron === '0 */6 * * *') {
            try {
                const when = scheduledInstant(event);
                const scheduleEnv = withScheduleSlot({
                    ...withUpstreamClass(env, UPSTREAM_SCHEDULED),
                    UPSTREAM_GROUP: GROUP_SCHEDULE,
                    UPSTREAM_NOW: when,
                }, when, GROUP_SCHEDULE);
                await refreshFixturesSchedule(scheduleEnv, ['ATP', 'WTA'], when);
            } catch (e) {
                console.warn('[cron] fixtures refresh failed:', e.message);
            }
        }
        await handleScheduled(env, event);
    },

    async fetch(request, env) {
        const { pathname } = new URL(request.url);

        // Preflight
        if (request.method === 'OPTIONS') {
            const headers = new Headers(corsHeaders(env, request));
            headers.set('X-Robots-Tag', ROBOTS_TAG);
            return new Response(null, { status: 204, headers });
        }

        if ((request.method === 'GET' || request.method === 'HEAD') && pathname === '/robots.txt') {
            return headIfNeeded(request, robotsTxtResponse());
        }

        const entityShell = entityShellPath(pathname);
        if (entityShell === 'invalid'
            || (entityShell === 'shell' && request.method !== 'GET' && request.method !== 'HEAD')) {
            return headIfNeeded(request, entityNotFoundResponse());
        }
        const matchupShell = matchupShellPath(pathname);
        if (matchupShell?.kind === 'invalid') {
            return headIfNeeded(request, matchupNotFoundPage());
        }
        if ((request.method === 'GET' || request.method === 'HEAD') && matchupShell?.kind === 'redirect') {
            return headIfNeeded(request, matchupRedirectResponse(matchupShell.location));
        }
        if ((request.method === 'GET' || request.method === 'HEAD')
            && (sprint1ShellPath(pathname) || matchupShell?.kind === 'shell' || entityShell === 'shell')) {
            return headIfNeeded(request, await serveSprint1Shell(request, env, pathname));
        }

        const classic = classicRedirectTarget(pathname);
        if ((request.method === 'GET' || request.method === 'HEAD') && classic) {
            return classicRedirectResponse(classic);
        }

        let handler;
        if (request.method === 'GET')  handler = GET_ROUTES[pathname];
        if (request.method === 'POST') handler = POST_ROUTES[pathname];

        if (!handler) {
            if (request.method === 'GET' || request.method === 'POST' || request.method === 'HEAD') {
                if (isMemberRoute(pathname) && request.method !== 'HEAD') {
                    try {
                        if (request.method === 'POST') assertJsonSameOrigin(request);
                        await assertMember(request, env);
                    } catch (err) {
                        return errorResponse(err, request, env, pathname);
                    }
                }
            }
            if ((request.method === 'GET' || request.method === 'HEAD') && !pathname.startsWith('/api')) {
                const asset = await serveBoundAsset(request, env);
                if (asset) return headIfNeeded(request, asset);
            }
            return jsonResponse({ error: `Unknown route: ${pathname}` }, 404, env, request);
        }

        try {
            if (request.method === 'POST') assertJsonSameOrigin(request);
            if (isMemberRoute(pathname)) await assertMember(request, env);
            const callEnv = request.method === 'GET'
                ? withPublicRead(withUpstreamClass(env, UPSTREAM_PUBLIC))
                : env;
            if (request.method === 'GET') {
                const blocked = await guardPublicGet(request, callEnv, pathname);
                if (blocked?.empty) {
                    return jsonResponse({ ok: true, data: blocked.data, coverage: 'none' }, 200, env, request);
                }
            }
            let data = await handler(request, callEnv);
            const cookies = takeSetCookies(data);
            // Scores polls /api/livescore and still expects data to be the match
            // array. The upstream time is a response header, not a body field.
            // The header is always set so a missing header cannot signal a stop.
            // Last-good calendar/draws/fixtures/standings keep that same data
            // shape and add a top-level asOf only when the copy is stored.
            const extra = scoreFetchedAtHeaders(pathname, request, takeFetchedAt(data));
            // Keep leaderboard data as the row array. countingPaused sits beside
            // it so Design can add wording without changing the current UI.
            let countingPaused;
            if (pathname === '/api/leaderboard' && data && Array.isArray(data.rows)) {
                countingPaused = data.countingPaused === true;
                data = data.rows;
            }
            const body = { ok: true, data };
            if (typeof countingPaused === 'boolean') body.countingPaused = countingPaused;
            const asOf = readAsOf(data);
            if (asOf) body.asOf = asOf;
            if (request.method === 'GET' && isEmptyPublicPayload(data) && !asOf) body.coverage = 'none';
            return jsonResponse(body, 200, env, request, extra, cookies);
        } catch (err) {
            return errorResponse(err, request, env, pathname);
        }
    },
};

function errorResponse(err, request, env, pathname) {
    const message = publicErrorMessage(err);
    console.error(`[${pathname}]`, message);
    const status = err.status || 500;
    // QuotaStopError's message is already generic. Force it anyway so a
    // remaining count or stop flag can never reach the client.
    const extra = {
        ...(scoreFetchedAtHeaders(
            pathname,
            request,
            thrownLivescoreFetchedAt(request),
        ) || {}),
    };
    const retryAfter = Number(err.retryAfter);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
        extra['Retry-After'] = String(Math.ceil(retryAfter));
    }
    const body = { ok: false, error: message };
    if (err?.rankings === '/rankings' && err?.rankingsLabel === 'See rankings') {
        body.rankings = '/rankings';
        body.rankingsLabel = 'See rankings';
    }
    if (err?.heading === 'Which matchup?' && Array.isArray(err.tours)) {
        body.heading = 'Which matchup?';
        body.tours = err.tours;
    }
    const allowed = { bad_confidence: 400, locked: 409, other_tour: 409, schedule_old: 503, tour_required: 400 };
    if (err?.code && allowed[err.code] === status) body.code = err.code;
    return jsonResponse(body, status, env, request, extra);
}

function thrownLivescoreFetchedAt(request) {
    try {
        const { searchParams } = new URL(request.url);
        return recallLivescoreFetchedAt(
            searchParams.get('tour'),
            searchParams.get('tournamentKey'),
        ) || undefined;
    } catch {
        return LIVESCORE_FETCHED_AT_UNKNOWN;
    }
}

const SCORE_FETCHED_AT_ROUTES = new Set(['/api/livescore', '/api/fixtures', '/api/hub', '/api/draws']);

function scoreFetchedAtHeaders(pathname, request, fetchedAt) {
    if (!SCORE_FETCHED_AT_ROUTES.has(pathname)) return undefined;
    if (typeof fetchedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(fetchedAt)) {
        return undefined;
    }
    if (fetchedAt === LIVESCORE_FETCHED_AT_UNKNOWN) return undefined;
    const headers = { 'X-Fetched-At': fetchedAt };
    // Cross-origin readers (localhost dev, or a CORS_ORIGIN host) cannot see
    // this header unless it is exposed. Same-origin GETs omit Origin.
    if (request && request.headers.get('Origin')) {
        headers['Access-Control-Expose-Headers'] = 'X-Fetched-At';
    }
    return headers;
}

const SHELL_REDIRECT = new Set([301, 302, 303, 307, 308]);

// html_handling may 307 /sprint1.html → /sprint1. Follow that once on the
// server so the browser stays on /today (or /schedule, /picks, /me).
function shellAssetLocation(location, base) {
    if (!location || typeof location !== 'string') return null;
    let url;
    try { url = new URL(location, base); } catch { return null; }
    let baseUrl;
    try { baseUrl = new URL(base); } catch { return null; }
    if (url.origin !== baseUrl.origin) return null;
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (path !== '/sprint1') return null;
    return url.toString();
}

async function fetchSprint1Asset(assets, pageUrl) {
    const origin = new URL(pageUrl).origin;
    const htmlUrl = `${origin}/sprint1.html`;
    const first = await assets.fetch(new Request(htmlUrl, { method: 'GET' }));
    if (!SHELL_REDIRECT.has(first.status)) return first;
    const next = shellAssetLocation(first.headers.get('Location'), htmlUrl);
    if (!next) return first;
    return assets.fetch(new Request(next, { method: 'GET' }));
}

async function serveSprint1Shell(request, env, pathname) {
    const assets = env?.ASSETS;
    if (!assets || typeof assets.fetch !== 'function') {
        return jsonResponse({ error: `Unknown route: ${pathname}` }, 404, env, request);
    }

    let asset;
    try {
        asset = await fetchSprint1Asset(assets, request.url);
    } catch {
        return jsonResponse({ error: `Unknown route: ${pathname}` }, 404, env, request);
    }
    // Never hand the html_handling redirect to the browser.
    if (SHELL_REDIRECT.has(asset.status)) {
        return jsonResponse({ error: `Unknown route: ${pathname}` }, 404, env, request);
    }

    const headers = new Headers(asset.headers);
    headers.delete('Location');
    headers.set('X-Robots-Tag', ROBOTS_TAG);
    if (!headers.get('Content-Type')?.toLowerCase().includes('html')) {
        headers.set('Content-Type', 'text/html; charset=utf-8');
    }
    const html = injectRobotsMeta(await asset.text());
    return new Response(html, {
        status: asset.status,
        statusText: asset.statusText,
        headers,
    });
}

function robotsTxtResponse() {
    return new Response(ROBOTS_TXT, {
        status: 200,
        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'X-Robots-Tag': ROBOTS_TAG,
            'Cache-Control': 'public, max-age=300',
        },
    });
}

function headIfNeeded(request, response) {
    if (!request || request.method !== 'HEAD') return response;
    return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}

// Assets the platform would have served before the worker. run_worker_first
// sends them here so the robots header is on the bytes we return.
async function serveBoundAsset(request, env) {
    const assets = env?.ASSETS;
    if (!assets || typeof assets.fetch !== 'function') return null;
    let asset;
    try {
        asset = await assets.fetch(new Request(request.url, {
            method: 'GET',
            headers: request.headers,
        }));
    } catch {
        return null;
    }
    if (!asset || asset.status === 404) return null;
    const headers = new Headers(asset.headers);
    headers.set('X-Robots-Tag', ROBOTS_TAG);
    const type = headers.get('Content-Type') || '';
    if (!/html/i.test(type)) {
        return new Response(asset.body, {
            status: asset.status,
            statusText: asset.statusText,
            headers,
        });
    }
    const html = injectRobotsMeta(await asset.text());
    return new Response(html, {
        status: asset.status,
        statusText: asset.statusText,
        headers,
    });
}

function jsonResponse(body, status, env, request, extraHeaders, cookies) {
    const headers = new Headers({
        'Content-Type': 'application/json',
        ...corsHeaders(env, request),
        ...(extraHeaders || {}),
    });
    headers.set('X-Robots-Tag', ROBOTS_TAG);
    if (request) {
        let path = '';
        try { path = new URL(request.url).pathname; } catch { path = ''; }
        const method = request.method;
        // Non-empty pairs: 5 min in the browser, 48h on a shared cache.
        // An empty 0-0 (no meetings, n=0 everywhere) is no-store, same as
        // 400/404, so a pre-import hit cannot stick. No purge query param.
        if (path === '/api/matchup' && (method === 'GET' || method === 'HEAD')) {
            const empty = status === 200 && matchupResponseIsEmpty(body?.data);
            headers.set('Cache-Control', status === 200 && !empty
                ? MATCHUP_HTTP_CACHE
                : 'no-store');
        }
        if ((method === 'GET' || method === 'POST' || method === 'HEAD') && isPrivateNoStore(path)) {
            headers.set('Cache-Control', 'private, no-store');
        }
    }
    if (Array.isArray(cookies)) {
        for (const cookie of cookies) headers.append('Set-Cookie', cookie);
    }
    return new Response(JSON.stringify(body), { status, headers });
}
