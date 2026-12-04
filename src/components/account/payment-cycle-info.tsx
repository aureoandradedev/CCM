"use client";

import { Clock, AlertTriangle } from "lucide-react";
import { useEffect, useState, useCallback } from "react";

import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  type PaymentAttemptState,
  secondsUntil,
  formatCountdown,
  deadlineUrgency,
  deadlineUrgencyTone,
  deadlineBannerText,
  activeAttemptText,
  attemptMethodLabel,
  attemptsRemainingLabel,
} from "@/lib/payment-cycle-display";

interface Props {
  orderId: string;
  orderStatus: string;
  paymentStatus: string;
}

export function PaymentCycleInfo({ orderId, orderStatus, paymentStatus }: Props) {
  const [state, setState] = useState<PaymentAttemptState | null>(null);
  const [now, setNow] = useState(() => new Date());

  const shouldFetch = orderStatus === "aguardando-pagamento" && paymentStatus !== "pago";

  const fetchState = useCallback(async () => {
    if (!shouldFetch) return;
    try {
      const res = await apiFetch<PaymentAttemptState>(`/payment-state/${orderId}`);
      if (res.v2) setState(res);
    } catch {
      // Silently fail — component just won't render
    }
  }, [orderId, shouldFetch]);

  useEffect(() => {
    fetchState();
  }, [fetchState]);

  useEffect(() => {
    if (!state) return;
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, [state]);

  // Refetch every 30s to pick up backend state changes
  useEffect(() => {
    if (!state) return;
    const id = setInterval(fetchState, 30_000);
    return () => clearInterval(id);
  }, [state, fetchState]);

  if (!state) return null;

  const banner = deadlineBannerText(state, now);
  if (!banner) return null;

  const deadlineSecs = Math.min(
    secondsUntil(state.payment_deadline_at, now),
    secondsUntil(state.shipping_cutoff_at, now),
  );
  const urgency = deadlineUrgency(deadlineSecs);
  const urgencyClass = deadlineUrgencyTone(urgency);
  const attempt = activeAttemptText(state.active_attempt, now);

  return (
    <div className="rounded-2xl border border-brand-line bg-card p-4 md:p-5">
      <div className="flex items-start gap-3">
        {banner.showClock ? (
          <Clock className={cn("mt-0.5 size-5 shrink-0", urgencyClass)} />
        ) : (
          <AlertTriangle className="mt-0.5 size-5 shrink-0 text-brand-orange" />
        )}
        <div className="min-w-0 flex-1">
          <p className="font-heading font-bold text-brand-navy">{banner.title}</p>
          <p className="mt-0.5 text-sm text-brand-ink-soft">{banner.body}</p>

          {banner.showClock && deadlineSecs > 0 ? (
            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-brand-ink-soft">Prazo:</span>
                <span className={cn("font-mono text-lg font-bold tabular-nums", urgencyClass)}>
                  {formatCountdown(deadlineSecs)}
                </span>
              </div>
              {attempt ? (
                <div className="flex items-center gap-2 rounded-lg bg-muted px-3 py-1.5">
                  <span className="text-xs font-semibold text-brand-ink">{attempt.label}</span>
                  <span className={cn("font-mono text-sm font-bold tabular-nums", deadlineUrgencyTone(attempt.urgency))}>
                    {attempt.countdown}
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          {state.pix_attempts > 0 || state.card_attempts > 0 ? (
            <div className="mt-2 flex flex-wrap gap-3 text-xs text-brand-ink-soft">
              {state.pix_attempts > 0 ? (
                <span>{attemptMethodLabel("pix")}: {attemptsRemainingLabel(state.pix_attempts)}</span>
              ) : null}
              {state.card_attempts > 0 ? (
                <span>{attemptMethodLabel("cartao")}: {attemptsRemainingLabel(state.card_attempts)}</span>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
