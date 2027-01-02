// Effective start is the earlier of the stored calendar date and the earliest
// stored fixture date for that tournament. Fixture dates are the only source
// that can move the start earlier; a missing fixture list leaves the calendar
// date unchanged.

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function fixtureDay(row) {
    const raw = String(row?.date || row?.startsAtUtc || '').trim();
    const day = raw.slice(0, 10);
    return DAY_RE.test(day) ? day : '';
}

export function earliestFixtureDay(rows, tournamentKey) {
    const id = tournamentKey == null ? '' : String(tournamentKey);
    if (!/^\d{1,20}$/.test(id)) return '';
    let best = '';
    for (const row of rows || []) {
        const key = String(row?.tournamentKey ?? row?.id ?? '');
        if (key !== id) continue;
        const day = fixtureDay(row);
        if (!day) continue;
        if (!best || day < best) best = day;
    }
    return best;
}

export function calendarDay(item) {
    const raw = String(item?.date || item?.startDate || '').trim();
    const day = raw.slice(0, 10);
    return DAY_RE.test(day) ? day : '';
}

export function effectiveStartDay(item, fixtureRows) {
    const calendar = calendarDay(item);
    const fixture = earliestFixtureDay(fixtureRows, item?.id ?? item?.tournamentKey);
    if (calendar && fixture) return calendar < fixture ? calendar : fixture;
    return fixture || calendar;
}

export function withEffectiveStart(item, fixtureRows) {
    if (!item || typeof item !== 'object') return item;
    const day = effectiveStartDay(item, fixtureRows);
    if (!day) return item;
    const calendar = calendarDay(item);
    if (calendar && day === calendar) return item;
    return { ...item, date: `${day}T00:00:00.000Z` };
}
