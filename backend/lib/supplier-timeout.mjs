/**
 * Supplier timeout calculation — Pacote A (04/12/2026 spec).
 *
 * NEW formula (decisions 3/4):
 *   limite = envio - respReserva
 *   if chegada + T <= limite → backup at chegada + T
 *   if chegada + piso <= limite → backup at chegada + piso
 *   else → no backup (only principal)
 *
 * payment_estimate_minutes is NO LONGER subtracted from the formula.
 * Payment has its own independent deadline (payment_deadline_at).
 *
 * Business hours are respected: timeout pauses outside supplier hours.
 */

import { db } from "./supabase.mjs";
import { addBusinessMinutes, businessMinutesUntilCutoff, computeLadderSchedule } from "./business-time.mjs";

const BRAZIL_TZ = "America/Sao_Paulo";

function nowBR() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: BRAZIL_TZ }));
}

/**
 * Read timeout configs from ccm_configs.
 * @returns {Promise<{T: number, piso: number, respReserva: number}>}
 */
export async function getTimeoutConfigs() {
  const keys = [
    "supplier_response_timeout_minutes",
    "supplier_response_timeout_min_minutes",
    "backup_response_estimate_minutes",
  ];
  const { data } = await db()
    .from("ccm_configs")
    .select("key, value")
    .in("key", keys)
    .eq("scope", "global");

  const map = Object.fromEntries((data || []).map((r) => [r.key, Number(JSON.parse(JSON.stringify(r.value)))]));

  return {
    T: map.supplier_response_timeout_minutes ?? 50,
    piso: map.supplier_response_timeout_min_minutes ?? 20,
    respReserva: map.backup_response_estimate_minutes ?? 20,
  };
}

/**
 * Read backup cost threshold from ccm_configs.
 * @returns {Promise<number>} percentage (e.g. 10 = 10%)
 */
export async function getBackupCostThreshold() {
  const { data } = await db()
    .from("ccm_configs")
    .select("value")
    .eq("key", "backup_cost_threshold_pct")
    .eq("scope", "global")
    .maybeSingle();
  if (!data) return 15;
  return Number(JSON.parse(JSON.stringify(data.value))) || 15;
}

/**
 * Calculate effective timeout T for a supplier request.
 *
 * Pacote A formula (decisions 3/4):
 *   limite = minutesUntilCutoff - respReserva (reserve needs this much time)
 *   if limite >= T → T_efetivo = T (full timeout)
 *   if limite >= piso → T_efetivo = piso (compressed, backup still gets respReserva)
 *   else → no backup; T_efetivo = max available, up to T
 *
 * When flag V2 is OFF, legacy behavior: same function, old config values.
 *
 * @param {object} opts
 * @param {number} opts.T - configured timeout in minutes (50)
 * @param {number} opts.piso - minimum timeout in minutes (20)
 * @param {number} opts.respReserva - backup response time needed (20)
 * @param {number|null} opts.minutesUntilCutoff - business minutes until supplier cutoff
 * @returns {{T_efetivo: number, backupAt: number|null, simultaneous: boolean, reason: string}}
 */
export function calculateEffectiveTimeout({
  T,
  piso,
  respReserva,
  minutesUntilCutoff,
}) {
  if (minutesUntilCutoff == null || minutesUntilCutoff <= 0) {
    return {
      T_efetivo: T,
      backupAt: T,
      simultaneous: false,
      reason: "cutoff_unknown_using_config",
    };
  }

  const limite = minutesUntilCutoff - respReserva;

  if (limite >= T) {
    return { T_efetivo: T, backupAt: T, simultaneous: false, reason: "full_timeout" };
  }

  if (limite >= piso) {
    return { T_efetivo: limite, backupAt: limite, simultaneous: false, reason: "compressed_to_fit" };
  }

  // Not enough time for backup to respond meaningfully
  // Principal gets whatever time is available
  const available = Math.max(minutesUntilCutoff, piso);
  return {
    T_efetivo: Math.min(available, T),
    backupAt: null,
    simultaneous: false,
    reason: "no_backup_time",
  };
}

/**
 * Compute expires_at from now + T_efetivo minutes (wall-clock fallback).
 * @param {number} T_efetivo - minutes
 * @returns {string} ISO timestamp
 */
export function computeExpiresAt(T_efetivo) {
  const now = new Date();
  return new Date(now.getTime() + T_efetivo * 60 * 1000).toISOString();
}

/**
 * Compute expires_at using business time (Pacote A: business calendar).
 * Falls back to wall-clock if no business hours configured.
 *
 * @param {number} T_efetivo - business minutes
 * @param {object|null} businessHours - supplier business_hours map
 * @param {string[]} holidays
 * @returns {string} ISO timestamp
 */
export function computeExpiresAtBusiness(T_efetivo, businessHours = null, holidays = []) {
  const now = new Date();
  return addBusinessMinutes(now, T_efetivo, businessHours, holidays).toISOString();
}

/**
 * Pre-compute ladder step fire-at timestamps in business time.
 *
 * @param {Date} sentAt
 * @param {number} T_efetivo - total business minutes for the timeout
 * @param {object|null} businessHours
 * @param {string[]} holidays
 * @returns {Array<{step_minutes: number, fire_at: string}>}
 */
export function computeLadderSteps(sentAt, T_efetivo, businessHours = null, holidays = []) {
  const defaultSteps = [0, 10, 20, 30, 40];
  const validSteps = defaultSteps.filter((s) => s < T_efetivo);
  return computeLadderSchedule(sentAt, validSteps, businessHours, holidays);
}

/**
 * Fetch supplier's business hours and holidays.
 *
 * @param {string} supplierId
 * @returns {Promise<{businessHours: object|null, holidays: string[], cutoffTime: string|null}>}
 */
export async function getSupplierCalendar(supplierId) {
  const [termsResult, holidaysResult] = await Promise.all([
    db()
      .from("supplier_commercial_terms")
      .select("cutoff_time, business_hours")
      .eq("supplier_id", supplierId)
      .eq("active", true)
      .maybeSingle(),
    db()
      .from("holiday_calendars")
      .select("holiday_date")
      .gte("holiday_date", new Date().toISOString().slice(0, 10))
      .order("holiday_date", { ascending: true })
      .limit(365),
  ]);

  const terms = termsResult?.data;
  const holidays = (holidaysResult?.data || []).map((h) => h.holiday_date);

  return {
    businessHours: terms?.business_hours || null,
    holidays,
    cutoffTime: terms?.cutoff_time || null,
  };
}

/**
 * Calculate minutes between now and a supplier's next cutoff time.
 * Looks ahead up to 15 days (handles next-day orders, weekends, holidays).
 *
 * @param {string|null} cutoffTime - HH:MM format or null
 * @param {object} [opts] - optional config
 * @param {object} [opts.businessHours] - supplier business_hours map
 * @param {string[]} [opts.holidays] - holiday date strings (YYYY-MM-DD)
 * @param {boolean} [opts.useBusinessTime] - if true, returns business minutes (not wall-clock)
 * @returns {number|null} minutes until cutoff, or null if unknown
 */
export function minutesUntilCutoff(cutoffTime, opts = {}) {
  if (!cutoffTime || typeof cutoffTime !== "string") return null;
  if (!/^\d{1,2}:\d{2}$/.test(cutoffTime.trim())) return null;
  const [h, m] = cutoffTime.trim().split(":").map(Number);
  if (h > 23 || m > 59) return null;

  if (opts.useBusinessTime) {
    return businessMinutesUntilCutoff(
      cutoffTime,
      opts.businessHours || null,
      opts.holidays || [],
    );
  }

  const now = nowBR();
  const bh = opts.businessHours;
  const holidays = new Set(opts.holidays || []);

  for (let dayOffset = 0; dayOffset < 15; dayOffset++) {
    const candidate = new Date(now);
    candidate.setDate(candidate.getDate() + dayOffset);

    const dateStr = candidate.toISOString().slice(0, 10);
    if (holidays.has(dateStr)) continue;

    const jsDay = candidate.getDay();
    const isoDay = jsDay === 0 ? 7 : jsDay;

    if (bh && typeof bh === "object" && Object.keys(bh).length > 0) {
      const dayHours = bh[String(isoDay)];
      if (!dayHours || !dayHours.close) continue;
    }

    const cutoffDate = new Date(candidate);
    cutoffDate.setHours(h, m, 0, 0);

    if (dayOffset === 0 && cutoffDate <= now) continue;

    const diff = (cutoffDate.getTime() - now.getTime()) / (1000 * 60);
    return Math.floor(diff);
  }

  return null;
}
