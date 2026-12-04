/**
 * Payment Cycle V2 — pure business rules from CCM_Registro_de_Decisoes (04/12/2026).
 *
 * Source of truth: decisoes.mjs (gestor's reference implementation).
 * These functions use "minutes of day" arithmetic for deterministic testing.
 * Integration code converts to/from real timestamps before calling these.
 */

// ─── Config (all values are configurable in ccm_configs) ─────────────────

export interface PaymentCycleConfig {
  T: number;             // supplier_response_timeout_minutes (50)
  piso: number;          // supplier_response_timeout_min_minutes (20)
  respReserva: number;   // backup_response_minutes (20)
  prazoPagar: number;    // customer_payment_window_minutes (40)
}

export const DEFAULT_CONFIG: PaymentCycleConfig = {
  T: 50,
  piso: 20,
  respReserva: 20,
  prazoPagar: 40,
};

export interface AttemptConfig {
  pix: [number, number, number];    // [attempt1, interval, attempt2] = [4, 2, 4]
  cartao: [number, number, number]; // [attempt1, interval, attempt2] = [5, 2, 5]
}

export const DEFAULT_ATTEMPT_CONFIG: AttemptConfig = {
  pix: [4, 2, 4],
  cartao: [5, 2, 5],
};

// ─── Decisão 3/4: chamadaReserva ─────────────────────────────────────────

/**
 * Minute-of-day when backup supplier should be called. null = no backup.
 *
 * Rules (04/12 spec, decisions 3 & 4):
 *   limite = envio - respReserva
 *   if chegada + T <= limite → chegada + T (full timeout)
 *   if chegada + piso <= limite → chegada + piso (compressed, but backup still gets respReserva)
 *   else → null (no backup; only principal)
 */
export function chamadaReserva(
  chegada: number,
  envio: number,
  c: PaymentCycleConfig = DEFAULT_CONFIG,
): number | null {
  const limite = envio - c.respReserva;
  if (chegada + c.T <= limite) return chegada + c.T;
  if (chegada + c.piso <= limite) return chegada + c.piso;
  return null;
}

// ─── Decisão 7: dataPior ─────────────────────────────────────────────────

export type DateDecision = "troca_sem_avisar" | "nova_data" | "retira_item";

export function dataPior(input: {
  mesmaData: boolean;
  resposta?: string | null;
}): DateDecision {
  if (input.mesmaData) return "troca_sem_avisar";
  if (input.resposta === "retirar") return "retira_item";
  return "nova_data";
}

// ─── Decisão 8: frete (proration) ────────────────────────────────────────

export interface FreteInput {
  id: string;
  custo: number;
  resultado: number;
}

export interface FreteOutput {
  id: string;
  parte: number;
  autorizar: boolean;
}

export function frete(freteTotal: number, pedidos: FreteInput[]): FreteOutput[] {
  const tot = pedidos.reduce((s, p) => s + p.custo, 0);
  let acum = 0;
  return pedidos.map((p, i) => {
    const parte =
      i === pedidos.length - 1
        ? +((freteTotal - acum).toFixed(2))
        : +((freteTotal * p.custo / tot).toFixed(2));
    acum += parte;
    return { id: p.id, parte, autorizar: p.resultado < parte };
  });
}

// ─── Decisão 9: vencimento ───────────────────────────────────────────────

/**
 * Payment attempt expiration: never past shipping cutoff.
 * gerou = minute attempt was created
 * minutos = attempt duration
 * envio = shipping cutoff (minute of day)
 */
export function vencimento(gerou: number, minutos: number, envio: number): number {
  return Math.min(gerou + minutos, envio);
}

// ─── Decisão 10: fechamento ──────────────────────────────────────────────

export interface PagamentoFechamento {
  id: number;
  banco: "pago" | "processando" | "aberto";
  confirmaEm?: number | null;
}

export interface FechamentoResult {
  entra: number[];
  fora: number[];
  fechouAs: number;
}

/**
 * Active bank query at shipping cutoff.
 * - pago → entra
 * - processando with confirmaEm <= envio + espera → entra (wait up to grace period)
 * - otherwise → fora
 */
export function fechamento(
  pagamentos: PagamentoFechamento[],
  envio: number,
  espera = 2,
): FechamentoResult {
  const entra: number[] = [];
  const fora: number[] = [];
  for (const p of pagamentos) {
    if (p.banco === "pago") {
      entra.push(p.id);
    } else if (
      p.banco === "processando" &&
      p.confirmaEm != null &&
      p.confirmaEm <= envio + espera
    ) {
      entra.push(p.id);
    } else {
      fora.push(p.id);
    }
  }
  return {
    entra,
    fora,
    fechouAs: pagamentos.some((p) => p.banco === "processando")
      ? envio + espera
      : envio,
  };
}

// ─── Decisão 11: prazoPagamento ──────────────────────────────────────────

/**
 * Payment deadline for order.
 * confirmado = minute supplier confirmed
 * envio = shipping cutoff
 * pagamentoAbertoAte = if a payment attempt is open and extends past the deadline
 */
export function prazoPagamento(
  confirmado: number,
  envio: number,
  pagamentoAbertoAte: number | null = null,
  c: PaymentCycleConfig = DEFAULT_CONFIG,
): number {
  const prazo = Math.min(confirmado + c.prazoPagar, envio);
  return pagamentoAbertoAte && pagamentoAbertoAte > prazo
    ? Math.min(pagamentoAbertoAte, envio)
    : prazo;
}

// ─── Decisão entregaParte ────────────────────────────────────────────────

export function entregaParte(
  diaUltimaParte: number,
  rotasRegiao: number[],
): { estoque: number; resto: number } {
  const antes = rotasRegiao
    .filter((d) => d < diaUltimaParte)
    .sort((a, b) => a - b);
  return antes.length
    ? { estoque: antes[0], resto: diaUltimaParte }
    : { estoque: diaUltimaParte, resto: diaUltimaParte };
}

// ─── Attempt chance calculation ──────────────────────────────────────────

export type PaymentMethod = "pix" | "cartao";

/**
 * Total minutes for all attempts of a method.
 * Pix: 4 + 2 + 4 = 10; Cartão: 5 + 2 + 5 = 12
 */
export function travaTotal(
  forma: PaymentMethod,
  cfg: AttemptConfig = DEFAULT_ATTEMPT_CONFIG,
): number {
  const slots = cfg[forma];
  return slots[0] + slots[1] + slots[2];
}

/**
 * Calculate expiration for a specific attempt.
 * attemptNumber: 1 or 2
 * gerou: minute the attempt started
 * envio: shipping cutoff (hard cap)
 */
export function attemptExpiration(
  forma: PaymentMethod,
  attemptNumber: 1 | 2,
  gerou: number,
  envio: number,
  cfg: AttemptConfig = DEFAULT_ATTEMPT_CONFIG,
): number {
  const slots = cfg[forma];
  const duration = attemptNumber === 1 ? slots[0] : slots[2];
  return vencimento(gerou, duration, envio);
}

/**
 * Earliest minute a retry can start after attempt 1 ends/fails.
 */
export function retryEarliestStart(
  forma: PaymentMethod,
  attempt1End: number,
  cfg: AttemptConfig = DEFAULT_ATTEMPT_CONFIG,
): number {
  return attempt1End + cfg[forma][1];
}

/**
 * Can a new attempt start given the current state?
 * Checks: within payment deadline, within shipping cutoff, attempts remaining.
 */
export function canStartAttempt(
  forma: PaymentMethod,
  attemptNumber: number,
  now: number,
  deadline: number,
  envio: number,
): boolean {
  if (attemptNumber > 2) return false;
  if (now >= envio) return false;
  if (attemptNumber === 1 && now >= deadline) return false;
  return true;
}
