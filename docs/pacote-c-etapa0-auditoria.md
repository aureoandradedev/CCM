# Pacote C — Etapa 0: Auditoria Financeira

**Data**: 2026-12-07
**Branch**: `feature/pedro`
**HEAD**: `71ce4f223e55b69d366da5f5ac76504412dee302`
**Migrations até**: 0095

---

## 1. Mapa atual do cálculo de resultado

O resultado econômico é calculado em um único ponto: a RPC `lock_result_for_payment` (migration 0076, linhas 579-725). É chamada pelo backend em `ccm-economic-protection.mjs:runResultProtection()` após a confirmação do fornecedor.

**Fluxo**:
```
Confirmação fornecedor → runResultProtection()
  → generate_credit_from_savings (gordura)
  → prorate_supplier_freight (rateio frete fornecedor)
  → lock_result_for_payment (snapshot econômico)
    → auto_approved se resultado >= mínimo
    → pending se resultado < mínimo (bloqueio de pagamento)
```

**Componentes do resultado**:
| Componente | Fonte | Tipo |
|---|---|---|
| Receita | `orders.total_centavos` (o que o cliente paga) | + |
| Custo fornecedor | `Σ(order_items.supplier_cost_centavos × qty)` | − |
| Frete fornecedor | `Σ(freight_allocations.freight_allocated_centavos)` | − |
| Desconto crédito | `Σ(credit_reserved) − Σ(credit_released)` do `credit_ledger` | − |
| **Taxa de pagamento** | **NÃO EXISTE** | ⚠️ |

---

## 2. Fórmula atual exata

```sql
-- lock_result_for_payment (0076:646)
v_projected_result := v_revenue
                    - v_supplier_cost
                    - v_supplier_freight
                    - v_credit_discount;
```

Onde:
- `v_revenue` = `orders.total_centavos`
- `v_supplier_cost` = `SUM(COALESCE(oi.supplier_cost_centavos, oi.unit_price_centavos) * oi.qty)` para itens com qty > 0
- `v_supplier_freight` = `SUM(fa.freight_allocated_centavos)` da tabela `freight_allocations`
- `v_credit_discount` = `SUM(credit_reserved) - SUM(credit_released)` do `credit_ledger`, clampado a >= 0

**Decisão**: se `v_projected_result >= min_result_centavos` (config, default 0) → `auto_approved`; senão → `pending` (bloqueia pagamento).

---

## 3. Onde payment fee entra hoje

**NÃO ENTRA.** Grep completo por `payment_fee`, `gateway_fee`, `fee_centavos`, `taxa_pagamento` retornou ZERO resultados em todo o repositório.

A fórmula de resultado **ignora completamente** o custo do meio de pagamento. Isso significa que o resultado projetado está **superestimado** pelo valor da taxa. Para pedidos com margem apertada, isso pode levar a `auto_approved` em cenários que deveriam ser `pending`.

---

## 4. Estruturas existentes de descontos/gordura/margem

### 4a. Descontos comerciais (visíveis ao cliente)
Calculados em `pedido.mjs:calcularTotais()` (linhas 189-227):
- **Pix**: `site_settings.descontos.pixPct` (default 5%) sobre subtotal líquido
- **Seção**: % por categoria (`descontos.secoes[category_slug]`)
- **Primeira compra**: % sobre subtotal (não acumula com Pix — vale o maior)

Resultado: `orders.discount_centavos`, `orders.discount_detail` (jsonb array com detalhe)

### 4b. Gordura (crédito interno, invisível ao cliente)
Fonte: diferença entre custo assumido e custo confirmado pelo fornecedor.
```
gordura = (unit_cost_centavos - cost_confirmed_centavos) × quantity_confirmed
```
Tabela `credit_ledger` (migration 0076): 6 movement types (generated, reserved, used, released, adjusted, reversed). Append-only com trigger de imutabilidade. Idempotência por `idempotency_key`.

RPCs: `generate_credit_from_savings`, `reserve_credit`, `use_credit`, `release_credit`.

### 4c. Margem de preço (markup)
Tabela `margin_rules`: `margin_pct` (markup sobre custo). Usada na automação de precificação (`publish_product_safe`).
```
preço = custo × (1 + margin_pct / 100)
```
Regras por escopo: global, categoria, produto. Prioridade configurável.

### 4d. Resumo
| Conceito | Tabela/coluna | Visível ao cliente | No resultado |
|---|---|---|---|
| Desconto Pix/seção/1ªcompra | `orders.discount_centavos` | Sim | Sim (via revenue = total_centavos que já é líquido) |
| Gordura/crédito | `credit_ledger` | Não | Sim (subtrai do resultado) |
| Margem de preço | `margin_rules.margin_pct` | Não (embutida no preço) | Indireta |
| Taxa de pagamento | **NÃO EXISTE** | — | **NÃO** |

---

## 5. Fluxo atual Pix

**Arquivo**: `backend/lib/pagamentos.mjs:criarPix()` (linhas 211-287)

```
1. carregarPedido() → guardaPedidoPagavel()
2. verificarPricingVersion() — rejeita se preço mudou
3. Se já pago → retorna sucesso
4. Se QR reutilizável (não expirado) → retorna QR existente
5. recordAttemptV2() — Pacote A: controla limites/deadline/cutoff
6. lockCcmStockForPayment() — Etapa 4: trava estoque CCM
7. checkResultProtectionGate() — Bloco 3: bloqueia se pending/rejected
8. getEffectivePixExpiration() — cap TTL pelo CCM lock
9. adquirirLockPagamento() — lock compare-and-set no JSON
10. gateway.criarCobrancaPix() → Cielo API
11. Grava: cielo_payment_id, txid, pix_qr_code, pix_expires_at, pix_amount_centavos
12. Retorna QR + expiraEm ao cliente
```

**Webhook** (`pagamentos.mjs:webhook()`, linhas 305-336): Cielo notifica, backend reconsulta, se pago → `confirmarPedidoPago()`. Sempre retorna 200.

**Polling** (`statusPix()`, linhas 289-302): Cliente consulta, backend reconsulta Cielo.

**Valor cobrado**: `orders.total_centavos` (campo `pix_amount_centavos` gravado igual).

---

## 6. Fluxo atual cartão authorize/capture/void

**Arquivo**: `backend/lib/pagamentos.mjs:cobrarCartao()` (linhas 339-455)

### Authorize
```
1. Guard de campos proibidos (nunca receber PAN/CVV no servidor)
2. carregarPedido() → guardaPedidoPagavel() → verificarPricingVersion()
3. recordAttemptV2() — controle de tentativas
4. isPaymentCycleV2() → se V2 E crédito → authorizeOnly = true
5. lockCcmStockForPayment()
6. checkResultProtectionGate()
7. adquirirLockPagamento()
8. gateway.criarPagamentoCartao({ captureImmediate: !authorizeOnly })
9. Se authorizeOnly e status=1:
   → confirmarPedidoAutorizado() (RPC confirm_card_authorized)
   → payment_status = "autorizado", order_status → "em-separacao"
10. Se captura imediata e status=2:
   → confirmarPedidoPago()
   → payment_status = "pago"
```

### Capture (`capturarCartaoAutorizado()`, linhas 497-542)
```
1. Carrega pedido, verifica payment_status = "autorizado"
2. gateway.capturarCartao(paymentId, amount) → Cielo PUT /capture
3. Se status 2: RPC capture_card_payment → pago
4. Atualiza payment_attempt → approved
5. useOrderCredit() — marca crédito como usado
```

### Void (`cancelarCartaoAutorizado()`, linhas 544-584)
```
1. Carrega pedido, verifica payment_status = "autorizado"
2. gateway.cancelarAutorizacao(paymentId, amount) → mesmo endpoint de void
3. Se status 10/11: RPC void_card_authorization → cancelado/negado
4. Atualiza payment_attempt → voided
```

### Triggers automáticos
- `trg_po_capture_check` (0084): quando PO muda status → checa se todos POs estão fulfilled → enfileira `capture_card_ready` no outbox
- `check_stale_card_authorizations` (0084, cron 15min): void em autorizações > 96h

**Valor autorizado/capturado**: `orders.card_amount_centavos` = `orders.total_centavos` no momento da autorização.

---

## 7. Suporte atual a refund

**Arquivo**: `backend/lib/pagamentos.mjs:estornar()` (linhas 598-651)

### Cartão — IMPLEMENTADO (parcialmente)
```
1. Guards:
   - payment_status = "pago" (obrigatório)
   - payment_provider = "cielo" ou "mock"
   - payment_method = /^cartao-(credito|debito)$/  ← BLOQUEIA Pix
   - cielo_payment_id presente
   - card_amount_centavos > 0
2. CAS: refund_status null/falhou → processando (refund_request_id UUID)
3. gateway.devolver(paymentId, amount, { requestId })
4. Reconsulta se erro
5. Status 10/11 → estornado; status 2 → falhou; outro → incerto
6. Grava: refund_status, refund_confirmed_at, payment_status
```

### Pix — NÃO IMPLEMENTADO ⚠️
A função `estornar()` **rejeita explicitamente** qualquer método que não seja cartão:
```js
if (!/^cartao-(credito|debito)$/.test(order.payment_method || ""))
  throw new ErroPedido(422, "Estorno automático só para cartão Cielo.");
```

Porém, a infraestrutura Cielo **JÁ SUPORTA** refund de Pix: `cielo.mjs:devolverPix()` (linhas 102-117) usa o mesmo endpoint `PUT /void?amount=`. O gateway também expõe `gateway.devolver()` que chama `cielo.devolverPix()`. O bloqueio é apenas no guard da rota.

### Void de autorização — IMPLEMENTADO
Para cartão autorizado (não capturado): `cancelarCartaoAutorizado()`. É um void, não um refund. Rota: `POST /void-card/:orderId` (admin only).

### Lacunas de refund
1. Pix: guard impede
2. Refund parcial: não suportado (sempre full amount)
3. Refund após card void: não aplicável (void cancela, não refund)
4. Refund com devoluçao de crédito: `credit_reversed` movement type existe no ledger mas nenhum código o usa

---

## 8. Fluxo atual de falha pós-pagamento

### Gateway error (pagamentos.mjs)
Quando o gateway (Cielo) falha durante criação de Pix ou cobrança de cartão:
```
→ marcarReconciliacao(orderId, lock)
→ payment_lock.state = "aguardando-reconciliacao"
→ orders.needs_payment_review = true
→ completeAttemptV2(attemptId, "error")
→ throw ErroPedido(409, "emVerificacao: true")
```

### Reconciliação automática
1. **pg_cron** (0085, a cada 2min): `flag_orders_for_reconciliation()`
   - (a) Ambíguos com cielo_payment_id → outbox `reconcile_payment`
   - (b) Pix no cutoff → outbox `cutoff_pix_check`
   - (c) Sem pagamento no cutoff → cancela direto
2. **Backend**: `processReconciliationOutbox()` (reconciliation.mjs)
   - Reconsulta Cielo
   - Se pago → `confirmarPedidoPago()`
   - Se não pago e past cutoff → cancela
   - Se still processing → mantém flag

### Admin manual
RPC `resolve_payment_review`: admin pode forçar `confirm_paid`, `confirm_not_paid`, `void_authorized`.

### Nonpayment (0086)
Pedidos que passam do deadline sem pagamento:
- `check_payment_deadlines` (cron 1min): cancela pedidos expirados
- `process_nonpayment_cleanup`: libera estoque CCM, supplier requests

---

## 9. Tabelas/RPCs/files envolvidos

### Tabelas
| Tabela | Papel |
|---|---|
| `orders` | Estado central do pedido (payment_status, payment_lock, etc.) |
| `order_items` | Itens com preço unitário, custo fornecedor, qty |
| `order_events` | Audit trail de tudo que acontece no pedido |
| `payment_attempts` | Tentativas V2 (método, resultado, timestamps) |
| `credit_ledger` | Ledger de gordura/crédito (append-only) |
| `result_locks` | Snapshot econômico pré-pagamento |
| `freight_allocations` | Rateio de frete fornecedor por pedido |
| `order_notification_outbox` | Outbox para eventos assíncronos |
| `stock_reservations` | Reservas de estoque CCM |
| `supplier_requests` / `_lines` | Pedidos ao fornecedor (custo assumido vs confirmado) |
| `supplier_purchase_orders` | POs oficiais (trigger de capture readiness) |
| `ccm_configs` | Feature flags e configurações |

### Colunas relevantes em `orders`
`payment_status` (pendente/pago/negado/estornado/autorizado/expirado), `payment_method`, `payment_provider`, `payment_lock` (jsonb), `cielo_payment_id`, `txid`, `pix_qr_code`, `pix_expires_at`, `pix_amount_centavos`, `card_amount_centavos`, `card_authorized_at`, `card_captured_at`, `refund_status` (null/processando/estornado/falhou/incerto), `refund_request_id`, `refund_confirmed_at`, `needs_payment_review`, `result_protection_status`, `total_centavos`, `subtotal_centavos`, `discount_centavos`, `discount_commercial_centavos`, `discount_credit_centavos`, `freight_centavos`, `pricing_version`

### RPCs
**Payment cycle**: `record_payment_attempt`, `complete_payment_attempt`, `get_payment_attempt_state`, `is_ccm_payment_cycle_v2_enabled`
**Card lifecycle**: `confirm_card_authorized`, `capture_card_payment`, `void_card_authorization`, `check_po_capture_readiness`, `check_stale_card_authorizations`
**Reconciliation**: `flag_orders_for_reconciliation`, `resolve_reconciliation`, `resolve_payment_review`, `get_payment_review_queue`
**Economic protection**: `is_ccm_result_protection_enabled`, `generate_credit_from_savings`, `reserve_credit`, `use_credit`, `release_credit`, `lock_result_for_payment`, `resolve_result_lock`, `prorate_supplier_freight`
**CCM stock**: `lock_ccm_stock_for_payment`, `confirm_ccm_stock_sale`, `release_ccm_stock`
**Order creation**: `create_order_atomic`

### Arquivos backend
| Arquivo | Responsabilidade |
|---|---|
| `backend/lib/pagamentos.mjs` | Orquestrador de Pix, cartão, estorno, confirmação |
| `backend/lib/cielo.mjs` | Adaptador Cielo (Pix + cartão + tokens SOP/3DS) |
| `backend/lib/gateway.mjs` | Abstração gateway (Cielo real / mock) |
| `backend/lib/payment-lock.mjs` | Lock puro (decisões sem I/O) |
| `backend/lib/reconciliation.mjs` | Processamento do outbox de reconciliação |
| `backend/lib/ccm-payment-lock.mjs` | Lock de estoque CCM + confirm sale + effective Pix TTL |
| `backend/lib/ccm-economic-protection.mjs` | Gate de resultado + crédito |
| `backend/lib/pedido.mjs` | Criação do pedido (preços, totais, descontos) |
| `backend/lib/precos.mjs` | Regras de preço server-side |
| `backend/routes/pagamentos.mjs` | Rotas Express |

### Arquivos frontend
| Arquivo | Responsabilidade |
|---|---|
| `src/lib/payments/card-core.ts` | Tokenização SOP + 3DS no browser |
| `src/lib/pricing.ts` | Regras de preço client-side (espelho de precos.mjs) |

### Migrations relevantes
0076 (economic protection), 0081 (payment cycle V2 flag), 0083 (payment attempts), 0084 (card auth-only), 0085 (reconciliation), 0086 (nonpayment), 0087 (reorder), 0088 (reminders), 0095 (payment race fix)

---

## 10. O que pode ser reutilizado

| Estrutura existente | Reuso para Pacote C |
|---|---|
| `credit_ledger` | Já suporta novos movement types. Pode rastrear reversão de crédito em refund. |
| `result_locks` | Estender fórmula para subtrair `payment_fee_centavos`. Tabela intacta, só RPC muda. |
| `gateway.devolver()` / `cielo.devolverPix()` | Já funciona para Pix e cartão. Remover guard em `estornar()` habilita Pix refund. |
| `payment_attempts` | Adicionar coluna `fee_centavos` para congelar taxa por tentativa. |
| `order_notification_outbox` | Reusar para eventos de refund (outbox → backend processa). |
| `ccm_configs` | Adicionar configs de taxa por método. |
| `payment_lock` (JSON compare-and-set) | Nenhuma mudança necessária. |
| `reconciliation.mjs` + outbox | Estender para reconciliação de refunds. |
| `refund_status` / `refund_request_id` / `refund_confirmed_at` | Já existem no orders. Estender semântica para Pix. |
| Cron jobs (`check_stale_card_authorizations`, `flag_orders_for_reconciliation`) | Adicionar cron para refunds pendentes/incertos. |

---

## 11. Lacunas reais

| # | Lacuna | Severidade | Impacto |
|---|---|---|---|
| L1 | **Payment fee não existe** em nenhum lugar | CRÍTICA | Resultado superestimado. `auto_approved` pode passar pedidos deficitários. |
| L2 | **Pix refund bloqueado** no guard de `estornar()` | ALTA | Admin não consegue devolver Pix. Spec exige. |
| L3 | **Fee não congelada por tentativa** | ALTA | Se taxa muda entre tentativas, resultado calculado com taxa errada. |
| L4 | **Resultado projetado não desconta taxa** | CRÍTICA | `lock_result_for_payment` não subtrai fee. |
| L5 | **Sem tabela de taxas por método** | MÉDIA | Não há onde configurar taxa Pix vs cartão crédito vs débito. |
| L6 | **Refund parcial não suportado** | MÉDIA | Sempre full amount. Spec pode exigir parcial. |
| L7 | **`credit_reversed` não implementado** | MÉDIA | Movement type existe no ledger, mas nenhum código gera essa entrada em refund. |
| L8 | **Sem concurrency tests** para capture×void, capture×refund, refund×refund, webhook×reconciliation | ALTA | Risco de comportamento não-determinístico em prod. |
| L9 | **RLS não filtra fee/margin do cliente/fornecedor** | MÉDIA | Quando fee existir, precisa estar oculta. result_locks JÁ tem RLS admin-only. |
| L10 | **Captura parcial não usada** | BAIXA | cielo.mjs suporta amount na capture, mas código sempre captura full. Spec pode exigir. |

---

## 12. Riscos de concorrência

### 12a. capture × void
Ambos lêem `payment_status = "autorizado"`, ambos chamam Cielo (capture e void respectivamente). Se ambos chegam ao gateway antes do outro atualizar o banco:
- Cielo pode aceitar um e rejeitar outro, ou aceitar ambos se timing diferente.
- **Guard atual**: `payment_status = "autorizado"` check antes de chamar Cielo, mas sem `FOR UPDATE` entre o check e a chamada ao gateway.
- **Mitigação existente**: routes são admin-only, operação manual. Baixa probabilidade de paralelismo.
- **Risco Pacote C**: se automatizar capture/void (cron + trigger), risco aumenta.

### 12b. capture × refund
Capturar e estornar o mesmo pagamento. Atualmente impossível porque refund exige `payment_status = "pago"` e capture muda de `autorizado → pago`. Mas se timing race:
- Backend captura (autorizado → pago) e simultaneamente refund tenta (precisa pago).
- CAS no refund (null/falhou → processando) evita duplicação de refund.
- **Risco**: baixo com guards atuais.

### 12c. refund × refund
- **Guard**: CAS `refund_status null/falhou → processando`. Segundo refund vê `processando` e recebe 409.
- **Risco**: coberto.

### 12d. webhook × reconciliation
Ambos podem tentar `confirmarPedidoPago()` para o mesmo pedido.
- **Guard**: `.neq("payment_status", "pago")` no UPDATE do confirmarPedidoPago(). Idempotente: segundo chamador vê `jaEstavaPago: true`.
- **Risco**: coberto pela idempotência.

### 12e. webhook × void (NOVO risco Pix refund)
Se webhook Cielo confirma pagamento Pix enquanto admin solicita refund:
- Webhook: confirmarPedidoPago() → pago
- Refund: precisa pago → se timing certo, ambos procedem
- **Risco**: webhook paga e refund devolve logo em seguida. Não é um bug (pagou e estornou), mas pode confundir se não houver audit trail claro.

### 12f. Recomendação
Para Pacote C, os testes de concorrência devem cobrir:
1. `capture() || void()` simultâneos — verificar que exatamente um vence
2. `webhook(paid) || estornar()` simultâneos — verificar sequência correta
3. `estornar() || estornar()` simultâneos — verificar CAS funciona
4. `reconciliation.resolve(paid) || estornar()` simultâneos

---

## 13. Proposta mínima do Pacote C

### Fase 1: Infraestrutura de payment fee (migration 0096)
- Tabela `payment_fee_configs` (método, taxa_pct, taxa_fixa_centavos, vigência)
- Colunas em `orders`: `payment_fee_centavos`, `payment_fee_pct`, `payment_fee_method_snapshot`
- Coluna em `payment_attempts`: `fee_centavos`
- Função `compute_payment_fee(method, amount_centavos)` → centavos
- Estender `lock_result_for_payment` para subtrair fee

### Fase 2: Registrar e congelar fee
- No `criarPix()` e `cobrarCartao()`: calcular fee ANTES de chamar gateway, gravar em `payment_attempts.fee_centavos`
- No `confirmarPedidoPago()`: copiar fee para `orders.payment_fee_centavos`
- No `confirmarPedidoAutorizado()`: idem

### Fase 3: Integrar fee no resultado
- Alterar RPC `lock_result_for_payment`: `result = revenue - cost - freight - credit - fee`
- Alterar views admin: mostrar fee no breakdown econômico

### Fase 4: Pix refund
- Remover guard de método em `estornar()` (aceitar Pix)
- Criar rota específica ou parametrizar a existente
- Registrar evento de refund Pix no audit trail
- credit_reversed no ledger quando refund envolve gordura

### Fase 5: Concurrency tests
- capture×void, capture×refund, refund×refund, webhook×reconciliation
- Usar Promise.all no test harness com mock gateway

### Fase 6: RLS hardening
- Esconder `payment_fee_centavos`, `payment_fee_pct` da view pública
- Verificar que result_locks, credit_ledger, freight_allocations continuam admin-only
- Garantir que a view `storefront_products` já não expõe cost/margin (já não expõe — confirmado em 0013)

### Fase 7: Feature flag
- `ccm_financial_v2_enabled` (default OFF)
- Quando OFF: fee = 0, fórmula de resultado sem fee, refund Pix desabilitado
- Quando ON: fee calculada, resultado ajustado, refund Pix habilitado

---

## 14. Migrations necessárias

| Migration | Conteúdo |
|---|---|
| **0096** | `payment_fee_configs` table + `compute_payment_fee()` RPC + colunas em orders/payment_attempts + `ccm_financial_v2_enabled` flag + alterar `lock_result_for_payment` |
| **0097** | (se necessário) RLS policies para novas colunas + views atualizadas |

Estimativa: 1-2 migrations. A maioria cabe em 0096 se bem organizada.

---

## 15. Arquivos que seriam alterados

| Arquivo | Alteração |
|---|---|
| `backend/lib/pagamentos.mjs` | Calcular fee em criarPix/cobrarCartao, gravar fee em confirmarPedidoPago/confirmarPedidoAutorizado, habilitar Pix refund |
| `backend/lib/ccm-economic-protection.mjs` | Ajustar runResultProtection para considerar fee no lock |
| `backend/routes/pagamentos.mjs` | Eventual rota de refund Pix (ou reusar /estornar-pagamento) |
| `supabase/migrations/0096_*.sql` | Nova migration |
| `src/lib/orders.ts` | Tipos para novos campos (fee) |
| `src/lib/admin/data.ts` ou `compras-data.ts` | Exibir fee no breakdown econômico admin |
| `src/components/admin/*` | UI para mostrar fee na projeção de resultado |

**Arquivos que NÃO mudam**: `cielo.mjs`, `gateway.mjs`, `payment-lock.mjs`, `card-core.ts`, `pricing.ts`, `precos.mjs`, `pedido.mjs` (preço/totais/descontos comerciais não são afetados por fee).

---

## 16. Testes necessários

| # | Teste | Tipo |
|---|---|---|
| T1 | Fee calculada corretamente por método (Pix, crédito, débito) | Puro |
| T2 | Fee congelada no payment_attempt antes do gateway | E2E |
| T3 | Fee copiada para orders após pagamento confirmado | E2E |
| T4 | Resultado projetado subtrai fee (lock_result_for_payment) | RPC |
| T5 | auto_approved/pending com fee incluída | RPC |
| T6 | Pix refund funciona (guard removido, gateway chamado, audit trail) | E2E |
| T7 | Pix refund idempotente (CAS refund_status) | E2E |
| T8 | Card refund continua funcionando após mudanças | Regressão |
| T9 | capture × void simultâneos: exatamente um vence | Concorrência |
| T10 | capture × refund simultâneos: sequência correta | Concorrência |
| T11 | refund × refund simultâneos: CAS funciona | Concorrência |
| T12 | webhook(paid) × estornar() simultâneos | Concorrência |
| T13 | reconciliation × refund simultâneos | Concorrência |
| T14 | Flag OFF: fee=0, resultado sem fee, Pix refund desabilitado | Flag |
| T15 | Flag ON: fee calculada, resultado com fee | Flag |
| T16 | RLS: cliente não vê fee/resultado/crédito | Segurança |
| T17 | RLS: fornecedor não vê fee/resultado/crédito | Segurança |
| T18 | Fee configs: taxa por método, vigência, default | Config |
| T19 | Mudança de taxa entre tentativas: cada attempt congela sua fee | E2E |
| T20 | Regressão: fluxo Pix/cartão/estorno com flag OFF idêntico ao atual | Regressão |

---

## 17. Pontos ambíguos ou contradições com o código atual

### 17a. ⚠️ Gordura + fee: dupla subtração?
A spec menciona "gordura/margem de segurança/desconto" e "payment fee" como componentes separados do resultado. No código atual, gordura (via credit_ledger) já é subtraída do resultado. Se fee TAMBÉM for subtraída, o resultado fica:
```
resultado = receita - custo - frete_fornecedor - crédito_usado - fee
```
Confirmar: a spec pretende essa fórmula? Ou a fee é parte da gordura?

**Minha leitura**: são separados. A gordura é economia do fornecedor; a fee é custo do gateway. Implementar como componentes distintos.

### 17b. ⚠️ Captura parcial
A spec menciona "card authorize/capture/void/refund full lifecycle". O código atual sempre captura o valor integral (`card_amount_centavos`). Se itens forem removidos entre authorize e capture (cancelamento parcial, shortfall), o capture deveria ser parcial?

**Recomendação**: manter capture full por agora. Captura parcial exige recalcular fee sobre o novo valor, o que complica significativamente. Se necessário, tratar como item futuro.

### 17c. ⚠️ Fee sobre qual valor?
A spec diz "custo real do meio de pagamento". Mas fee incide sobre o valor cobrado ao cliente (total_centavos), não sobre o custo do fornecedor. Confirmar que a base de cálculo da fee é `orders.total_centavos`.

### 17d. ⚠️ Pix refund: parcial ou total?
O estorno de cartão atual é sempre total. Para Pix, a spec diz "mandatory". Mas: Pix refund parcial? Ou sempre total? Cielo suporta ambos (amount no endpoint void).

**Recomendação**: implementar total primeiro. Parcial como extensão futura.

### 17e. ⚠️ Timing da fee no authorize-only
Para cartão crédito com authorize-only: a fee é calculada na autorização ou na captura? O valor pode mudar se a taxa mudar entre os dois momentos.

**Recomendação**: congelar fee na autorização (momento da decisão econômica). A captura usa a fee congelada.

### 17f. ⚠️ Refund e reversão de fee
Quando um pagamento é estornado, a fee cobrada pelo gateway é perdida ou devolvida? Na maioria dos gateways, a taxa da transação original NÃO é devolvida no estorno. Confirmar se o resultado deve considerar a fee como "custo irrecuperável" no estorno, ou se deve ser zerada.

### 17g. ⚠️ `discount_credit_centavos` = 0 sempre
O campo `orders.discount_credit_centavos` existe e é sempre gravado como 0 em `calcularTotais()` (pedido.mjs:221). Parece preparado para desconto de crédito/gordura que nunca foi ativado. Confirmar se o Pacote C deveria usar este campo quando gordura é aplicada como desconto ao cliente, ou se gordura é sempre interno (nunca reduz o preço do cliente).

**Minha leitura**: gordura é interno. `discount_credit_centavos` fica 0. Se algum dia a gordura virar desconto ao cliente, usa-se este campo.

---

## STATUS

**Auditoria completa. AGUARDANDO REVISÃO.**

Nenhum arquivo foi alterado. Nenhuma migration foi aplicada. Nenhum deploy foi feito.
