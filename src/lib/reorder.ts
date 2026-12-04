/**
 * Reorder — pure helpers for the "Refazer Pedido" flow (Pacote A, Fase 6).
 *
 * Spec 7.1: items preserved on deadline cancel; "Refazer pedido" creates new order.
 * Spec 7.4: prices follow the platform, shown item by item before paying.
 */

// ─── Types ──────────────────────────────────────────────────────────────

export interface ReorderItem {
  product_id: string;
  name: string;
  sku: string | null;
  image: string | null;
  unit: string;
  qty: number;
  price_tier: "retail" | "wholesale";
  current_unit_price_centavos: number;
  current_retail_price_centavos: number;
  current_line_centavos: number;
  original_unit_price_centavos: number;
  original_line_centavos: number;
  price_changed: boolean;
}

export interface PriceChange {
  product_id: string;
  name: string;
  qty: number;
  original_unit_centavos: number;
  current_unit_centavos: number;
  diff_centavos: number;
  original_line_centavos: number;
  current_line_centavos: number;
}

export interface UnavailableItem {
  product_id: string;
  name: string;
  reason: "indisponivel" | "esgotado";
}

export interface ReorderPrepareResult {
  ok: true;
  original_order_id: string;
  original_code: string;
  delivery_method: string;
  customer: Record<string, unknown>;
  address: Record<string, unknown> | null;
  address_id: string | null;
  items: ReorderItem[];
  unavailable: UnavailableItem[];
  price_changes: PriceChange[];
  has_price_changes: boolean;
  has_unavailable: boolean;
}

// ─── Pure helpers ───────────────────────────────────────────────────────

export function reorderSubtotal(items: ReorderItem[]): number {
  return items.reduce((sum, i) => sum + i.current_line_centavos, 0);
}

export function reorderOriginalSubtotal(items: ReorderItem[]): number {
  return items.reduce((sum, i) => sum + i.original_line_centavos, 0);
}

export function reorderTotalDiff(items: ReorderItem[]): number {
  return reorderSubtotal(items) - reorderOriginalSubtotal(items);
}

export type ReorderDiffDirection = "up" | "down" | "same";

export function priceDiffDirection(change: PriceChange): ReorderDiffDirection {
  if (change.diff_centavos > 0) return "up";
  if (change.diff_centavos < 0) return "down";
  return "same";
}

export function priceDiffLabel(change: PriceChange): string {
  const dir = priceDiffDirection(change);
  const abs = Math.abs(change.diff_centavos);
  const formatted = (abs / 100).toFixed(2).replace(".", ",");
  if (dir === "up") return `+R$ ${formatted}`;
  if (dir === "down") return `-R$ ${formatted}`;
  return "sem alteração";
}

export function unavailableLabel(reason: UnavailableItem["reason"]): string {
  if (reason === "esgotado") return "Produto esgotado";
  return "Produto indisponível";
}

export const REORDER_ELIGIBLE_EVENTS = [
  "payment_deadline_expired",
  "cutoff_no_payment",
  "reconciliation_not_paid_cancelled",
] as const;
