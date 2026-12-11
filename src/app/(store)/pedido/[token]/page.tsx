import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CheckCircle2, Clock, CreditCard, Package, ShoppingBag, Truck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { GuestPixPanel } from "@/components/checkout/guest-pix-panel";
import { formatBRL } from "@/lib/utils/format";
import { ORDER_STATUS, PAYMENT_STATUS, PAYMENT_METHOD_LABEL, TONE_CLASS, formatDateTime } from "@/lib/orders";

export const metadata: Metadata = { title: "Acompanhar pedido", robots: { index: false } };

const API_BASE = (process.env.NEXT_PUBLIC_API_BASE ?? "http://localhost:4000/api").replace(/\/$/, "");

interface GuestOrderData {
  ok: boolean;
  order: {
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
    items_count: number;
    delivery_method: string | null;
    address: Record<string, string> | null;
    paid_at: string | null;
    pix_expires_at: string | null;
  };
  items: {
    id: string;
    product_id: string;
    name: string;
    sku: string;
    image: string | null;
    unit: string;
    qty: number;
    unit_price_centavos: number;
    line_centavos: number;
    qty_confirmed: number | null;
    removal_reason: string | null;
  }[];
}

async function fetchGuestOrder(token: string): Promise<GuestOrderData | null> {
  try {
    const res = await fetch(`${API_BASE}/outbox/guest-order/${encodeURIComponent(token)}`, { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json() as GuestOrderData;
    return data.ok ? data : null;
  } catch {
    return null;
  }
}

const STEP_MAP: Record<string, number> = {
  "aguardando-confirmacao": 1,
  "aguardando-pagamento": 2,
  "em-separacao": 3,
  separados: 4,
  pagos: 5,
  cancelado: -1,
};

export default async function GuestOrderPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!token || token.length !== 64) notFound();

  const data = await fetchGuestOrder(token);
  if (!data) {
    return (
      <div className="container-ccm pt-10 md:pt-16">
        <div className="mx-auto max-w-lg text-center">
          <Clock className="mx-auto size-12 text-brand-orange" />
          <h1 className="mt-4 font-heading text-2xl font-extrabold text-brand-navy dark:text-foreground">Link expirado ou invalido</h1>
          <p className="mt-2 text-sm text-brand-ink-soft">
            Este link pode ter expirado (validade de 7 dias) ou ja foi utilizado.
            Para acompanhar seu pedido, faca login na sua conta.
          </p>
          <Button variant="brand" size="lg" className="mt-6" render={<Link href="/conta" />}>
            Entrar na minha conta
          </Button>
        </div>
      </div>
    );
  }

  const { order, items } = data;
  const step = STEP_MAP[order.order_status] ?? 0;
  const cancelled = order.order_status === "cancelado";
  const statusInfo = (ORDER_STATUS as Record<string, { label: string; tone: string }>)[order.order_status];
  const paymentInfo = (PAYMENT_STATUS as Record<string, { label: string; tone: string }>)[order.payment_status];
  const toneClass = statusInfo ? (TONE_CLASS[statusInfo.tone] ?? "bg-muted text-brand-ink-soft") : "bg-muted text-brand-ink-soft";

  return (
    <div className="container-ccm pt-8 pb-16 md:pt-12">
      <div className="mx-auto max-w-2xl">
        <div className="text-center">
          {cancelled ? (
            <Clock className="mx-auto size-12 text-brand-red" />
          ) : step >= 5 ? (
            <CheckCircle2 className="mx-auto size-12 text-brand-green" />
          ) : (
            <Package className="mx-auto size-12 text-brand-blue" />
          )}
          <h1 className="mt-4 font-heading text-2xl font-extrabold text-brand-navy dark:text-foreground">
            Pedido {order.code}
          </h1>
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            <span className={`inline-block rounded-full px-3 py-1 text-xs font-semibold ${toneClass}`}>
              {statusInfo?.label ?? order.order_status}
            </span>
            {paymentInfo && (
              <span className={`inline-block rounded-full px-3 py-1 text-xs font-semibold ${TONE_CLASS[paymentInfo.tone] ?? "bg-muted text-brand-ink-soft"}`}>
                Pagamento: {paymentInfo.label}
              </span>
            )}
          </div>
          <p className="mt-2 text-xs text-brand-ink-soft">
            Realizado em {formatDateTime(order.created_at)}
            {order.paid_at ? ` | Pago em ${formatDateTime(order.paid_at)}` : ""}
          </p>
        </div>

        {!cancelled && (
          <div className="mx-auto mt-8 max-w-md">
            <ol className="space-y-4 text-left">
              <TimelineStep icon={ShoppingBag} title="Pedido registrado" done={step >= 1} />
              <TimelineStep icon={Package} title="Confirmando disponibilidade" done={step >= 2} active={step === 1} />
              <TimelineStep icon={CreditCard} title="Pagamento" done={step >= 3} active={step === 2} />
              <TimelineStep icon={Truck} title="Em separacao / entrega" done={step >= 4} active={step === 3} />
              <TimelineStep icon={CheckCircle2} title="Finalizado" done={step >= 5} active={step === 4} />
            </ol>
          </div>
        )}

        {order.order_status === "aguardando-pagamento" && order.payment_status !== "pago" && order.payment_method === "pix" && (
          <div className="mt-8 rounded-xl border-2 border-brand-green/40 bg-card p-4 md:p-6">
            <h2 className="mb-4 text-center font-heading text-base font-bold text-brand-navy dark:text-foreground">Pagar com Pix</h2>
            <GuestPixPanel token={token} totalCentavos={order.total_centavos} />
          </div>
        )}

        <div className="mt-8 rounded-xl border border-border bg-card p-4 md:p-6">
          <h2 className="font-heading text-base font-bold text-brand-navy dark:text-foreground">Itens do pedido</h2>
          <ul className="mt-4 divide-y divide-border">
            {items.map((it) => (
              <li key={it.id} className={`flex gap-3 py-3 ${it.removal_reason ? "opacity-50" : ""}`}>
                {it.image ? (
                  <Image src={it.image} alt={it.name} width={56} height={56} className="size-14 shrink-0 rounded-lg border border-border object-cover" />
                ) : (
                  <span className="flex size-14 shrink-0 items-center justify-center rounded-lg border border-border bg-muted text-brand-ink-soft">
                    <ShoppingBag className="size-5" />
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-brand-navy dark:text-foreground">{it.name}</p>
                  <p className="text-xs text-brand-ink-soft">
                    {it.qty}x {formatBRL(it.unit_price_centavos / 100)}
                    {it.removal_reason ? " — Removido" : ""}
                  </p>
                </div>
                <p className="text-sm font-semibold text-brand-navy dark:text-foreground whitespace-nowrap">
                  {formatBRL(it.line_centavos / 100)}
                </p>
              </li>
            ))}
          </ul>

          <div className="mt-4 space-y-1 border-t border-border pt-4 text-sm">
            <div className="flex justify-between">
              <span className="text-brand-ink-soft">Subtotal</span>
              <span>{formatBRL(order.subtotal_centavos / 100)}</span>
            </div>
            {order.discount_centavos > 0 && (
              <div className="flex justify-between text-brand-green">
                <span>Desconto</span>
                <span>-{formatBRL(order.discount_centavos / 100)}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-brand-ink-soft">Frete</span>
              <span>{order.freight_centavos > 0 ? formatBRL(order.freight_centavos / 100) : "Gratis"}</span>
            </div>
            <div className="flex justify-between pt-2 text-base font-bold text-brand-navy dark:text-foreground">
              <span>Total</span>
              <span>{formatBRL(order.total_centavos / 100)}</span>
            </div>
            {order.payment_method && (
              <p className="text-xs text-brand-ink-soft">
                Forma de pagamento: {PAYMENT_METHOD_LABEL[order.payment_method] ?? order.payment_method}
              </p>
            )}
          </div>
        </div>

        {order.address && (
          <div className="mt-4 rounded-xl border border-border bg-card p-4 md:p-6">
            <h2 className="font-heading text-base font-bold text-brand-navy dark:text-foreground">
              {order.delivery_method === "retirada" ? "Retirada no CD" : "Endereco de entrega"}
            </h2>
            <p className="mt-2 text-sm text-brand-ink">
              {order.address.street}
              {order.address.number ? `, ${order.address.number}` : ""}
              {order.address.complement ? ` — ${order.address.complement}` : ""}
              <br />
              {order.address.neighborhood ? `${order.address.neighborhood}, ` : ""}
              {order.address.city}/{order.address.state}
              {order.address.zip ? ` — CEP ${order.address.zip}` : ""}
            </p>
          </div>
        )}

        <div className="mt-8 flex flex-wrap justify-center gap-2">
          <Button variant="brand" size="lg" render={<Link href="/conta" />}>
            Entrar na minha conta
          </Button>
          <Button variant="outline-navy" size="lg" render={<Link href="/" />}>
            Voltar para a loja
          </Button>
        </div>
      </div>
    </div>
  );
}

function TimelineStep({ icon: Icon, title, done, active }: { icon: typeof CheckCircle2; title: string; done?: boolean; active?: boolean }) {
  return (
    <li className="flex items-center gap-3">
      <span className={`inline-flex size-9 items-center justify-center rounded-full ${done ? "bg-brand-green text-white" : active ? "bg-brand-yellow text-brand-navy" : "bg-muted text-brand-ink-soft"}`}>
        <Icon className="size-4.5" />
      </span>
      <span className={`text-sm font-medium ${done ? "text-brand-green" : active ? "text-brand-navy dark:text-foreground" : "text-brand-ink-soft"}`}>{title}</span>
    </li>
  );
}
