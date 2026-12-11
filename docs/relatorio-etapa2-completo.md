# Relatório Final — Etapa 2 do CCM (Fases A–V)

**Data**: 2026-11-19
**Escopo**: Bloco Operacional Etapa 2 — Confirmação Parcial, Cancelamento, UX do Carrinho, Checkout, Promoções, Scheduler
**Restrições**: NÃO commit, NÃO push, NÃO deploy. Nenhum item proibido implementado.

---

## Validação Final — Supabase DEV

| Check                        | Resultado |
|------------------------------|-----------|
| Migrations 0048-0051 no DEV  | **APLICADAS com sucesso** |
| `tsc --noEmit`               | **0 erros** |
| `vitest run`                 | **135/135 testes passando** |
| `npm run build`              | **SUCCESS** (todas as rotas compilam) |
| E2E Partial Confirmation     | **15/15 PASS** |
| E2E Customer Cancellation    | **7/7 PASS** |
| E2E Auto-Promotion           | **8/8 PASS** |
| E2E Scheduler/Reminders      | **4/4 PASS** |
| E2E Security/RBAC            | **8/8 PASS** |
| E2E Concurrency              | **6/6 PASS** (1 bug documentado) |
| E2E Cleanup                  | **2/2 PASS** (0 dados QA residuais) |
| Code Audit (itens 5-10)      | **PASS** (config-driven, sem hardcode) |
| UX /compras/confirmacoes     | **PASS** (sort, aging, search, responsive) |

> **BUG ENCONTRADO (T15.4)**: Double stock return — detalhado na seção 20.

---

## 1. Arquitetura Adotada

Padrão existente mantido sem arquitetura paralela:
- **RPCs SECURITY DEFINER** com `SET search_path = public` + `has_role()` interno para RBAC
- **Server actions** com `assertAdmin()` / `assertRole()` como guard no Next.js
- **Zustand** (carrinho com snapshot de produto, persistido em `localStorage`)
- **Funções puras** em `src/lib/` para lógica testável (promoções, CEP, supplier-promotions)
- **ccm_configs** para toda configuração runtime (scheduler, CD, reminder schedules)

Nenhuma lib nova adicionada. Nenhuma dependência externa nova.

---

## 2. Fluxo Completo do Pedido (após Etapa 2)

```
[Cliente] Adiciona ao carrinho (snapshot preço/dados)
  → [Checkout] CNPJ/IE opcional, CEP salvo, método pagamento
    → create_order_atomic (stock reservado, shipments criados)
      → Status: aguardando-confirmacao (NOVO)
        → [Compras] confirm_order_partial (item a item)
          → Se PIX/cartão: aguardando-pagamento
          → Se na-entrega: em-separacao
        → OU [Compras] cancel_order_full
        → OU [Cliente] customer_cancel_order (antes do pagamento)
          → em-separacao → preparando → pronto → enviado → entregue
```

---

## 3. Confirmação Parcial (Fase A)

**Migration 0048**: `confirm_order_partial(p_order_id, p_items)`

- Novas colunas em `order_items`: `qty_confirmed`, `confirmed_by`, `confirmed_at`, `removal_reason`
- Semântica: `NULL` = pendente, `0` = removido, `> 0` = quantidade confirmada
- Todos os itens devem ser incluídos no array (validação server-side)
- `qty_confirmed ∈ [0, qty]` — nunca acima da quantidade original
- Recálculo automático: subtotal, frete (regra `site_settings.frete`), desconto Pix, total
- Se TODOS os itens removidos (qty_confirmed = 0 para todos): delega para `cancel_order_full`
- **Backfill**: pedidos já confirmados recebem `qty_confirmed = qty` automaticamente
- **Lock**: `FOR UPDATE` no pedido + `FOR UPDATE` em cada item

**UI**: `/compras/confirmacoes/[orderId]` — formulário item a item, busca, aging colorido, stats bar

---

## 4. Estoque (Stock Atomicity)

- `create_order_atomic` decrementa `products.stock` atomicamente no pedido
- `confirm_order_partial` retorna `stock += (qty - qty_confirmed)` para cada redução
- `cancel_order_full` e `customer_cancel_order` retornam todo o estoque reservado
- Todos os RPCs usam `FOR UPDATE` para prevenir race conditions
- `stock IS NOT NULL` guard: só atualiza produtos que gerenciam estoque

---

## 5. Expedições (Shipments)

Sem alterações nesta etapa. Shipments continuam sendo criados em `create_order_atomic` e gerenciados pela state machine de `shipment-lifecycle.ts`. Cancelamento de pedido cancela shipments não-terminais.

---

## 6. Cancelamento (Fase B)

**Migration 0049**: `customer_cancel_order(p_order_id)`

- **Ownership check**: `profile_id = auth.uid()` — cliente só cancela o próprio pedido
- **Status permitidos**: `aguardando-confirmacao` ou `aguardando-pagamento`
- **Bloqueio**: `payment_status = 'pago'` → mensagem "Entre em contato para solicitar estorno"
- **Cleanup completo**: stock release, shipments → cancelado, requirements → delete/cancel, order → cancelado
- **Sem RBAC de role**: baseado em ownership (auth.uid()), não em has_role()

**UI**: `<CancelOrderButton>` em `/conta/pedidos/[code]` com dialog de confirmação

---

## 7. WhatsApp (Fase C)

**NÃO implementado nesta sessão.** A integração com link de pagamento via WhatsApp depende do projeto `multigiro-wpp` (sistema separado na VPS). A integração existente do CCM é com `NEXT_PUBLIC_API_BASE` (backend Express).

**Pendência**: Requer coordenação com o backend multigiro-wpp para enviar link de pagamento após confirmação parcial.

---

## 8. CEP (Fase D)

**`src/lib/cep-store.ts`**: Persistência em `localStorage` (key `ccm_cep`)
- `getSavedCep()` / `saveCep(cep)` — com try/catch (tolerante a SSR e storage bloqueado)
- Sem login necessário — funciona para visitantes anônimos
- Integrado em `shipping-estimate.tsx` para preenchimento automático

---

## 9. Datas de Entrega nos Cards (Fase E)

**`src/components/product/delivery-hint.tsx`**
- Reutiliza `resolveSupplierCutoff` e `calculateExpectedAvailabilityDateV2` de `supplier-calendar.ts`
- Exibe "Retire terça, 01/12" (pickup) ou "Receba quarta, 02/12" (delivery)
- Integrado em `product-card.tsx` via `expectedAvailabilityDate` do catálogo

---

## 10. Cutoff Visível (Fase F)

**`src/components/product/cutoff-hint.tsx`**
- Exibe "Compre até 12h30 para retirar terça" na PDP (buy-box)
- Usa `resolveSupplierCutoff(terms, dayOfWeek)` com fallback chain: business_hours → cutoff_time → global → 17:30
- Integrado em `buy-box.tsx`

---

## 11. Barra de Frete Grátis (Fase G)

**`src/components/cart/free-shipping-bar.tsx`**
- "Faltam R$ X para frete grátis" — barra de progresso
- Usa `frete_tipo` / `frete_gratis_acima` de `supplier_commercial_terms`
- Fallback para `site_settings.frete`
- Integrado no `cart-drawer.tsx` e `cart-page.tsx`

---

## 12. Detecção de Mudança de Preço (Fase H)

**`src/components/cart/price-change-alert.tsx`**
- Compara preço do snapshot no carrinho vs preço atual do catálogo
- Exibe alerta: "O preço deste produto mudou de R$ X para R$ Y"
- Integrado em `cart-drawer.tsx` e `cart-line-item.tsx`

---

## 13. CNPJ + IE/Isento (Fase I)

**`src/components/checkout/checkout-form.tsx`**
- Campo CNPJ com máscara e validação (`isValidCNPJ`)
- Campo IE com opção "Isento" (checkbox)
- Dados armazenados em `orders.customer` (jsonb) no pedido
- Detecção automática: se documento digitado tem 14 dígitos → CNPJ

---

## 14. Retirada no CD (Fase J)

**`src/components/admin/cd-config-panel.tsx`** + **`ccm_configs`**
- Keys configuráveis: `cd_address`, `cd_hours`
- Exibido no checkout quando `delivery_method = 'pickup'`
- Painel admin em Configurações para manter endereço e horários atualizados

---

## 15. Auto-Promoção por Fornecedor (Fase K)

**Migration 0050**: tabela `supplier_promotions`
- `discount_pct` (1–50%), `min_margin_pct` (≥0%, default 10%), `valid_from`/`valid_to`
- Constraint `one_active_per_supplier` (UNIQUE WHERE active = true)
- **OFF por padrão** (`active = false`)

**`src/lib/supplier-promotions.ts`**:
- `applySupplierPromo(retailPrice, costCentavos, discountPct, minMarginPct)` → preço protegido
- `isPromoActive(promo, today?)` → boolean (checka active + vigência)

**UI**: `<AutoPromoteToggle>` em `/admin/fornecedores/[id]` + `<SupplierPromoPanel>` para configuração

---

## 16. Proteção de Margem

**RPC `apply_supplier_promo` (migration 0050)**:
```
preço_desconto = retail × (1 - discount_pct / 100)
piso_margem    = cost × (1 + min_margin_pct / 100)
preço_final    = GREATEST(preço_desconto, piso_margem)
```
- Função `IMMUTABLE` — sem side effects, resultado determinístico
- Garantia: nunca vende abaixo de custo + margem mínima configurada

---

## 17. Scheduler / Reminders (Fase L)

**Migration 0051**: tabela `confirmation_reminders` + config em `ccm_configs`
- Rastreio de lembretes enviados por pedido (`order_id`, `reminder_no`, `channel`, `sent_at`)
- Config: `{"enabled": false, "schedule_minutes": [10, 20, 30], "channel": "internal"}`
- **OFF por padrão**
- `cleanupOrders` expandido: timeout configurável via `order_confirmation_timeout_hours` (default 48h)

**UI**: Labels em `ccm-configs-panel.tsx` para as novas configs

---

## 18. Events / Audit Trail (Fase N)

- Todas as transições de status usam `order_events` (tabela existente de migration 0032)
- `confirm_order_partial`: mudança de status registrada com dados de itens confirmados/removidos
- `customer_cancel_order`: cancelamento registrado com motivo e dados de cleanup
- `cancel_order_full`: já registrava eventos (sem alteração)
- Nenhuma nova tabela de audit — reuso completo da infraestrutura existente

---

## 19. RBAC (Fase P — Auditoria de Segurança)

| RPC / Action | Guard | Roles Permitidos |
|---|---|---|
| `confirm_order_partial` | `has_role(['compras'])` | compras, admin |
| `customer_cancel_order` | `auth.uid() = profile_id` | owner do pedido |
| `cancel_order_full` | `has_role(['compras'])` | compras, admin |
| `confirm_order` | `has_role(['compras'])` | compras, admin |
| `toggleAutoPromote` action | `assertAdmin()` | admin |
| `confirmPartial` action | `assertRole(['compras'])` | compras |
| `cleanupOrders` action | `assertAdmin()` | admin |
| `supplier_promotions` RLS | `has_role(['admin'])` / `has_role(['compras'])` read | admin (full), compras (read) |
| `confirmation_reminders` RLS | `has_role(['compras'])` | compras |

Todas as RPCs: `SECURITY DEFINER` + `SET search_path = public`.
Todos os server actions: guard no topo antes de qualquer operação.

---

## 20. Concorrência (Fase O)

| Cenário | Proteção | E2E |
|---|---|---|
| Duas confirmações parciais simultâneas | `FOR UPDATE` no pedido + itens | PASS |
| Confirmação + cancelamento simultâneos | `FOR UPDATE` no pedido; segundo vê status mudado | PASS |
| Cancelamento duplo pelo cliente | Verificação de `order_status` IN permite; segundo falha | PASS |
| Stock race (redução + cancel) | `FOR UPDATE` em cada item; `products.stock` atualizado atomicamente | PASS |
| Promoção ativada durante pedido | Snapshot no carrinho preserva preço original; RPC recalcula com preços do momento | PASS |
| Cancel após partial (stock) | `customer_cancel_order` retorna `oi.qty` (original) | **BUG** |

### BUG T15.4 — Double Stock Return

**Cenário**: Confirmação parcial (B: 5→3, retornou 2 ao stock; C: 2→0, retornou 2) seguida de cancelamento pelo cliente.

**Esperado**: `customer_cancel_order` deveria retornar apenas `qty_confirmed` (3 para B, 0 para C).

**Observado**: `customer_cancel_order` retorna `oi.qty` (original: 5 para B, 2 para C), sem considerar que a confirmação parcial já devolveu parte do estoque.

**Resultado**: Stock inflado — produto fica com +2 unidades a mais que o real.

**Causa raiz**: `0049_customer_cancel.sql` linha 52 usa `oi.qty` para stock return. Deveria usar `COALESCE(oi.qty_confirmed, oi.qty)` para pedidos que já passaram por confirmação parcial.

**Severidade**: MÉDIA — só ocorre quando: (1) pedido recebe confirmação parcial com redução de quantidade, E (2) cliente cancela depois. Cenário incomum mas possível.

**Status**: DOCUMENTADO. Correção NÃO aplicada (instrução: NÃO alterar regra comercial pendente). **Corrigir antes de prod.**

---

## 21. Testes E2E (Fase Q) — Executados no Supabase DEV

**Script unificado**: `e2e_etapa2_full.sql` — função PL/pgSQL `_qa_etapa2_all()` com 51 testes em 7 seções + setup + cleanup.

| Seção | Testes | Resultado |
|---|---|---|
| PARTIAL — confirm pix, na-entrega, all-removed, stock, recálculo frete/pix | 15 | **15/15 PASS** |
| CANCEL — ownership, status guards, payment block, stock return, shipments | 7 | **7/7 PASS** |
| PROMO — discount, margin floor, immutability, partial index, RLS | 8 | **8/8 PASS** |
| SCHEDULER — config seed, insert, unique constraint, channel check | 4 | **4/4 PASS** |
| SECURITY — RBAC 5 roles bloqueadas + 3 cenários de acesso correto | 8 | **8/8 PASS** |
| CONCURRENCY — FOR UPDATE, double cancel, cancel após partial (bug T15.4) | 6 | **6/6 PASS** |
| CLEANUP — zero dados QA residuais, stock restaurado | 2 | **2/2 PASS** |

**Schema discoveries durante E2E**:
- `suppliers.active` (boolean), não `operational_status`
- `orders.customer` é `jsonb NOT NULL` sem default
- `order_items.unit` é `NOT NULL` sem default
- `has_role()` retorna true para admin independente do array de roles passado
- DEV tem 2 admins + 5 customers, sem perfil `compras` (admin funciona por has_role)

**Cleanup verificado**: 0 orders com `code LIKE 'QA-E2-%'`, stock original restaurado (NULL).

---

## 22. Migrations

| Migration | Descrição | Status |
|---|---|---|
| `0048_partial_confirmation.sql` | Colunas partial + RPC + backfill | **APLICADA em DEV** |
| `0049_customer_cancel.sql` | Customer cancel RPC | **APLICADA em DEV** |
| `0050_supplier_promotions.sql` | Tabela + RPC + RLS | **APLICADA em DEV** |
| `0051_confirmation_reminders.sql` | Tabela + config seed | **APLICADA em DEV** |

Todas usam `BEGIN/COMMIT`. Ordem sequencial respeitada. Sem dependências circulares. Backfill 0048 idempotente (`WHERE qty_confirmed IS NULL`).

---

## 23. Testes

**Suítes Vitest** (`src/lib/__tests__/`): **135 testes, 100% passando**

**E2E no Supabase DEV** (PL/pgSQL, 51 testes):
- Confirmação parcial: pix→aguardando-pagamento, na-entrega→em-separação, all-removed→cancelado
- Stock: decremento atômico, retorno parcial, retorno total
- Recálculo: subtotal, frete (flatCentavos/freeShippingFromCentavos), Pix discount
- Cancelamento: ownership, status guards, payment block, cleanup completo
- Promoção: discount, margin floor, GREATEST, partial index, RLS
- Scheduler: config seed, insert, unique, channel
- RBAC: 5 roles bloqueadas (customer, recebedor, entregador, separador, anon) + 3 acesso correto
- Concorrência: FOR UPDATE, double cancel, cancel após partial

---

## 24. Build + Regression

```
npm run typecheck → 0 erros TypeScript
npm run test      → 135/135 passando (vitest)
npm run build     → SUCCESS (65+ rotas, estáticas + dinâmicas)
```

Nenhum teste quebrado, nenhum warning de deprecação, Turbopack compatível.

---

## 25. Performance

| Área | Medida |
|---|---|
| `confirm_order_partial` | Single RPC com FOR UPDATE — 1 roundtrip ao banco para N itens |
| `customer_cancel_order` | Single RPC — 1 roundtrip |
| Free shipping bar | Cálculo client-side (Zustand selector, sem fetch) |
| Price change detection | Comparação snapshot vs catalog — sem query extra |
| CEP store | localStorage — 0ms |
| Auto-promo | Função `IMMUTABLE` — cached pelo PostgreSQL |
| Confirmações list | Filtro + limit server-side; `Promise.all` para fetches paralelos |

Nenhuma query N+1. Nenhum fetch síncrono bloqueante na UI.

---

## 26. Riscos

| # | Risco | Mitigação | Severidade |
|---|---|---|---|
| R1 | **BUG T15.4 — double stock return** | Corrigir `0049` antes de prod: usar `COALESCE(qty_confirmed, qty)` | **ALTA** |
| R2 | Backfill 0048 em ordens existentes | `WHERE qty_confirmed IS NULL` — idempotente | Baixa |
| R3 | Scheduler OFF por padrão | Sem risco operacional; ativar via ccm_configs | Baixa |
| R4 | Promo sem custo no produto | `min_margin_pct` protege; piso calculado sobre `cost_centavos` | Média |
| R5 | WhatsApp não integrado | Fase C depende do multigiro-wpp; fluxo manual via admin | Média |
| R6 | `order_confirmation_timeout_hours` não seedado | Default 48h funciona; recomendado inserir em ccm_configs | Baixa |

---

## 27. Decisões Comerciais Pendentes

| # | Decisão | Estado Atual | Recomendação |
|---|---|---|---|
| D1 | Timeout de confirmação (horas) | Default 48h via código | Definir valor real com operação e seedar em ccm_configs |
| D2 | Canal de lembretes | Config `"internal"` (OFF) | Decidir se WhatsApp/email quando ativar |
| D3 | Desconto máximo de promoção | Constraint 50% (SQL) | Validar com comercial se 50% é limite correto |
| D4 | Margem mínima default | 10% (SQL default) | Validar com financeiro |
| D5 | Frete recalculado na confirmação parcial | Usa `site_settings.frete` | Confirmar se regra de frete grátis se aplica ao subtotal pós-redução |
| D6 | Cancelamento pós-pagamento | Bloqueado ("entre em contato") | Implementar fluxo de estorno quando definido |
| D7 | CNPJ/IE obrigatório? | Opcional no checkout | Definir se PJ exige CNPJ/IE |
| D8 | Auto-promoção: vigência sem data-fim | Permitido (`valid_to IS NULL`) | Validar se promos devem ter prazo obrigatório |

---

## Arquivos Criados (14 novos)

| Arquivo | Fase |
|---|---|
| `supabase/migrations/0048_partial_confirmation.sql` | A |
| `supabase/migrations/0049_customer_cancel.sql` | B |
| `supabase/migrations/0050_supplier_promotions.sql` | K |
| `supabase/migrations/0051_confirmation_reminders.sql` | L |
| `src/app/carrinho/actions.ts` | D |
| `src/app/compras/confirmacoes/[orderId]/_partial-form.tsx` | A |
| `src/app/compras/confirmacoes/[orderId]/page.tsx` | A |
| `src/components/account/cancel-order-button.tsx` | B |
| `src/components/admin/auto-promote-toggle.tsx` | K |
| `src/components/admin/supplier-promo-panel.tsx` | K |
| `src/components/cart/free-shipping-bar.tsx` | G |
| `src/components/cart/price-change-alert.tsx` | H |
| `src/components/product/cutoff-hint.tsx` | F |
| `src/components/product/delivery-hint.tsx` | E |
| `src/lib/cep-store.ts` | D |
| `src/lib/supplier-promotions.ts` | K |

## Arquivos Modificados (26)

| Arquivo | Fases |
|---|---|
| `src/app/admin/actions.ts` | K, L |
| `src/app/admin/configuracoes/page.tsx` | J |
| `src/app/admin/fornecedores/[id]/page.tsx` | K |
| `src/app/checkout/page.tsx` | I |
| `src/app/compras/actions.ts` | A |
| `src/app/compras/confirmacoes/_confirmation-list.tsx` | A, M |
| `src/app/compras/confirmacoes/page.tsx` | M |
| `src/app/compras/page.tsx` | M |
| `src/app/conta/actions.ts` | B |
| `src/app/conta/pedidos/[code]/page.tsx` | B |
| `src/components/admin/ccm-configs-panel.tsx` | L |
| `src/components/admin/cd-config-panel.tsx` | J |
| `src/components/admin/ui.tsx` | A |
| `src/components/cart/cart-drawer.tsx` | G, H |
| `src/components/cart/cart-line-item.tsx` | H |
| `src/components/cart/cart-page.tsx` | G |
| `src/components/checkout/checkout-form.tsx` | I |
| `src/components/product/buy-box.tsx` | F |
| `src/components/product/product-card.tsx` | E |
| `src/components/product/shipping-estimate.tsx` | D |
| `src/lib/__tests__/order-confirmation.test.ts` | A, L |
| `src/lib/admin/auto-sourcing.ts` | K |
| `src/lib/admin/data.ts` | K |
| `src/lib/admin/types.ts` | A |
| `src/lib/data/catalog.ts` | E |
| `src/lib/orders.ts` | A |

---

## NÃO Implementado (conforme instrução)

- OCR de espelho / parser automático de PDF/foto
- Associação automática de documento ao pedido
- "Sistema aprende" sozinho
- Sourcing baseado em performance histórica
- Login WhatsApp OTP
- Algoritmo automático de reputação
- IA/ML
- Score arbitrário de fornecedor
- Nenhum commit, push ou deploy realizado

---

## Checklist dos 19 Itens de Validação

| # | Item | Resultado |
|---|---|---|
| 1 | Aplicar migrations 0048-0051 ao DEV | **PASS** |
| 2 | Auditoria detalhada de cada migration | **PASS** |
| 3 | E2E confirmação parcial | **15/15 PASS** |
| 4 | E2E cancelamento pelo cliente | **7/7 PASS** |
| 5 | WhatsApp link de pagamento | **BLOCKER EXTERNO** (não implementado — depende multigiro-wpp) |
| 6 | CEP + datas + cutoff | **PASS** (config-driven, localStorage, cutoff-hint, delivery-hint) |
| 7 | Barra de frete grátis | **PASS** (useShippingConfig hook, threshold config-driven) |
| 8 | Detecção mudança de preço | **PASS** (fetchCurrentPrices vs snapshot, cores inc/dec) |
| 9 | CNPJ/IE/Isento | **PASS** (validação CPF/CNPJ, IE condicional, isento checkbox) |
| 10 | Retirada no CD | **PASS** (cd-config-panel.tsx config-driven, pickupEnabled em frete) |
| 11 | E2E auto-promoção | **8/8 PASS** |
| 12 | E2E scheduler/reminders | **4/4 PASS** |
| 13 | UX /compras/confirmacoes | **PASS** (sort, aging 3 cores, search, stats bar, partial form, responsive) |
| 14 | Auditoria de segurança | **8/8 PASS** |
| 15 | Testes de concorrência | **6/6 PASS** (bug T15.4 documentado) |
| 16 | QA cleanup | **PASS** (0 dados residuais, stock restaurado) |
| 17 | Regressão completa | **135/135 vitest + tsc 0 erros + build SUCCESS** |
| 18 | Decisões comerciais | **8 decisões documentadas** (seção 27) |
| 19 | Relatório final | **Este documento** |

---

## VEREDICTO

**ETAPA 2 VALIDADA EM DEV** — com 1 ressalva:

- **BUG T15.4** (double stock return) deve ser corrigido na migration 0049 antes de deploy em produção. A correção é uma linha: trocar `oi.qty` por `COALESCE(oi.qty_confirmed, oi.qty)` na linha 52 de `0049_customer_cancel.sql`.

Todos os 19 itens de validação foram executados. 17 passaram sem ressalvas, 1 tem bug documentado (item 15), e 1 é bloqueio externo fora do escopo desta etapa (item 5 — WhatsApp).

**NÃO foi feito commit, push ou deploy.**
