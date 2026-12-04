import { Clock, Package } from "lucide-react";

import { Card } from "@/components/admin/ui";
import { formatDateTime } from "@/lib/orders";
import { QUEUE_OFFER_STATUS } from "@/lib/orders";
import type { QueueOfferRow, OrderItemRow } from "@/lib/orders";
import { formatUnit } from "@/lib/utils/format";
import { TONE_CLASS } from "@/lib/orders";

interface Props {
  offers: QueueOfferRow[];
  items: OrderItemRow[];
}

export function QueueMonitorPanel({ offers, items }: Props) {
  if (offers.length === 0) return null;

  const itemMap = new Map(items.map((i) => [i.id, i]));

  const active = offers.filter((o) => ["pending", "accepted", "adjustment_in_progress"].includes(o.status));
  const history = offers.filter((o) => !["pending", "accepted", "adjustment_in_progress"].includes(o.status));

  return (
    <Card title="Fila de estoque liberado">
      {active.length > 0 ? (
        <div className="space-y-3">
          <p className="text-xs font-semibold uppercase tracking-wider text-brand-ink-soft">Ofertas ativas</p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-brand-line text-left text-xs text-brand-ink-soft">
                  <th className="pb-2 pr-4 font-medium">Item</th>
                  <th className="pb-2 pr-4 font-medium">Qtd oferecida</th>
                  <th className="pb-2 pr-4 font-medium">Qtd aceita</th>
                  <th className="pb-2 pr-4 font-medium">Estado</th>
                  <th className="pb-2 pr-4 font-medium">Oferta expira</th>
                  <th className="pb-2 font-medium">Ajuste expira</th>
                </tr>
              </thead>
              <tbody>
                {active.map((offer) => {
                  const item = itemMap.get(offer.order_item_id);
                  const st = QUEUE_OFFER_STATUS[offer.status];
                  const tone = st?.tone ?? "slate";
                  return (
                    <tr key={offer.id} className="border-b border-brand-line/50 last:border-0">
                      <td className="py-2 pr-4 font-medium">{item?.name ?? "—"}</td>
                      <td className="py-2 pr-4">{offer.qty_offered} {item ? formatUnit(item.unit) : "un"}</td>
                      <td className="py-2 pr-4">{offer.qty_accepted ?? "—"}</td>
                      <td className="py-2 pr-4">
                        <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${TONE_CLASS[tone] ?? ""}`}>
                          {st?.label ?? offer.status}
                        </span>
                      </td>
                      <td className="py-2 pr-4 text-xs">{formatDateTime(offer.offer_expires_at)}</td>
                      <td className="py-2 text-xs">{offer.adjustment_expires_at ? formatDateTime(offer.adjustment_expires_at) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2 text-sm text-brand-ink-soft">
          <Package className="size-4" />
          <span>Nenhuma oferta ativa no momento.</span>
        </div>
      )}

      {history.length > 0 ? (
        <details className="mt-4">
          <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wider text-brand-ink-soft">
            Histórico ({history.length})
          </summary>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-brand-line text-left text-xs text-brand-ink-soft">
                  <th className="pb-2 pr-4 font-medium">Item</th>
                  <th className="pb-2 pr-4 font-medium">Qtd</th>
                  <th className="pb-2 pr-4 font-medium">Estado</th>
                  <th className="pb-2 font-medium">Data</th>
                </tr>
              </thead>
              <tbody>
                {history.map((offer) => {
                  const item = itemMap.get(offer.order_item_id);
                  const st = QUEUE_OFFER_STATUS[offer.status];
                  const tone = st?.tone ?? "slate";
                  return (
                    <tr key={offer.id} className="border-b border-brand-line/50 last:border-0">
                      <td className="py-1.5 pr-4">{item?.name ?? "—"}</td>
                      <td className="py-1.5 pr-4">{offer.qty_accepted ?? offer.qty_offered} {item ? formatUnit(item.unit) : "un"}</td>
                      <td className="py-1.5 pr-4">
                        <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${TONE_CLASS[tone] ?? ""}`}>
                          {st?.label ?? offer.status}
                        </span>
                      </td>
                      <td className="py-1.5 text-xs">{formatDateTime(offer.created_at)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
    </Card>
  );
}
