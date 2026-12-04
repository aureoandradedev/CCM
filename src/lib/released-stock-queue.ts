/**
 * Released stock queue — pure functions for Pacote B queue logic.
 * Mirrors SQL RPC behavior for testability and frontend display.
 *
 * Key invariants:
 *  - FIFO by orders.created_at
 *  - 3-min offer timeout, 3-min adjustment timeout (configurable)
 *  - 2-round rule: after max_failed_rounds, go to end of queue or no-lock
 *  - Payment always wins race vs queue adjustment
 *  - payment_cycle_id preserves old attempts (Correção 2)
 */

export interface QueueConfig {
  offer_timeout_minutes: number;
  adjustment_timeout_minutes: number;
  max_failed_rounds: number;
}

export const DEFAULT_QUEUE_CONFIG: QueueConfig = {
  offer_timeout_minutes: 3,
  adjustment_timeout_minutes: 3,
  max_failed_rounds: 2,
};

export interface QueueCandidate {
  order_item_id: string;
  order_id: string;
  created_at: number;
  qty_needed: number;
  queue_failed_rounds: number;
  has_active_offer: boolean;
}

export interface QueueOffer {
  candidate: string;
  qty_offered: number;
  from: number;
  until: number;
}

export function selectFifoCandidates(
  candidates: QueueCandidate[],
  qty_available: number,
  config: QueueConfig = DEFAULT_QUEUE_CONFIG,
): QueueOffer[] {
  if (qty_available <= 0 || candidates.length === 0) return [];

  const eligible = candidates.filter((c) => !c.has_active_offer);
  if (eligible.length === 0) return [];

  const hasUnder = eligible.some((c) => c.queue_failed_rounds < config.max_failed_rounds);

  const sorted = [...eligible].sort((a, b) => {
    const aOver = a.queue_failed_rounds >= config.max_failed_rounds ? 1 : 0;
    const bOver = b.queue_failed_rounds >= config.max_failed_rounds ? 1 : 0;
    if (hasUnder && aOver !== bOver) return aOver - bOver;
    return a.created_at - b.created_at;
  });

  let remaining = qty_available;
  const offers: QueueOffer[] = [];
  let t = 0;

  for (const c of sorted) {
    if (remaining <= 0) break;
    const qty = Math.min(remaining, c.qty_needed);
    offers.push({
      candidate: c.order_item_id,
      qty_offered: qty,
      from: t,
      until: t + config.offer_timeout_minutes,
    });
    remaining -= qty;
    t += config.offer_timeout_minutes;
  }

  return offers;
}

export function adjustLine(
  wanted: number,
  current_stock: number,
  freed: number,
): { new_stock: number; remaining_supplier: number; surplus: number } {
  const need_from_supplier = wanted - current_stock;
  const takes = Math.min(freed, need_from_supplier);
  return {
    new_stock: current_stock + takes,
    remaining_supplier: need_from_supplier - takes,
    surplus: freed - takes,
  };
}

export function pixRaceResolution(pix_already_paid: boolean): {
  action: "keep_paid" | "cancel_pix_adjust";
  freed_stock: "back_to_queue" | "held_during_adjustment";
} {
  if (pix_already_paid) {
    return { action: "keep_paid", freed_stock: "back_to_queue" };
  }
  return { action: "cancel_pix_adjust", freed_stock: "held_during_adjustment" };
}

export function noLockDisplay(
  wanted: number,
  available: number,
): { today: number; later: number; locked: false; warning: string } {
  const today = Math.min(wanted, available);
  return {
    today,
    later: wanted - today,
    locked: false,
    warning: "Sem reserva: se outro cliente pagar antes, ajustamos seu pedido e avisamos.",
  };
}

export function payWithoutLock(
  free_stock: number,
  qty: number,
): { from_stock: number; to_supplier: number; notify: boolean } {
  const fromStock = Math.min(free_stock, qty);
  return {
    from_stock: fromStock,
    to_supplier: qty - fromStock,
    notify: qty - fromStock > 0,
  };
}

export type OfferResponse = "accept" | "decline";

export interface FifoEntry {
  customer: string;
  added_at: number;
  needs: number;
  response: OfferResponse | null;
  responded_at: number | null;
}

export interface OfferLogEntry {
  customer: string;
  offered: number;
  from: number;
  until: number;
  accepted: boolean;
}

export function offerInQueue(
  freed: number,
  queue: FifoEntry[],
  start: number,
  timeout: number = 3,
): { log: OfferLogEntry[]; free_for_all: number; free_since: number } {
  const sorted = [...queue].sort((a, b) => a.added_at - b.added_at);
  let remaining = freed;
  let t = start;
  const log: OfferLogEntry[] = [];

  for (const entry of sorted) {
    if (remaining <= 0) break;
    const qty = Math.min(remaining, entry.needs);
    const accepted =
      entry.response === "accept" &&
      entry.responded_at !== null &&
      entry.responded_at - t <= timeout;
    const end =
      entry.response && entry.responded_at !== null && entry.responded_at - t <= timeout
        ? entry.responded_at
        : t + timeout;

    log.push({
      customer: entry.customer,
      offered: qty,
      from: t,
      until: t + timeout,
      accepted,
    });

    if (accepted) remaining -= qty;
    t = end;
  }

  return { log, free_for_all: remaining, free_since: t };
}
