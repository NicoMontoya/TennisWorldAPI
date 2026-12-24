// Matchup stat math. Pure: no KV, no D1, no fetch.
//
// Carpet counts as hard. That is wrong for older matchups (carpet was its
// own surface). v1 has no carpet filter and this function never returns one.
//
// Serve percentages are sums of counting stats, not averages of per-match
// rates. Aces and double faults are per service game (a best-of-five match
// would inflate a per-match rate). A percentage with zero attempts is null
// so the client can show "–".
//
// Break points converted against a server end the game, so
// (bpFaced - bpSaved) is service games lost. Service games held and return
// games won both come from that.

export const PLAYER_ID_RE = /^(?:s\d{1,10}|\d{1,10})$/;

// Sackmann qual_chall files mix Challenger main draws with qualifying rounds
// for tour events and for Challengers. Q1, Q2, Q3, … are qualifying.
// QF is a quarterfinal and stays a main-draw match.
const TOUR_LEVELS = new Set(['G', 'M', 'A', 'F', 'D', 'O']);

export function classifySackmannRow(tourneyLevel, round) {
    const rnd = String(round || '').trim().toUpperCase();
    if (/^Q\d/.test(rnd)) return 'qualifying';
    const level = String(tourneyLevel || '').trim().toUpperCase();
    if (level === 'C') return 'challenger';
    if (TOUR_LEVELS.has(level)) return 'tour';
    return null;
}

export const MATCHUP_WINDOWS = ['career', '2y', '12m'];
export const MATCHUP_SURFACES = ['all', 'hard', 'clay', 'grass'];

export function filterKey(window, surface) {
    return `${window}-${surface}`;
}

export const MATCHUP_FILTER_KEYS = MATCHUP_WINDOWS.flatMap(window =>
    MATCHUP_SURFACES.map(surface => filterKey(window, surface)));

const ROUND_SHORT = {
    'Final': 'F',
    'Semifinal': 'SF',
    'Quarterfinal': 'QF',
    'Round of 16': 'R16',
    'Round of 32': 'R32',
    'Round of 64': 'R64',
    'Round of 128': 'R128',
    'Round Robin': 'RR',
    'Bronze Medal': 'BR',
};

export function comparePlayerIds(a, b) {
    const pa = /^(s)?(\d+)$/.exec(String(a));
    const pb = /^(s)?(\d+)$/.exec(String(b));
    if (!pa || !pb) return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
    const na = Number(pa[2]);
    const nb = Number(pb[2]);
    if (na !== nb) return na - nb;
    return (pa[1] ? 1 : 0) - (pb[1] ? 1 : 0);
}

export function sortPair(a, b) {
    return comparePlayerIds(a, b) <= 0 ? [a, b] : [b, a];
}

export function normPlayerName(value) {
    return String(value || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function cleanText(value, max) {
    return String(value ?? '')
        .replace(/[\u0000-\u001f]/g, '')
        .trim()
        .slice(0, max);
}

// Carpet, indoor hard, and unknown courts all become hard. See file comment.
export function normMatchupSurface(raw) {
    const c = String(raw || '').toLowerCase();
    if (c.includes('clay')) return 'clay';
    if (c.includes('grass')) return 'grass';
    return 'hard';
}

export function shortenRound(round) {
    const text = cleanText(round, 40);
    return ROUND_SHORT[text] || text;
}

export function shiftISODate(iso, years, months) {
    const [y, m, d] = String(iso).split('-').map(Number);
    const first = new Date(Date.UTC(y + years, (m - 1) + months, 1));
    const ty = first.getUTCFullYear();
    const tm = first.getUTCMonth();
    const lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
    const day = Math.min(d, lastDay);
    return new Date(Date.UTC(ty, tm, day)).toISOString().slice(0, 10);
}

export function windowStart(anchor, window) {
    if (window === 'career' || !anchor) return null;
    if (window === '12m') return shiftISODate(anchor, 0, -12);
    return shiftISODate(anchor, -2, 0);
}

export function dateInWindow(date, window, anchor) {
    if (window === 'career') return true;
    const start = windowStart(anchor, window);
    if (!start || !date) return false;
    return date >= start && date <= anchor;
}

// Tour-average months are whole calendar months. A month counts when it
// overlaps the window, so the boundary month is not split. Head-to-head
// filters use the match date and are exact.
export function monthOverlapsWindow(year, month, window, anchor) {
    if (window === 'career') return true;
    if (!anchor) return false;
    const start = windowStart(anchor, window);
    if (!start) return false;
    const mm = String(month).padStart(2, '0');
    const first = `${year}-${mm}-01`;
    const last = new Date(Date.UTC(Number(year), Number(month), 0)).toISOString().slice(0, 10);
    return last >= start && first <= anchor;
}

function pct(num, den) {
    if (!den || den <= 0) return null;
    const n = Math.max(0, Number(num) || 0);
    return Math.round((n / den) * 1000) / 10;
}

function rate(num, den) {
    if (!den || den <= 0) return null;
    return Math.round((Math.max(0, Number(num) || 0) / den) * 100) / 100;
}

// 100 minus a published one-decimal percentage, rounded back to one decimal.
// Return games won is this complement of the opponent's service-games-held
// figure, so the two published numbers add to 100.
function complementPct(held) {
    if (held == null) return null;
    return Math.round((100 - held) * 10) / 10;
}

export function emptyCounts() {
    return {
        matches: 0,
        svpt: 0,
        firstIn: 0,
        firstWon: 0,
        secondWon: 0,
        svGms: 0,
        ace: 0,
        df: 0,
        bpSaved: 0,
        bpFaced: 0,
        oppSvpt: 0,
        oppFirstWon: 0,
        oppSecondWon: 0,
        oppSvGms: 0,
        oppBpSaved: 0,
        oppBpFaced: 0,
    };
}

export function emptyStat() {
    return {
        pointsWonPct: null,
        serviceGamesHeldPct: null,
        returnGamesWonPct: null,
        firstServeInPct: null,
        firstServeWonPct: null,
        secondServeWonPct: null,
        returnPointsWonPct: null,
        // Converted: chances are the opponent's bpFaced. Won is opponent
        // bpFaced - opponent bpSaved. Null when that opponent faced none.
        breakPointsWon: null,
        breakPointChances: null,
        // Saved: both numbers are this player's own serve. breakPointsFaced
        // is only the saved-stat denominator, never the conversion one.
        breakPointsSaved: null,
        breakPointsFaced: null,
        acesPerServiceGame: null,
        doubleFaultsPerServiceGame: null,
    };
}

export function addSides(into, side, opp) {
    into.matches += 1;
    into.svpt += num(side?.svpt);
    into.firstIn += num(side?.firstIn);
    into.firstWon += num(side?.firstWon);
    into.secondWon += num(side?.secondWon);
    into.svGms += num(side?.svGms);
    into.ace += num(side?.ace);
    into.df += num(side?.df);
    into.bpSaved += num(side?.bpSaved);
    into.bpFaced += num(side?.bpFaced);
    into.oppSvpt += num(opp?.svpt);
    into.oppFirstWon += num(opp?.firstWon);
    into.oppSecondWon += num(opp?.secondWon);
    into.oppSvGms += num(opp?.svGms);
    into.oppBpSaved += num(opp?.bpSaved);
    into.oppBpFaced += num(opp?.bpFaced);
    return into;
}

function num(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

// Sackmann bpFaced / bpSaved belong to the server. A player's hold and
// break points saved use that player's own columns. Everything the player
// did on return uses the opponent's serve columns:
//   converted = opponent bpFaced - opponent bpSaved, over opponent bpFaced
//   return games won % = 100% - opponent service games held %
//   return points won % = 1 - (opponent 1stWon + opponent 2ndWon) / opponent svpt
function serveHoldPct(c) {
    const breaksConceded = Math.max(0, c.bpFaced - c.bpSaved);
    return pct(c.svGms - breaksConceded, c.svGms);
}

function returnPointsPct(server) {
    if (!server || !server.svpt) return null;
    const lost = server.svpt - server.firstWon - server.secondWon;
    return pct(lost, server.svpt);
}

function servePointsWon(counts) {
    return (counts?.firstWon || 0) + (counts?.secondWon || 0);
}

// One point pool. A's share is rounded, and B is that figure's complement,
// so the published percentages add to 100.
function totalPointsPct(countsA, countsB) {
    const den = (countsA?.svpt || 0) + (countsB?.svpt || 0);
    if (den <= 0) return { a: null, b: null };
    const aWon = servePointsWon(countsA) + (countsB.svpt - servePointsWon(countsB));
    const aPct = pct(Math.min(den, aWon), den);
    return { a: aPct, b: complementPct(aPct) };
}

function breaksAgainst(server) {
    if (!server || !server.bpFaced) return { won: null, chances: null };
    return {
        won: Math.max(0, server.bpFaced - server.bpSaved),
        chances: server.bpFaced,
    };
}

function ownServeStat(counts) {
    const c = counts || emptyCounts();
    const secondAttempts = c.svpt - c.firstIn;
    const returnPoints = c.oppSvpt - c.oppFirstWon - c.oppSecondWon;
    const pointsWon = c.firstWon + c.secondWon + returnPoints;
    const savedFaced = c.bpFaced > 0;
    const against = breaksAgainst({
        bpFaced: c.oppBpFaced,
        bpSaved: c.oppBpSaved,
    });
    return {
        pointsWonPct: pct(pointsWon, c.svpt + c.oppSvpt),
        serviceGamesHeldPct: serveHoldPct(c),
        returnGamesWonPct: complementPct(serveHoldPct({
            svGms: c.oppSvGms,
            bpFaced: c.oppBpFaced,
            bpSaved: c.oppBpSaved,
        })),
        firstServeInPct: pct(c.firstIn, c.svpt),
        firstServeWonPct: pct(c.firstWon, c.firstIn),
        secondServeWonPct: pct(c.secondWon, secondAttempts),
        returnPointsWonPct: returnPointsPct({
            svpt: c.oppSvpt,
            firstWon: c.oppFirstWon,
            secondWon: c.oppSecondWon,
        }),
        breakPointsWon: against.won,
        breakPointChances: against.chances,
        breakPointsSaved: savedFaced ? c.bpSaved : null,
        breakPointsFaced: savedFaced ? c.bpFaced : null,
        acesPerServiceGame: rate(c.ace, c.svGms),
        doubleFaultsPerServiceGame: rate(c.df, c.svGms),
    };
}

// Head-to-head block. Return-side numbers are copied off the opponent's own
// serve totals (not off a second copy of those columns) so the identities
// hold on the published fields.
export function pairStats(countsA, countsB) {
    const a = ownServeStat(countsA);
    const b = ownServeStat(countsB);
    const aBreaks = breaksAgainst(countsB);
    const bBreaks = breaksAgainst(countsA);
    const points = totalPointsPct(countsA, countsB);
    a.pointsWonPct = points.a;
    b.pointsWonPct = points.b;
    a.returnGamesWonPct = complementPct(b.serviceGamesHeldPct);
    b.returnGamesWonPct = complementPct(a.serviceGamesHeldPct);
    a.returnPointsWonPct = returnPointsPct(countsB);
    b.returnPointsWonPct = returnPointsPct(countsA);
    a.breakPointsWon = aBreaks.won;
    a.breakPointChances = aBreaks.chances;
    b.breakPointsWon = bBreaks.won;
    b.breakPointChances = bBreaks.chances;
    return { a, b };
}

function surfaceOk(surface, filterSurface) {
    if (filterSurface === 'all') return true;
    return surface === filterSurface;
}

export function buildFilters(matches, anchor) {
    const out = {};
    for (const window of MATCHUP_WINDOWS) {
        for (const surface of MATCHUP_SURFACES) {
            const countsA = emptyCounts();
            const countsB = emptyCounts();
            let n = 0;
            for (const match of matches || []) {
                if (!surfaceOk(match.surface, surface)) continue;
                if (!dateInWindow(match.date, window, anchor)) continue;
                n += 1;
                addSides(countsA, match.a, match.b);
                addSides(countsB, match.b, match.a);
            }
            const face = n ? pairStats(countsA, countsB) : { a: emptyStat(), b: emptyStat() };
            out[filterKey(window, surface)] = { n, a: face.a, b: face.b };
        }
    }
    return out;
}

export function tourAverage(monthRows, idA, idB, anchor) {
    const out = {};
    for (const window of MATCHUP_WINDOWS) {
        for (const surface of MATCHUP_SURFACES) {
            const a = sumMonths(monthRows, idA, surface, window, anchor);
            const b = sumMonths(monthRows, idB, surface, window, anchor);
            out[filterKey(window, surface)] = {
                a: { n: a.matches, ...(a.matches ? ownServeStat(a) : emptyStat()) },
                b: { n: b.matches, ...(b.matches ? ownServeStat(b) : emptyStat()) },
            };
        }
    }
    return out;
}

function sumMonths(rows, playerId, surface, window, anchor) {
    const totals = emptyCounts();
    for (const row of rows || []) {
        if (String(row.player_id) !== String(playerId)) continue;
        if (surface !== 'all' && row.surface !== surface) continue;
        if (!monthOverlapsWindow(row.year, row.month, window, anchor)) continue;
        totals.matches += num(row.matches);
        totals.svpt += num(row.svpt);
        totals.firstIn += num(row.first_in);
        totals.firstWon += num(row.first_won);
        totals.secondWon += num(row.second_won);
        totals.svGms += num(row.sv_gms);
        totals.ace += num(row.ace);
        totals.df += num(row.df);
        totals.bpSaved += num(row.bp_saved);
        totals.bpFaced += num(row.bp_faced);
        totals.oppSvpt += num(row.opp_svpt);
        totals.oppFirstWon += num(row.opp_first_won);
        totals.oppSecondWon += num(row.opp_second_won);
        totals.oppSvGms += num(row.opp_sv_gms);
        totals.oppBpSaved += num(row.opp_bp_saved);
        totals.oppBpFaced += num(row.opp_bp_faced);
    }
    return totals;
}

export function scoreWinnerFirst(match, p1Won) {
    const sets = Array.isArray(match?.setScores) ? match.setScores : [];
    if (sets.length) {
        const parts = [];
        for (const set of sets) {
            const w = p1Won ? set?.p1 : set?.p2;
            const l = p1Won ? set?.p2 : set?.p1;
            if (!Number.isFinite(w) || !Number.isFinite(l)) continue;
            let bit = `${w}-${l}`;
            if (set?.tiebreak && Number.isFinite(set.tiebreak.p2)) bit += `(${set.tiebreak.p2})`;
            parts.push(bit);
        }
        if (parts.length) return parts.join(' ');
    }
    return cleanText(match?.finalResult, 80);
}

// Sackmann match-log dates are the tournament start, not the day played.
// The score stays the stored winner-first string, including RET and W/O.
// Qualifying rounds are not meetings.
export function meetingFromLog(rec, ownerId, opponentId) {
    if (!rec || typeof rec !== 'object') return null;
    if (String(rec.opponentKey || '') !== String(opponentId)) return null;
    const round = shortenRound(rec.round);
    if (/^Q\d/i.test(round)) return null;
    const date = String(rec.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const winnerId = rec.won ? String(ownerId) : String(opponentId);
    if (winnerId !== String(ownerId) && winnerId !== String(opponentId)) return null;
    const matchKey = cleanText(rec.matchKey, 120);
    return {
        date,
        dateKind: 'eventStart',
        event: cleanText(rec.tournamentName, 200),
        surface: normMatchupSurface(rec.surface),
        round,
        score: cleanText(rec.score, 80),
        winnerId,
        hasStats: false,
        level: 'tour',
        matchKey: matchKey || '',
        fromLog: true,
    };
}

export function meetingFromH2H(match) {
    const p1 = String(match?.player1Key || '');
    const p2 = String(match?.player2Key || '');
    if (!PLAYER_ID_RE.test(p1) || !PLAYER_ID_RE.test(p2) || p1 === p2) return null;
    const p1Won = match?.winner === 'First Player';
    const winnerId = p1Won ? p1 : p2;
    const date = String(match?.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    return {
        date,
        event: cleanText(match?.tournamentName, 200),
        surface: normMatchupSurface(match?.surface),
        round: shortenRound(match?.round),
        score: scoreWinnerFirst(match, p1Won),
        winnerId,
        hasStats: false,
        // Live-feed and stored H2H rows are tour results. Challenger level
        // comes only from imported Sackmann challenger rows.
        level: 'tour',
        matchKey: cleanText(match?.matchKey, 120),
    };
}

function normScore(score) {
    return String(score || '')
        .toLowerCase()
        .replace(/[–—]/g, '-')
        .replace(/\s+/g, ' ')
        .trim();
}

// Log and D1 dates are the tournament start. The H2H feed date is the day
// played, and the keys differ, so date and key cannot be the only match.
// Same event, round, and winner is one meeting. A different event stays a
// separate meeting even when the dates are close.
function sameMeeting(left, right) {
    if (!left || !right) return false;
    if (left.matchKey && right.matchKey && left.matchKey === right.matchKey) return true;
    const sameWinner = left.winnerId && left.winnerId === right.winnerId;
    const sameEvent = normPlayerName(left.event)
        && normPlayerName(left.event) === normPlayerName(right.event);
    const sameRound = normPlayerName(left.round) === normPlayerName(right.round);
    const sameScore = normScore(left.score) && normScore(left.score) === normScore(right.score);
    // Same event in another year is a different meeting. The start date and
    // the day played for one edition fall inside a three-week window.
    const close = left.date && right.date
        && Math.abs(Date.parse(left.date) - Date.parse(right.date)) <= 21 * 86400000;
    if (close && sameEvent && sameRound && sameWinner) return true;
    if (close && sameEvent && sameScore && sameWinner) return true;
    if (!left.date || left.date !== right.date) return false;
    if (sameWinner && sameScore) return true;
    return Boolean(sameEvent && sameRound);
}

// D1 rows win a collision so a stored stat line is not replaced by a log
// row for the same match. Log rows only fill meetings D1 does not have.
export function mergeLogMeetings(stored, logMeetings) {
    const out = [...(stored || [])];
    for (const meeting of logMeetings || []) {
        if (!meeting) continue;
        if (out.some(existing => sameMeeting(existing, meeting))) continue;
        out.push(meeting);
    }
    return out;
}

export function mergeMeetings(primary, extra) {
    const keys = new Set();
    const loose = new Set();
    const out = [];
    const add = (meeting) => {
        if (!meeting?.date || !meeting.winnerId) return;
        if (out.some(existing => sameMeeting(existing, meeting))) return;
        const key = `${meeting.date}|${normPlayerName(meeting.event)}|${normPlayerName(meeting.round)}`;
        const looseKey = `${meeting.date}|${meeting.winnerId}|${meeting.score}`;
        if (keys.has(key) || loose.has(looseKey)) return;
        keys.add(key);
        loose.add(looseKey);
        out.push(meeting);
    };
    for (const meeting of primary || []) add(meeting);
    for (const meeting of extra || []) add(meeting);
    out.sort((a, b) => b.date.localeCompare(a.date) || a.event.localeCompare(b.event));
    return out;
}

export function buildRecord(meetings, idA) {
    const record = { a: 0, b: 0, bySurface: {} };
    for (const meeting of meetings || []) {
        const aWon = meeting.winnerId === idA;
        if (aWon) record.a += 1;
        else record.b += 1;
        const surface = meeting.surface;
        if (!surface) continue;
        if (!record.bySurface[surface]) record.bySurface[surface] = { a: 0, b: 0 };
        if (aWon) record.bySurface[surface].a += 1;
        else record.bySurface[surface].b += 1;
    }
    return record;
}

function asIdList(value) {
    const raw = Array.isArray(value) ? value : (value == null || value === '' ? [] : [value]);
    const ids = [];
    for (const item of raw) {
        const id = String(item ?? '').trim();
        if (/^\d{1,10}$/.test(id) && !ids.includes(id)) ids.push(id);
    }
    return ids;
}

// Name-only link. Ambiguous Sackmann names and duplicate roster names are
// skipped, not guessed. `byName` keys must already be normPlayerName values.
export function linkRoster(roster, byName) {
    const source = byName && typeof byName === 'object' ? byName : {};
    const nameCount = new Map();
    const players = [];
    for (const row of roster || []) {
        const playerId = String(row?.playerId ?? row?.playerKey ?? '').trim();
        const name = cleanText(row?.name, 120);
        if (!PLAYER_ID_RE.test(playerId) || !name) continue;
        const rank = Number(row?.rank);
        const entry = {
            playerId,
            name,
            rank: Number.isInteger(rank) ? rank : null,
            norm: normPlayerName(name),
        };
        players.push(entry);
        nameCount.set(entry.norm, (nameCount.get(entry.norm) || 0) + 1);
    }

    const mapped = [];
    const unmatchedTop200 = [];
    const ambiguousTop200 = [];
    for (const player of players) {
        const ids = asIdList(source[player.norm]);
        const top = player.rank >= 1 && player.rank <= 200;
        const rosterDup = nameCount.get(player.norm) > 1;
        if (rosterDup || ids.length > 1) {
            if (top) {
                ambiguousTop200.push({
                    name: player.name,
                    rank: player.rank,
                    playerId: player.playerId,
                    sackmannIds: ids,
                });
            }
            continue;
        }
        if (ids.length !== 1) {
            if (top) {
                unmatchedTop200.push({
                    name: player.name,
                    rank: player.rank,
                    playerId: player.playerId,
                });
            }
            continue;
        }
        mapped.push({
            sackmannId: ids[0],
            playerId: player.playerId,
            name: player.name,
            rank: player.rank,
        });
    }
    const byRank = (a, b) => a.rank - b.rank || a.name.localeCompare(b.name);
    unmatchedTop200.sort(byRank);
    ambiguousTop200.sort(byRank);
    return { mapped, unmatchedTop200, ambiguousTop200 };
}
