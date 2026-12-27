const DAY_MS = 86_400_000;

const SLAM_NAME = /\baustralian open\b|\broland garros\b|\bfrench open\b|\bwimbledon\b|\bu\.?s\.? open\b/i;
const MASTERS_NAME = /\bindian wells\b|\bmiami\b|\bmadrid\b|\brome\b|\bcanada\b|\bcincinnati\b|\bshanghai\b|\bmontreal\b|\btoronto\b/i;
const UNITED_CUP = /\bunited cup\b/i;

export function isSlamEvent(item) {
    const name = `${item?.name || ''} ${item?.tournamentName || ''}`;
    const tier = `${item?.tier || ''} ${item?.rank?.name || ''}`;
    return SLAM_NAME.test(name) || /\bgrand slam\b/i.test(tier);
}

export function eventLengthDates(item) {
    const name = `${item?.name || ''} ${item?.tournamentName || ''}`;
    if (isSlamEvent(item)) return 15;
    if (UNITED_CUP.test(name)) return 11;
    if (MASTERS_NAME.test(name)) return 13;
    return 8;
}

export function eventDateSpan(item) {
    const start = Date.parse(item?.date || item?.startDate || '');
    if (!Number.isFinite(start)) return null;
    const startDay = Date.UTC(
        new Date(start).getUTCFullYear(),
        new Date(start).getUTCMonth(),
        new Date(start).getUTCDate(),
    );
    const dates = eventLengthDates(item);
    return { startDay, endDay: startDay + (dates - 1) * DAY_MS };
}

export function eventCoversDay(item, now = new Date()) {
    const span = eventDateSpan(item);
    if (!span) return false;
    const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    return day >= span.startDay && day <= span.endDay;
}
