import { cache } from './cache.js';
import { drawFinalDone } from './drawBuild.js';

function finalStored(payload) {
    if (drawFinalDone(payload?.rounds)) return true;
    return (payload?.rounds || []).some(round => /^final$/i.test(String(round?.round || ''))
        && (round.matches || []).some(match => match?.winner && !match?.synthetic));
}

const FOLLOW_UP_MS = 60 * 60 * 1000;
const MARK_TTL = 14 * 24 * 60 * 60;

function markKey(tour, tournamentKey) {
    return ['final-stored', tour, tournamentKey];
}

export async function readFinalMark(env, tour, tournamentKey) {
    try {
        const hit = await cache.get(env, ...markKey(tour, tournamentKey));
        return hit?.data && typeof hit.data === 'object' ? hit.data : null;
    } catch {
        return null;
    }
}

export async function noteFinalStored(env, tour, tournamentKey, payload, now = new Date()) {
    if (!finalStored(payload)) return null;
    const existing = await readFinalMark(env, tour, tournamentKey);
    if (existing?.at) return existing;
    const data = { at: now.toISOString(), followUp: false };
    try {
        await cache.set(env, MARK_TTL, data, ...markKey(tour, tournamentKey), { skipStale: true });
    } catch { /* marker is best-effort */ }
    return data;
}

export async function followUpState(env, tour, tournamentKey, payload, now = new Date()) {
    if (!finalStored(payload)) return { pending: false, due: false };
    const mark = await noteFinalStored(env, tour, tournamentKey, payload, now);
    if (!mark?.at || mark.followUp) return { pending: false, due: false };
    const first = Date.parse(mark.at);
    const due = Number.isFinite(first) && now.getTime() - first >= FOLLOW_UP_MS;
    return { pending: true, due, at: mark.at };
}

export async function markFollowUpDone(env, tour, tournamentKey, now = new Date()) {
    const mark = await readFinalMark(env, tour, tournamentKey);
    if (!mark?.at) return;
    try {
        await cache.set(env, MARK_TTL, { at: mark.at, followUp: true, doneAt: now.toISOString() }, ...markKey(tour, tournamentKey), { skipStale: true });
    } catch { /* marker is best-effort */ }
}
