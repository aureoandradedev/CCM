/** Rótulos e helpers de pedido compartilhados entre conta do cliente e admin. */

export const ORDER_STATUS = {
  "aguardando-confirmacao": { label: "Aguardando confirmação dos fornecedores", tone: "orange" },
  "aguardando-pagamento": { label: "Aguardando pagamento", tone: "yellow" },
  "em-separacao": { label: "Em separação", tone: "blue" },
  separados: { label: "Separado / em entrega", tone: "navy" },
  "pagamento-pendente": { label: "Pagamento pendente", tone: "orange" },
  pagos: { label: "Finalizado", tone: "green" },
  arquivados: { label: "Arquivado", tone: "slate" },
  cancelado: { label: "Cancelado", tone: "red" },
} as const;

export type OrderStatus = keyof typeof ORDER_STATUS;

export const PAYMENT_STATUS = {
  pendente: { label: "Pendente", tone: "yellow" },
  autorizado: { label: "Autorizado", tone: "blue" },
  pago: { label: "Pago", tone: "green" },
  negado: { label: "Negado", tone: "red" },
  estornado: { label: "Estornado", tone: "slate" },
} as const;

export const PAYMENT_METHOD_LABEL: Record<string, string> = {
  pix: "Pix",
  "cartao-pendente": "Cartão (aguardando)",
  "cartao-credito": "Cartão de crédito",
  "cartao-debito": "Cartão de débito",
  "na-entrega": "Na entrega",
  boleto: "Boleto",
  faturado: "Faturado",
};

export const TONE_CLASS: Record<string, string> = {
  yellow: "bg-brand-yellow-soft text-brand-navy",
  blue: "bg-brand-blue/10 text-brand-blue",
  navy: "bg-brand-navy text-white",
  orange: "bg-brand-orange-soft text-brand-orange",
  green: "bg-brand-green-soft text-brand-green",
  slate: "bg-muted text-brand-ink-soft",
  red: "bg-brand-red/10 text-brand-red",
};

export function statusLabel(s: string): { label: string; tone: string } {
  return (ORDER_STATUS as Record<string, { label: string; tone: string }>)[s] ?? { label: s, tone: "slate" };
}
export function paymentLabel(s: string): { label: string; tone: string } {
  return (PAYMENT_STATUS as Record<string, { label: string; tone: string }>)[s] ?? { label: s, tone: "slate" };
}
export function methodLabel(m: string | null | undefined): string {
  if (!m) return "A definir";
  return PAYMENT_METHOD_LABEL[m] ?? m;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
}
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

export interface OrderRow {
  id: string;
  code: string;
  created_at: string;
  order_status: string;
  payment_status: string;
  payment_method: string | null;
  total_centavos: number;
  subtotal_centavos: number;
  discount_centavos: number;
  freight_centavos: number;
  wholesale_savings_centavos: number;
  items_count: number;
  delivery_method: string;
  customer: { name: string; document: string; phone: string; email: string };
  address: { cep: string; street: string; number: string; complement?: string | null; district: string; city: string; state: string; reference?: string | null } | null;
  pricing_version: number;
  paid_at: string | null;
  notes: string | null;
  cash_pending?: boolean;
  refund_status?: string | null;
  revenue_excluded?: boolean;
  revenue_excluded_reason?: string | null;
  payment_provider?: string | null;
  cielo_payment_id?: string | null;
  pix_expires_at?: string | null;
  supplier_ids?: string[];
  origin?: string;
  customer_acceptance_required?: boolean;
  customer_accepted_at?: string | null;
  address_id?: string | null;
  discount_commercial_centavos?: number;
  discount_credit_centavos?: number;
  result_locked_at?: string | null;
  result_lock_id?: string | null;
  card_captured_amount_centavos?: number | null;
}

export type FulfillmentStatus = 'aguardando_fornecedor' | 'atendido' | 'complemento_pendente' | 'removido';

export interface OrderItemRow {
  id: string;
  product_id: string | null;
  supplier_id: string | null;
  shipment_id: string | null;
  name: string;
  sku: string | null;
  image: string | null;
  unit: string;
  qty: number;
  price_tier: string;
  unit_price_centavos: number;
  retail_price_centavos: number;
  line_centavos: number;
  supplier_cost_centavos?: number | null;
  supplier_offer_id?: string | null;
  master_product_id?: string | null;
  qty_confirmed?: number | null;
  confirmed_by?: string | null;
  confirmed_at?: string | null;
  removal_reason?: string | null;
  fulfillment_status?: FulfillmentStatus | null;
  residual_qty?: number | null;
  queue_failed_rounds?: number;
}

export type RefundStatus = 'requested' | 'processing' | 'completed' | 'failed' | 'uncertain' | 'reconciled';

export interface RefundRow {
  id: string;
  order_id: string;
  payment_attempt_id: string | null;
  provider_payment_id: string | null;
  seq: number;
  source_type: 'supplier_reduction' | 'manual' | 'overpayment' | 'partial_capture_excess';
  source_id: string | null;
  source_idempotency_key: string;
  amount_centavos: number;
  status: RefundStatus;
  requested_at: string;
  processing_at: string | null;
  completed_at: string | null;
  failed_at: string | null;
  uncertain_at: string | null;
  reconciled_at: string | null;
  provider_refund_id: string | null;
  provider_voided_before_centavos: number | null;
  provider_expected_after_centavos: number | null;
  error_detail: string | null;
  reconciliation_data: Record<string, unknown> | null;
  notes: string | null;
}

export type ShipmentStatus =
  | "aguardando_disponibilidade"
  | "preparando"
  | "pronto_para_envio"
  | "pronto_para_retirada"
  | "enviado"
  | "entregue"
  | "cancelado";

export const SHIPMENT_STATUS: Record<ShipmentStatus, { label: string; tone: string }> = {
  aguardando_disponibilidade: { label: "Aguardando disponibilidade", tone: "yellow" },
  preparando: { label: "Preparando", tone: "blue" },
  pronto_para_envio: { label: "Pronto para envio", tone: "navy" },
  pronto_para_retirada: { label: "Pronto para retirada", tone: "navy" },
  enviado: { label: "Enviado", tone: "navy" },
  entregue: { label: "Entregue", tone: "green" },
  cancelado: { label: "Cancelado", tone: "red" },
};

export interface OrderShipmentRow {
  id: string;
  order_id: string;
  sequence: number;
  status: ShipmentStatus;
  delivery_method: string;
  available_from: string | null;
  promised_from: string | null;
  promised_to: string | null;
  freight_centavos: number;
  tracking_code: string | null;
  carrier: string | null;
  shipped_at: string | null;
  delivered_at: string | null;
  assigned_to: string | null;
  created_at: string;
  updated_at: string;
}

export function shipmentStatusLabel(s: string): { label: string; tone: string } {
  return (SHIPMENT_STATUS as Record<string, { label: string; tone: string }>)[s] ?? { label: s, tone: "slate" };
}

// ─── CCM display types (Etapa 6) ─────────────────────────────────────────

export interface CcmOrderDisplay {
  enabled: boolean;
  hasCcm: boolean;
  isCcmOnly: boolean;
  hasShortfall: boolean;
  items: CcmItemDisplay[];
  fetchError?: boolean;
}

export interface CcmItemDisplay {
  orderItemId: string;
  ccmQty: number;
  supplierQty: number;
  totalQty: number;
  customerLabel?: string | null;
}

// ─── Queue offer types (Pacote B) ────────────────────────────────────────

export type QueueOfferStatus =
  | "pending"
  | "accepted"
  | "declined"
  | "expired"
  | "adjustment_in_progress"
  | "completed"
  | "cancelled";

export interface QueueOfferRow {
  id: string;
  queue_id: string;
  order_id: string;
  order_item_id: string;
  qty_offered: number;
  qty_accepted: number | null;
  status: QueueOfferStatus;
  offer_expires_at: string;
  adjustment_expires_at: string | null;
  payment_cycle_id: string | null;
  created_at: string;
}

export const QUEUE_OFFER_STATUS: Record<QueueOfferStatus, { label: string; tone: string }> = {
  pending: { label: "Oferta pendente", tone: "orange" },
  accepted: { label: "Aceita — ajustando", tone: "blue" },
  declined: { label: "Recusada", tone: "slate" },
  expired: { label: "Expirada", tone: "red" },
  adjustment_in_progress: { label: "Ajuste em andamento", tone: "blue" },
  completed: { label: "Concluída", tone: "green" },
  cancelled: { label: "Cancelada", tone: "slate" },
};

export const ORDER_COLUMNS =
  "id, code, created_at, order_status, payment_status, payment_method, total_centavos, subtotal_centavos, discount_centavos, freight_centavos, wholesale_savings_centavos, items_count, delivery_method, customer, address, pricing_version, paid_at, notes, cash_pending, refund_status, revenue_excluded, revenue_excluded_reason, payment_provider, cielo_payment_id, pix_expires_at, supplier_ids, origin, customer_acceptance_required, customer_accepted_at, address_id, discount_commercial_centavos, discount_credit_centavos, result_locked_at, result_lock_id";

export const CUSTOMER_ORDER_COLUMNS =
  "id, code, created_at, order_status, payment_status, payment_method, total_centavos, subtotal_centavos, discount_centavos, freight_centavos, wholesale_savings_centavos, items_count, delivery_method, customer, address, pricing_version, paid_at, notes, cash_pending, refund_status, pix_expires_at, origin, customer_acceptance_required, customer_accepted_at, address_id, discount_commercial_centavos, discount_credit_centavos";

export const CUSTOMER_ITEM_COLUMNS =
  "id, product_id, shipment_id, name, sku, image, unit, qty, price_tier, unit_price_centavos, retail_price_centavos, line_centavos, qty_confirmed, removal_reason";

export const INTERNAL_ORDER_FIELDS = [
  "supplier_ids",
  "result_locked_at",
  "result_lock_id",
  "revenue_excluded",
  "revenue_excluded_reason",
  "payment_provider",
  "cielo_payment_id",
] as const;

export const INTERNAL_ITEM_FIELDS = [
  "supplier_cost_centavos",
  "cost_confirmed_centavos",
  "supplier_id",
  "supplier_offer_id",
  "master_product_id",
  "confirmed_by",
  "confirmed_at",
  "fulfillment_status",
  "residual_qty",
  "queue_failed_rounds",
] as const;
