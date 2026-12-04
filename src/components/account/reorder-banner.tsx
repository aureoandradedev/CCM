"use client";

import { RefreshCw, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { reorderBannerText } from "@/lib/payment-cycle-display";
import { formatBRL } from "@/lib/utils/format";

interface Props {
  orderId: string;
  orderCode: string;
}

interface PrepareResult {
  ok: boolean;
  items: {
    product_id: string;
    name: string;
    qty: number;
    unit: string;
    current_unit_price_centavos: number;
    original_unit_price_centavos: number;
    price_changed: boolean;
  }[];
  unavailable: { product_id: string; name: string; reason: string }[];
  price_changes: {
    name: string;
    original_unit_centavos: number;
    current_unit_centavos: number;
    diff_centavos: number;
  }[];
  has_price_changes: boolean;
  has_unavailable: boolean;
}

export function ReorderBanner({ orderId, orderCode }: Props) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [prepared, setPrepared] = useState<PrepareResult | null>(null);
  const [confirming, setConfirming] = useState(false);

  const text = reorderBannerText();

  async function handlePrepare() {
    setLoading(true);
    try {
      const res = await apiFetch<PrepareResult>("/prepare-reorder", {
        method: "POST",
        body: { orderId },
      });
      if (!res.ok) throw new Error("Falha ao preparar o pedido.");
      setPrepared(res);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Erro ao preparar o pedido.");
    } finally {
      setLoading(false);
    }
  }

  async function handleConfirm() {
    setConfirming(true);
    try {
      const res = await apiFetch<{ ok: boolean; new_order?: { code: string } }>("/confirm-reorder", {
        method: "POST",
        body: { orderId },
      });
      if (!res.ok) throw new Error("Falha ao refazer o pedido.");
      toast.success(`Pedido ${res.new_order?.code ?? ""} criado!`);
      if (res.new_order?.code) {
        router.push(`/conta/pedidos/${res.new_order.code}`);
      } else {
        router.refresh();
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Erro ao refazer o pedido.");
    } finally {
      setConfirming(false);
    }
  }

  if (prepared) {
    return (
      <div className="rounded-2xl border border-brand-line bg-card p-4 md:p-5">
        <p className="font-heading font-bold text-brand-navy">Refazer pedido {orderCode}</p>

        {prepared.has_price_changes ? (
          <div className="mt-3">
            <p className="text-sm font-semibold text-brand-ink">Alterações de preço:</p>
            <ul className="mt-1.5 space-y-1">
              {prepared.price_changes.map((pc) => (
                <li key={pc.name} className="text-sm text-brand-ink-soft">
                  <span className="font-medium text-brand-ink">{pc.name}</span>
                  {" "}
                  <span className="line-through">{formatBRL(pc.original_unit_centavos / 100)}</span>
                  {" → "}
                  <span className={pc.diff_centavos > 0 ? "text-brand-red" : "text-brand-green"}>
                    {formatBRL(pc.current_unit_centavos / 100)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {prepared.has_unavailable ? (
          <div className="mt-3">
            <p className="text-sm font-semibold text-brand-ink">Itens indisponíveis:</p>
            <ul className="mt-1.5 space-y-1">
              {prepared.unavailable.map((u) => (
                <li key={u.product_id} className="text-sm text-brand-ink-soft">
                  {u.name} — <span className="text-brand-red">{u.reason === "esgotado" ? "Esgotado" : "Indisponível"}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {prepared.items.length > 0 ? (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button variant="brand" onClick={handleConfirm} disabled={confirming}>
              {confirming ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              Confirmar novo pedido
            </Button>
            <Button variant="ghost" onClick={() => setPrepared(null)} disabled={confirming}>
              Cancelar
            </Button>
          </div>
        ) : (
          <p className="mt-3 text-sm text-brand-red">Nenhum item disponível para refazer o pedido.</p>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-brand-orange/30 bg-brand-orange-soft p-4 md:p-5">
      <p className="font-heading font-bold text-brand-navy">{text.title}</p>
      <p className="mt-1 text-sm text-brand-ink-soft">{text.body}</p>
      <div className="mt-3">
        <Button variant="brand" onClick={handlePrepare} disabled={loading}>
          {loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          {text.cta}
        </Button>
      </div>
    </div>
  );
}
