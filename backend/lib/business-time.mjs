/**
 * Business-time arithmetic — backend port of src/lib/supplier-calendar.ts.
 *
 * Pure functions for counting/adding business minutes,
 * respecting supplier business_hours, holidays, and timezone.
 *
 * All times in America/Sao_Paulo.
 */

const BRAZIL_TZ = "America/Sao_Paulo";

function nowBR() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: BRAZIL_TZ }));
}

function formatDate(d) {
  return d.toISOString().slice(0, 10);
}

function jsToIsoDow(d) {
  const jsDay = d.getDay();
  return jsDay === 0 ? 7 : jsDay;
}

function advanceDay(d) {
  return new Date(d.getTime() + 86400000);
}

function timeToMinutes(time) {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + (m || 0);
}

function minutesToTime(totalMin) {
  const clamped = Math.max(0, Math.min(1439, totalMin));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * Get a supplier day's business hours.
 * @param {object|null} businessHours - map of ISO day → {open, close}
 * @param {number} isoDow - ISO day of week (1=Mon..7=Sun)
 * @returns {{open: string, close: string}|null}
 */
function getDayHours(businessHours, isoDow) {
  if (!businessHours || typeof businessHours !== "object" || Object.keys(businessHours).length === 0) {
    return { open: "08:00", close: "18:00" };
  }
  const h = businessHours[String(isoDow)];
  if (!h || !h.open || !h.close) return null;
  return h;
}

function brTimeOfDate(d) {
  return d.toLocaleTimeString("en-GB", {
    timeZone: BRAZIL_TZ,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Add `minutes` of business time to a starting instant.
 * Skips holidays and hours outside business_hours.
 *
 * @param {Date} start
 * @param {number} minutes - business minutes to add
 * @param {object|null} businessHours - map of ISO day → {open, close}
 * @param {string[]} holidays - YYYY-MM-DD strings
 * @returns {Date}
 */
export function addBusinessMinutes(start, minutes, businessHours = null, holidays = []) {
  if (minutes <= 0) return start;

  const holidaySet = new Set(holidays);
  let remaining = minutes;
  let current = new Date(start);
  const maxIter = 60 * 24;
  let iter = 0;

  while (remaining > 0 && iter++ < maxIter) {
    const dateStr = formatDate(current);
    const isoDow = jsToIsoDow(current);
    const hours = getDayHours(businessHours, isoDow);

    if (!hours || holidaySet.has(dateStr)) {
      current = new Date(formatDate(advanceDay(current)) + "T00:00:00");
      continue;
    }

    const openMin = timeToMinutes(hours.open);
    const closeMin = timeToMinutes(hours.close);
    let currentMin = timeToMinutes(brTimeOfDate(current));

    if (currentMin < openMin) currentMin = openMin;
    if (currentMin >= closeMin) {
      current = new Date(formatDate(advanceDay(current)) + "T00:00:00");
      continue;
    }

    const availableToday = closeMin - currentMin;

    if (remaining <= availableToday) {
      const targetMin = currentMin + remaining;
      const targetTime = minutesToTime(targetMin);
      return new Date(dateStr + "T" + targetTime + ":00");
    }

    remaining -= availableToday;
    current = new Date(formatDate(advanceDay(current)) + "T00:00:00");
  }

  return current;
}

/**
 * Count business minutes between two instants.
 *
 * @param {Date} start
 * @param {Date} end
 * @param {object|null} businessHours - map of ISO day → {open, close}
 * @param {string[]} holidays - YYYY-MM-DD strings
 * @returns {number}
 */
export function businessMinutesBetween(start, end, businessHours = null, holidays = []) {
  if (end <= start) return 0;

  const holidaySet = new Set(holidays);
  let total = 0;
  let current = new Date(start);
  const maxIter = 60 * 24;
  let iter = 0;

  while (current < end && iter++ < maxIter) {
    const dateStr = formatDate(current);
    const isoDow = jsToIsoDow(current);
    const hours = getDayHours(businessHours, isoDow);

    if (!hours || holidaySet.has(dateStr)) {
      current = new Date(formatDate(advanceDay(current)) + "T00:00:00");
      continue;
    }

    const openMin = timeToMinutes(hours.open);
    const closeMin = timeToMinutes(hours.close);

    const isSameDay = formatDate(current) === formatDate(end);

    let startMin = timeToMinutes(brTimeOfDate(current));
    if (startMin < openMin) startMin = openMin;
    if (startMin >= closeMin) {
      current = new Date(formatDate(advanceDay(current)) + "T00:00:00");
      continue;
    }

    let endMin;
    if (isSameDay) {
      endMin = Math.min(timeToMinutes(brTimeOfDate(end)), closeMin);
    } else {
      endMin = closeMin;
    }

    if (endMin > startMin) {
      total += endMin - startMin;
    }

    if (isSameDay) break;
    current = new Date(formatDate(advanceDay(current)) + "T00:00:00");
  }

  return total;
}

/**
 * Compute business minutes from now until a cutoff time (HH:MM).
 * Looks ahead up to 15 days, skipping holidays and non-business days.
 *
 * @param {string|null} cutoffTime - HH:MM
 * @param {object|null} businessHours - supplier business hours map
 * @param {string[]} holidays - YYYY-MM-DD array
 * @returns {number|null}
 */
export function businessMinutesUntilCutoff(cutoffTime, businessHours = null, holidays = []) {
  if (!cutoffTime || typeof cutoffTime !== "string") return null;
  if (!/^\d{1,2}:\d{2}$/.test(cutoffTime.trim())) return null;
  const [h, m] = cutoffTime.trim().split(":").map(Number);
  if (h > 23 || m > 59) return null;

  const now = nowBR();
  const holidaySet = new Set(holidays);

  for (let dayOffset = 0; dayOffset < 15; dayOffset++) {
    const candidate = new Date(now);
    candidate.setDate(candidate.getDate() + dayOffset);

    const dateStr = candidate.toISOString().slice(0, 10);
    if (holidaySet.has(dateStr)) continue;

    const isoDow = jsToIsoDow(candidate);
    const dayHours = getDayHours(businessHours, isoDow);
    if (!dayHours) continue;

    const cutoffDate = new Date(candidate);
    cutoffDate.setHours(h, m, 0, 0);

    if (dayOffset === 0 && cutoffDate <= now) continue;

    return businessMinutesBetween(now, cutoffDate, businessHours, holidays);
  }

  return null;
}

/**
 * Compute ladder step fire-at timestamps in business time.
 *
 * @param {Date} sentAt - when the request was sent
 * @param {number[]} steps - ladder steps in business minutes (e.g. [0, 10, 20, 30, 40])
 * @param {object|null} businessHours
 * @param {string[]} holidays
 * @returns {Array<{step_minutes: number, fire_at: string}>}
 */
export function computeLadderSchedule(sentAt, steps, businessHours = null, holidays = []) {
  return steps.map((step) => ({
    step_minutes: step,
    fire_at: step === 0
      ? sentAt.toISOString()
      : addBusinessMinutes(sentAt, step, businessHours, holidays).toISOString(),
  }));
}
