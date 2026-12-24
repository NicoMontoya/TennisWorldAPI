// Daily RapidAPI groups. The hard cap stays at the configured value.
// Each group claims its own D1 provider row, so one group cannot spend another.

export const MATCH_SCHEDULE_CAP = 16;
export const RANKINGS_CALENDAR_CAP = 10;
export const EVENT_RESULTS_CAP = 9;
export const LIVE_SCORES_CAP = 13;
export const SPARE_CAP = 2;

export const GROUP_RANKINGS = 'rankings';
export const GROUP_EVENTS = 'events';
export const GROUP_LIVE = 'live';
export const GROUP_SCHEDULE = 'schedule';

export function groupCap(group) {
    if (group === GROUP_RANKINGS) return RANKINGS_CALENDAR_CAP;
    if (group === GROUP_EVENTS) return EVENT_RESULTS_CAP;
    if (group === GROUP_LIVE) return LIVE_SCORES_CAP;
    if (group === GROUP_SCHEDULE) return MATCH_SCHEDULE_CAP;
    return 0;
}

export function groupProvider(group) {
    return `rapidapi-${group}`;
}

const PRIORITY = [GROUP_SCHEDULE, GROUP_LIVE, GROUP_EVENTS, GROUP_RANKINGS];

export function higherPriorityGroups(group) {
    const idx = PRIORITY.indexOf(group);
    if (idx <= 0) return [];
    return PRIORITY.slice(0, idx);
}
