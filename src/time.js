export const REVIEW_TAG = 'needs-verify';

function timestamp(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// Date.parse alone accepts impossible dates such as February 31. Require an
// unambiguous UTC day or an ISO timestamp with an explicit time zone.
function validTime(value, now) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))?$/.exec(value);
  if (!match) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms > now || !new Date(match[1]).toISOString().startsWith(match[1])) return null;
  return ms;
}

// Keep the UTC clock and clamp the day at month end (Aug 31 -> Feb 28/29).
function addMonths(ms, count) {
  const date = new Date(ms);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + count + 1, 0);
  date.setUTCDate(Math.min(day, date.getUTCDate()));
  return date.getTime();
}

/** Recover legacy metadata in memory. A copied file can look newer than its content. */
export function recoverTimes(note, { birthtimeMs, mtimeMs } = {}, now = Date.now()) {
  const created = validTime(note.created, now) ?? validTime(note.legacyDate, now);
  const updated = validTime(note.updated, now);
  const fileTime = ms => ms > 0 && ms <= now ? ms : null;
  const modified = fileTime(mtimeMs);
  const birth = fileTime(birthtimeMs);
  const last = updated ?? created ?? modified ?? birth;
  const first = created ?? (birth !== null && birth <= last ? birth : last);
  const reversed = created !== null && updated !== null && updated < created;
  return {
    created: first === null ? '' : timestamp(first),
    updated: last === null ? '' : timestamp(reversed ? created : last),
    createdEstimated: created === null || Boolean(note.createdEstimated),
    // Filesystem estimates cannot establish that an undated note is current.
    pendingReview: Boolean(note.pendingReview) || (created === null && updated === null) || reversed,
  };
}

/** Store a deadline in the derived index, never a time-dependent query result. */
export function reviewDueMs(note) {
  if (note.pendingReview || !note.updated) return 0;
  return addMonths(Date.parse(note.updated), 6);
}

/** A normal edit must not make an already overdue note appear checked. */
export function editTimes(previous, verified = false, now = Date.now()) {
  const current = timestamp(now);
  return {
    created: previous?.created || current,
    createdEstimated: previous?.createdEstimated ?? false,
    updated: current,
    pendingReview: Boolean(previous && !verified && reviewDueMs(previous) < now),
  };
}

export function relativeTime(value, now = Date.now()) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms > now) return 'unknown';
  const minutes = Math.floor((now - ms) / 60_000);
  const ago = (n, unit) => n + ' ' + unit + (n === 1 ? '' : 's') + ' ago';
  if (minutes < 1) return 'just now';
  if (minutes < 60) return ago(minutes, 'minute');
  if (minutes < 1440) return ago(Math.floor(minutes / 60), 'hour');
  const days = Math.floor(minutes / 1440);
  if (days < 7) return ago(days, 'day');

  const start = new Date(ms);
  const end = new Date(now);
  let months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
  if (addMonths(ms, months) > now) months--;
  if (months < 1) return ago(Math.floor(days / 7), 'week');
  if (months < 12) return ago(months, 'month');
  return ago(Math.floor(months / 12), 'year');
}
