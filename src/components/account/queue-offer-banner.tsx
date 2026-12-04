"use client";

import { Clock, Check, X, Package } from "lucide-react";
import { useEffect, useState, useCallback, useTransition } from "react";

import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { formatUnit } from "@/lib/utils/format";
import {
  secondsUntil,
  formatCountdown,
  deadlineUrgency,
  deadlineUrgencyTone,
} from "@/lib/payment-cycle-display";
import type { QueueOfferRow, OrderItemRow } from "@/lib/orders";
import { QUEUE_OFFER_STATUS } from "@/lib/orders";

interface Props {
  orderId: string;
  offers: QueueOfferRow[];
  items: OrderItemRow[];
}

export function QueueOfferBanner({ orderId, offers: initialOffers, items }: Props) {
  const [offers, setOffers] = useState(initialOffers);
  const [now, setNow] = useState(() => new Date());
  const [pending, startTransition] = useTransition();

  const activeOffers = offers.filter((o) => o.status === "pending" || o.status === "accepted");
  const hasActive = activeOffers.length > 0;

  useEffect(() => {
    if (!hasActive) return;
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, [hasActive]);

  useEffect(() => {
    if (!hasActive) return;
    const id = setInterval(async () => {
      try {
        const res = await apiFetch<{ offers: QueueOfferRow[] }>(`/queue-offers/${orderId}`);
        if (res.offers) setOffers(res.offers);
      } catch { /* silent */ }
    }, 15_000);
    return () => clearInterval(id);
  }, [orderId, hasActive]);

  const respond = useCallback((offerId: string, response: "accept" | "decline", acceptedQty?: number) => {
    startTransition(async () => {
      try {
        await apiFetch("/outbox/respond-queue-offer", {
          method: "POST",
          body: JSON.stringify({ offerId, response, acceptedQty }),
        });
        const res = await apiFetch<{ offers: QueueOfferRow[] }>(`/queue-offers/${orderId}`);
        if (res.offers) setOffers(res.offers);
      } catch { /* silent */ }
    });
  }, [orderId]);

  if (offers.length === 0) return null;

  const itemMap = new Map(items.map((i) => [i.id, i]));

  const pendingOffers = offers.filter((o) => o.status === "pending");
  const adjustmentOffers = offers.filter((o) => o.status === "accepted" || o.status === "adjustment_in_progress");
  const completedOffers = offers.filter((o) => o.status === "completed");
  const expiredOrDeclined = offers.filter((o) => o.status === "expired" || o.status === "declined" || o.status === "cancelled");

  return (
    <div className="space-y-3">
      {pendingOffers.map((offer) => (
        <PendingOfferCard
          key={offer.id}
          offer={offer}
          item={itemMap.get(offer.order_item_id)}
          now={now}
          onRespond={respond}
          disabled={pending}
        />
      ))}

      {adjustmentOffers.map((offer) => (
        <AdjustmentCard
          key={offer.id}
          offer={offer}
          item={itemMap.get(offer.order_item_id)}
          now={now}
        />
      ))}

      {completedOffers.length > 0 ? (
        <div className="rounded-2xl border border-brand-green/30 bg-brand-green-soft p-4">
          <p className="text-sm font-semibold text-brand-green">
            {completedOffers.length === 1 ? "Oferta concluída" : `${completedOffers.length} ofertas concluídas`}
            {" — estoque ajustado ao seu pedido."}
          </p>
        </div>
      ) : null}

      {expiredOrDeclined.length > 0 ? (
        <details className="rounded-2xl border border-brand-line bg-muted p-4">
          <summary className="cursor-pointer text-sm text-brand-ink-soft">
            {expiredOrDeclined.length} oferta{expiredOrDeclined.length > 1 ? "s" : ""} encerrada{expiredOrDeclined.length > 1 ? "s" : ""}
          </summary>
          <ul className="mt-2 space-y-1">
            {expiredOrDeclined.map((o) => {
              const item = itemMap.get(o.order_item_id);
              const st = QUEUE_OFFER_STATUS[o.status] ?? { label: o.status, tone: "slate" };
              return (
                <li key={o.id} className="flex items-center gap-2 text-sm text-brand-ink-soft">
                  <span className="font-medium">{item?.name ?? "Item"}</span>
                  <span>· {o.qty_offered} {item ? formatUnit(item.unit) : "un"}</span>
                  <span className="text-xs">· {st.label}</span>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

function PendingOfferCard({
  offer,
  item,
  now,
  onRespond,
  disabled,
}: {
  offer: QueueOfferRow;
  item?: OrderItemRow;
  now: Date;
  onRespond: (id: string, r: "accept" | "decline", qty?: number) => void;
  disabled: boolean;
}) {
  const [partialMode, setPartialMode] = useState(false);
  const [partialQty, setPartialQty] = useState(offer.qty_offered);

  const secs = secondsUntil(offer.offer_expires_at, now);
  const urgency = deadlineUrgency(secs);
  const urgencyClass = deadlineUrgencyTone(urgency);
  const expired = secs <= 0;
  const name = item?.name ?? "Item";
  const unit = item ? formatUnit(item.unit) : "un";

  return (
    <div className="rounded-2xl border border-brand-blue/30 bg-brand-blue/5 p-4 md:p-5">
      <div className="flex items-start gap-3">
        <Package className="mt-0.5 size-5 shrink-0 text-brand-blue" />
        <div className="min-w-0 flex-1">
          <p className="font-heading font-bold text-brand-navy">Estoque liberado para você</p>
          <p className="mt-1 text-sm text-brand-ink">
            <span className="font-semibold">{offer.qty_offered} {unit}</span> de <span className="font-medium">{name}</span> ficou disponível.
          </p>

          {!expired ? (
            <div className="mt-3 flex items-center gap-2">
              <Clock className={cn("size-4", urgencyClass)} />
              <span className="text-xs font-medium text-brand-ink-soft">Expira em</span>
              <span className={cn("font-mono text-lg font-bold tabular-nums", urgencyClass)}>
                {formatCountdown(secs)}
              </span>
            </div>
          ) : (
            <p className="mt-2 text-sm font-semibold text-brand-red">Oferta expirada</p>
          )}

          {!expired ? (
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={disabled}
                onClick={() => onRespond(offer.id, "accept")}
                className="inline-flex items-center gap-1.5 rounded-lg bg-brand-green px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-green/90 disabled:opacity-50"
              >
                <Check className="size-4" /> Aceitar {offer.qty_offered} {unit}
              </button>

              {offer.qty_offered > 1 ? (
                partialMode ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={1}
                      max={offer.qty_offered - 1}
                      value={partialQty}
                      onChange={(e) => setPartialQty(Math.min(offer.qty_offered - 1, Math.max(1, Number(e.target.value))))}
                      className="w-20 rounded-lg border border-brand-line px-2 py-2 text-sm"
                    />
                    <span className="text-sm text-brand-ink-soft">{unit}</span>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => onRespond(offer.id, "accept", partialQty)}
                      className="rounded-lg bg-brand-blue px-3 py-2 text-sm font-semibold text-white transition hover:bg-brand-blue/90 disabled:opacity-50"
                    >
                      Aceitar parcial
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => { setPartialMode(true); setPartialQty(Math.min(offer.qty_offered - 1, 1)); }}
                    className="rounded-lg border border-brand-line px-3 py-2 text-sm font-medium text-brand-ink transition hover:bg-muted"
                  >
                    Aceitar parcial...
                  </button>
                )
              ) : null}

              <button
                type="button"
                disabled={disabled}
                onClick={() => onRespond(offer.id, "decline")}
                className="inline-flex items-center gap-1.5 rounded-lg border border-brand-line px-4 py-2 text-sm font-medium text-brand-ink-soft transition hover:bg-muted disabled:opacity-50"
              >
                <X className="size-4" /> Recusar
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function AdjustmentCard({
  offer,
  item,
  now,
}: {
  offer: QueueOfferRow;
  item?: OrderItemRow;
  now: Date;
}) {
  const name = item?.name ?? "Item";
  const unit = item ? formatUnit(item.unit) : "un";
  const accepted = offer.qty_accepted ?? offer.qty_offered;

  const adjSecs = offer.adjustment_expires_at ? secondsUntil(offer.adjustment_expires_at, now) : 0;
  const adjUrgency = deadlineUrgency(adjSecs);
  const adjClass = deadlineUrgencyTone(adjUrgency);

  return (
    <div className="rounded-2xl border border-brand-orange/30 bg-brand-orange-soft p-4 md:p-5">
      <div className="flex items-start gap-3">
        <Package className="mt-0.5 size-5 shrink-0 text-brand-orange" />
        <div className="min-w-0 flex-1">
          <p className="font-heading font-bold text-brand-navy">Ajustando seu pedido</p>
          <p className="mt-1 text-sm text-brand-ink">
            Estamos realocando <span className="font-semibold">{accepted} {unit}</span> de <span className="font-medium">{name}</span> ao seu pedido.
          </p>
          {adjSecs > 0 ? (
            <div className="mt-3 flex items-center gap-2">
              <Clock className={cn("size-4", adjClass)} />
              <span className="text-xs font-medium text-brand-ink-soft">Ajuste conclui em</span>
              <span className={cn("font-mono text-lg font-bold tabular-nums", adjClass)}>
                {formatCountdown(adjSecs)}
              </span>
            </div>
          ) : null}
          <p className="mt-2 text-sm text-brand-ink-soft">
            Composição: {accepted} {unit} do estoque liberado
            {item && item.qty > accepted ? ` + ${item.qty - accepted} ${unit} do fornecedor` : ""}.
          </p>
        </div>
      </div>
    </div>
  );
}
