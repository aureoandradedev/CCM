/**
 * Payment Cycle V2 — display helpers for customer-facing UI.
 *
 * Spec ref: "Relógio na tela — Tudo que é controlado por tempo mostra um relógio contando"
 * Spec ref: section 7.1 "relógio", section 7.2 "1ª/2ª chance"
 *
 * All functions are pure — no side effects, no DB calls.
 */

// ─── Types ──────────────────────────────────────────────────────────────

export interface PaymentAttemptState {
  v2: boolean;
  payment_deadline_at: string | null;
  shipping_cutoff_at: string | null;
  payment_status: string;
  pix_attempts: number;
  card_attempts: number;
  active_attempt: {
    id: string;
    method: string;
    attempt_number: number;
    phase: string;
    started_at: string;
    expires_at: string;
    status: string;
    authorized_at: string | null;
  } | null;
  config: Record<string, unknown>;
}

export type DeadlineUrgency = "normal" | "warning" | "critical";

// ─── Countdown ──────────────────────────────────────────────────────────

export function secondsUntil(isoDate: string | null | undefined, now: Date = new Date()): number {
  if (!isoDate) return 0;
  const target = new Date(isoDate);
  const diff = Math.floor((target.getTime() - now.getTime()) / 1000);
  return Math.max(0, diff);
}

export function formatCountdown(totalSeconds: number): string {
  if (totalSeconds <= 0) return "00:00";
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatCountdownLong(totalSeconds: number): string {
  if (totalSeconds <= 0) return "Expirado";
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  if (m === 0) return `${s}s`;
  if (s === 0) return `${m}min`;
  return `${m}min ${s}s`;
}

// ─── Deadline urgency ───────────────────────────────────────────────────

export function deadlineUrgency(secondsRemaining: number): DeadlineUrgency {
  if (secondsRemaining <= 0) return "critical";
  if (secondsRemaining <= 120) return "critical";
  if (secondsRemaining <= 300) return "warning";
  return "normal";
}

export function deadlineUrgencyTone(urgency: DeadlineUrgency): string {
  switch (urgency) {
    case "critical": return "text-brand-red";
    case "warning": return "text-brand-orange";
    case "normal": return "text-brand-green";
  }
}

// ─── Attempt labels ─────────────────────────────────────────────────────

export function attemptMethodLabel(method: string): string {
  if (method === "pix") return "Pix";
  if (method.startsWith("cartao")) return "Cartão";
  return method;
}

export function attemptChanceLabel(attemptNumber: number): string {
  if (attemptNumber === 1) return "1ª chance";
  if (attemptNumber === 2) return "2ª chance";
  return `${attemptNumber}ª chance`;
}

export function attemptsRemainingLabel(used: number, max: number = 2): string {
  const remaining = Math.max(0, max - used);
  if (remaining === 0) return "Nenhuma tentativa restante";
  if (remaining === 1) return "1 tentativa restante";
  return `${remaining} tentativas restantes`;
}

// ─── Payment deadline display ───────────────────────────────────────────

export function deadlineBannerText(
  state: PaymentAttemptState,
  now: Date = new Date(),
): { title: string; body: string; showClock: boolean } | null {
  if (!state.v2) return null;

  if (state.payment_status === "pago") return null;
  if (state.payment_status === "autorizado") {
    return {
      title: "Pagamento autorizado",
      body: "Seu pagamento foi autorizado e será capturado quando o pedido for confirmado pelo fornecedor.",
      showClock: false,
    };
  }

  const deadlineSecs = secondsUntil(state.payment_deadline_at, now);
  const cutoffSecs = secondsUntil(state.shipping_cutoff_at, now);
  const effectiveSecs = Math.min(deadlineSecs, cutoffSecs);

  if (effectiveSecs <= 0) {
    return {
      title: "O prazo para pagamento terminou",
      body: "Seus itens continuam salvos. Você pode refazer o pedido quando quiser.",
      showClock: false,
    };
  }

  const cutoffTime = state.shipping_cutoff_at
    ? new Date(state.shipping_cutoff_at).toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" })
    : null;

  if (cutoffSecs < deadlineSecs && cutoffTime) {
    return {
      title: "Pedido confirmado",
      body: `Preços e descontos garantidos até ${cutoffTime}. Pague agora para garantir o envio de hoje.`,
      showClock: true,
    };
  }

  return {
    title: "Pedido confirmado",
    body: "Preços e descontos garantidos. Pague dentro do prazo para concluir.",
    showClock: true,
  };
}

// ─── Active attempt display ─────────────────────────────────────────────

export function activeAttemptText(
  attempt: PaymentAttemptState["active_attempt"],
  now: Date = new Date(),
): { label: string; countdown: string; urgency: DeadlineUrgency } | null {
  if (!attempt) return null;
  if (attempt.status !== "active") return null;

  const secs = secondsUntil(attempt.expires_at, now);
  const method = attemptMethodLabel(attempt.method);
  const chance = attemptChanceLabel(attempt.attempt_number);

  return {
    label: `${method} · ${chance}`,
    countdown: formatCountdown(secs),
    urgency: deadlineUrgency(secs),
  };
}

// ─── Reorder eligibility ────────────────────────────────────────────────

export const REORDER_ELIGIBLE_CANCEL_EVENTS = [
  "payment_deadline_expired",
  "cutoff_no_payment",
  "reconciliation_not_paid_cancelled",
] as const;

export function isReorderEligible(
  orderStatus: string,
  orderEvents: { type: string }[],
): boolean {
  if (orderStatus !== "cancelado") return false;
  return orderEvents.some((e) =>
    (REORDER_ELIGIBLE_CANCEL_EVENTS as readonly string[]).includes(e.type),
  );
}

export function reorderBannerText(): { title: string; body: string; cta: string } {
  return {
    title: "Prazo de pagamento encerrado",
    body: "Seus itens continuam salvos. Refaça o pedido para comprar novamente, com os preços atualizados.",
    cta: "Refazer pedido",
  };
}
