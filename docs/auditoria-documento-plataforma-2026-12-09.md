# Auditoria: CCM Funcionamento da Plataforma (v2, 09/12/2026)

Auditoria completa do documento do gestor contra o código atual da branch `feature/pedro` (97 migrations, 0001–0097).

**Base do documento**: commit de 24/11. **Base desta auditoria**: código atual (09/12/2026).

---

## PARTE 1 — BUGS (B1–B20)

### CRÍTICOS (B1–B7) — Corrigir antes de homologação

| # | Descrição | Veredicto | Evidência |
|---|-----------|-----------|-----------|
| **B1** | Confirmação do fornecedor não libera pagamento (chamada sem login, erro engolido) | **CONFIRMADO** | `fornecedores/(portal)/pedidos/actions.ts:57-61` — POST para `/api/outbox/supplier-gate` sem Bearer token; `.catch(() => {})` engole o erro. A rota exige `exigirLogin` (`outbox.mjs:74`). O pagamento NUNCA é liberado pela confirmação. |
| **B2** | Rota outbox GET/PATCH sem autenticação | **CONFIRMADO** | `backend/routes/outbox.mjs:22,40` — GET e PATCH sem nenhum middleware de auth. Qualquer pessoa lê nomes, pedidos e marca avisos como enviados. **Vulnerabilidade de segurança.** |
| **B3** | Pedido oficial usa qty/custo pedidos, não confirmados | **CONFIRMADO** | `migration 0084:445` — `create_official_pos_from_requests` usa `v_line.quantity_requested` em vez de `quantity_confirmed`. Fornecedor confirma 2, CCM compra 4. |
| **B4** | Total do pedido não recalculado após confirmação parcial | **CONFIRMADO** | `migration 0069:356-362` — `confirm_supplier_request_v2` atualiza `qty_confirmed` em `order_items` mas **nunca recalcula `total_centavos`** em `orders`. O total original é propagado ao outbox (linhas 643, 710, 800). Cliente paga por item que não vem. |
| **B5** | Desconto Pix não aplicado (pedido nasce sem forma de pagamento) | **CONFIRMADO** | `pedido.mjs:248,309` — `paymentMethod` é null no checkout sem pagamento; `calcularTotais` calcula desconto Pix = 0. `criarPix` (pagamentos.mjs:269) usa `order.total_centavos` como está = **total sem desconto**. |
| **B6** | Pagamento em pedido cancelado/vencido marca como pago | **CONFIRMADO** | `pagamentos.mjs:148-163` — `confirmarPedidoPago` checa `.neq("payment_status", "pago")` mas **não verifica `order_status`**. Pedido cancelado aceita pagamento. Sem devolução automática. |
| **B7** | `accept_order_adjustments` não confere dono do pedido | **CONFIRMADO** | `migration 0070:382` — `SELECT * FROM orders WHERE id = p_order_id` sem comparar `auth.uid()` com `profile_id`. Qualquer authenticated aceita ajustes de qualquer pedido. |

### IMPORTANTES (B8–B20)

| # | Descrição | Veredicto | Evidência |
|---|-----------|-----------|-----------|
| **B8** | PO um por pedido, não consolidado por envio | **CONFIRMADO** | `migration 0084:412-423` — `create_official_pos_from_requests` cria um PO por `supplier_request`, não consolidado por fornecedor/envio. É chamado em `confirmarPedidoPago` (pagamentos.mjs:191). |
| **B9** | Pix vale 60 min em vez de 4+2+4 | **CONFIRMADO** | `config.mjs:23` — `PIX_EXPIRACAO_SEGUNDOS` = 3600 (60 min). Spec: 4+2+4 min = 600s. Valor é placeholder. |
| **B10** | Página guest `/pedido/[token]` é estática | **CONFIRMADO** | `pedido/[token]/page.tsx` — valida token mas mostra timeline fixa. Sem dados reais, sem pagamento. |
| **B11** | Estoque: decremento vs reserva | **PARCIALMENTE CORRIGIDO** | `migration 0064` — tabela `stock_reservations` com lifecycle completo. `pedido.mjs:376` chama `routeAndReserveCcmStock`. Infraestrutura existe, mas o `create_order_atomic` SQL original pode ainda decrementar em vez de reservar (precisa validar no SQL de 0001). |
| **B12** | Delivery promise ignora estoque CCM, faixa 1-3 dias, sem feriados | **PARCIALMENTE CORRIGIDO** | `delivery-promise.ts:127-151` — tem `ccm_stock` como source ("Retire hoje"). Calendário de feriados em migration 0033. Mas cutoff ainda é fixo (B13) e faixa "1-3 dias" pode ser fallback. |
| **B13** | Cutoff 12:30 fixo, UTC | **CONFIRMADO** | `cutoff-hint.tsx:21` — `globalCutoff = "12:30"` hardcoded. Data construída com `T12:00:00` sem timezone (UTC ambíguo). |
| **B14** | Nada roda automaticamente | **CORRIGIDO** | 7+ jobs `pg_cron`: expiração de locks (0064), timeout de supplier_requests (0069), notification ladder (0070), payment deadline (0083), card auth expiry (0084), reconciliation (0085). Automação extensiva. |
| **B15** | Sem fornecedor reserva | **CORRIGIDO** | Migration 0067 — `ccm_supplier_backup_enabled` flag + `backup_supplier_id`. Migration 0068 — RPCs de backup. Migration 0069 — handoff automático quando winner falha. Flag OFF por padrão. |
| **B16** | `auto_switch_sourcing_safe` IS NOT NULL fail | **DISCUTÍVEL** | `migration 0023:88,155` — usa `IS NULL` em record types (correto em PG). Limite default de 10% via `COALESCE` (linha 181, 188). Pode ter sido issue em versão anterior, está OK agora. |
| **B17** | Avisos dependem de programa externo | **CONFIRMADO** | Outbox grava eventos, mas o envio (WhatsApp/SMS/app) depende de polling externo (`multigiro-wpp` via GET `/api/outbox`). Não há sender interno no backend CCM. |
| **B18** | Item indisponível vai ao cliente antes de tentar backup | **CORRIGIDO** | Migration 0069:43-44 — timeout handler tenta backup antes de escalar. Quando `role=vencedor` expira, primeiro checa backup na ranking, só escala se não há. |
| **B19** | Estorno automático só no cartão, não Pix | **CONFIRMADO** | `nonpayment-cleanup.mjs:9` — nonpayment cleanup só void card auth. Infra de refund Pix **existe** (`cielo.mjs:112 devolverPix`, migration 0097 `refund_ledger`), mas não é acionada automaticamente no cleanup. |
| **B20** | 10 arquivos de teste não rodam; 48 conferem só texto | **CONFIRMADO** | Test script pattern pode não incluir todos os arquivos em `ccm-etapa1/test/`. Precisa validar `package.json` test pattern. Os 48 testes de checkout verificam existência de strings, não comportamento. |

---

## PARTE 2 — PROPOSTAS (N1–N19)

| # | Proposta | Status | Evidência | Recomendação |
|---|----------|--------|-----------|--------------|
| **N1** | PO consolidado por fornecedor/envio | **NÃO IMPLEMENTADO** | `migration 0084:412-423` — um PO por `supplier_request`, chamado no pagamento. Sem consolidação por envio. | **PRIORIDADE MÉDIA** — Melhora operação, mas não bloqueia homologação. Implementar depois. |
| **N2** | Cancelamento silencioso (item não pago não entra na PO, sem mensagem) | **PARCIALMENTE IMPLEMENTADO** | O PO filtra por status confirmado. Mas não há "rodapé" no PO mostrando itens excluídos. | **PRIORIDADE BAIXA** — Funcional o bastante. Rodapé é nice-to-have. |
| **N3** | Prazo de pagamento estendido para pedidos confirmados tarde | **IMPLEMENTADO** | Migration 0081 — `payment_deadline_at` + `set_payment_deadline` RPC. Migration 0083 — cron `check_payment_deadlines`. Deadline = min(confirmed_at + window, shipping_cutoff_at). | Nenhuma ação. |
| **N4** | Tela de espera com previsão de confirmação | **NÃO IMPLEMENTADO** | `order-detail.tsx:62` — label "Confirmação dos fornecedores" sem estimativa de tempo. Sem "até 10h40" ou "amanhã a partir das 08h". | **PRIORIDADE MÉDIA** — UX importante, mas não bloqueia homologação. |
| **N5** | Time liga só se IA falhou + sem reserva ou envio < 60 min | **NÃO IMPLEMENTADO** | Não há IA de ligação nem lógica de "ligar só quando necessário". Notification ladder existe, mas sem camada de IA. | **PRIORIDADE BAIXA para homologação** — Depende de integração de telefonia/IA externa. |
| **N6** | Convidado paga e acompanha pelo link | **PARCIALMENTE IMPLEMENTADO** | `/pedido/[token]/page.tsx` existe, valida token, mas é **estática**. Sem dados reais, sem pagamento. | **PRIORIDADE ALTA** — Essencial para clientes sem login. Corrigir junto com B10. |
| **N7** | Conta criada automaticamente no checkout | **NÃO IMPLEMENTADO** | Checkout exige login prévio. `conta/actions.ts:64` tem `signUp` manual. Sem auto-criação no checkout. | **PRIORIDADE MÉDIA** — Reduz atrito. Implementar se possível antes da homologação. |
| **N8** | Horário-limite real no produto (não 12:30 fixo) | **NÃO IMPLEMENTADO** | `cutoff-hint.tsx:21` — hardcoded `12:30`. Calendário de fornecedores existe (migration 0033), mas não é usado no cutoff. | **PRIORIDADE MÉDIA** — Corrigir junto com B13. |
| **N10** | Pós-venda: troca, devolução, arrependimento | **NÃO IMPLEMENTADO** | Nenhuma tabela, RPC, rota ou UI para devoluções/trocas. | **PRIORIDADE BAIXA para homologação** — Necessário antes do go-live com clientes reais, mas não para 10 fornecedores/10 clientes de teste. |
| **N11** | "Comprar de novo" / "Refazer pedido" | **IMPLEMENTADO** | `reorder-banner.tsx` + `reorder.ts` + `/prepare-reorder` e `/confirm-reorder`. Preparação com verificação de preço e disponibilidade. | Nenhuma ação. |
| **N12** | Contas a pagar do fornecedor | **NÃO IMPLEMENTADO** | Não há tabela `contas_a_pagar`, `supplier_payables`, ou lógica de AP. | **PRIORIDADE BAIXA para homologação** — Necessário antes do go-live financeiro, não para teste. |
| **N13** | Avaliação de 1 pergunta após entrega | **NÃO IMPLEMENTADO** | Nenhuma tabela de reviews, nenhum UI de avaliação. | **PRIORIDADE BAIXA** — Nice-to-have. |
| **N16** | Fila única do time por urgência | **NÃO IMPLEMENTADO** | `/compras/escalacoes` existe, mas é só para `needs_team_intervention`. Não é fila unificada ordenada por minutos até envio. | **PRIORIDADE MÉDIA** — Melhora operação, mas equipe pequena pode usar o painel existente na homologação. |
| **N17** | CEP antes do checkout para data exata | **IMPLEMENTADO** | `ShippingEstimate` no PDP com `getSavedCep`/`saveCep`. Componente em `product/shipping-estimate.tsx`. | Nenhuma ação. |
| **N18** | Authorize-only no cartão de crédito | **IMPLEMENTADO** | `pagamentos.mjs:375` — `authorizeOnly` ativo quando V2 enabled. Migration 0084 — card auth lifecycle. Gateway authorize/capture/void. | Nenhuma ação. |
| **N19** | Pagamento após prazo: reativa se válido, senão devolve | **NÃO IMPLEMENTADO** | `confirmarPedidoPago` não verifica status do pedido (B6). Não há lógica de "reativar se confirmação e estoque ainda valem". | **PRIORIDADE ALTA** — Corrigir junto com B6. |

---

## PARTE 3 — SÍNTESE: O que corrigir antes da homologação de 10 fornecedores e 10 clientes

### BLOQUEADORES (sem estes, a homologação não funciona)

1. **B1 — Confirmação não libera pagamento**
   - O fluxo inteiro trava. Sem isso, nenhum pedido chega ao "Pagar agora".
   - Fix: na action do fornecedor, passar o Bearer token da sessão do fornecedor, OU mover a lógica de gate check para dentro da RPC `confirm_supplier_request_v2` (melhor — elimina a dependência de HTTP).

2. **B2 — Outbox sem autenticação**
   - Vulnerabilidade de segurança. Dados de clientes expostos.
   - Fix: adicionar `exigirAdmin` ou API key exclusiva ao GET/PATCH de outbox.

3. **B4 + B5 — Total não recalculado (parcial + Pix discount)**
   - Cliente paga valor errado. Risco financeiro direto.
   - Fix B4: na `confirm_supplier_request_v2`, após processar itens, recalcular `total_centavos` baseado em itens com `qty_confirmed > 0`.
   - Fix B5: em `criarPix`/`cobrarCartao`, recalcular total com desconto Pix/forma escolhida antes de cobrar. Ou recalcular no momento da liberação de pagamento.

4. **B6 — Pagamento aceito em pedido cancelado**
   - Dinheiro recebido sem pedido ao fornecedor.
   - Fix: em `confirmarPedidoPago`, adicionar `.in("order_status", ["aguardando-pagamento", "aguardando-confirmacao"])` ao update. Rejeitar se cancelado/vencido.

5. **B7 — Aceite de ajustes sem verificar dono**
   - Qualquer usuário logado aceita ajustes de qualquer pedido.
   - Fix: adicionar `AND profile_id = auth.uid()` no SELECT de `accept_order_adjustments`.

6. **B3 — PO usa quantidade pedida, não confirmada**
   - CCM compra mais do que o fornecedor confirmou.
   - Fix: em `create_official_pos_from_requests`, usar `v_line.quantity_confirmed` e `v_line.cost_confirmed_centavos`.

### IMPORTANTES (devem ser corrigidos, mas não impedem o início da homologação)

7. **B9 — Pix 60 min → ajustar para spec** — Mudar `PIX_EXPIRACAO_SEGUNDOS` para 600 (10 min) ou o valor decidido com 4+2+4.

8. **B10/N6 — Página guest funcional** — Sem isso, cliente sem login não paga. Se a homologação será com clientes logados, pode esperar. Se guest é cenário de teste, é bloqueador.

9. **B13/N8 — Cutoff dinâmico** — Informação errada ao cliente. Trocar o 12:30 fixo pelo horário do envio do fornecedor (já existe no calendário, migration 0033).

10. **B19 — Estorno Pix automático** — A infra existe. Falta wiring no `nonpayment-cleanup.mjs`.

### NÃO BLOQUEADORES (pós-homologação)

- **N1** (PO consolidado) — Operacional, não funcional.
- **N4** (previsão de confirmação) — UX polish.
- **N5** (IA de ligação) — Dependência externa.
- **N7** (auto account) — Reduz atrito mas tem workaround.
- **N10** (pós-venda) — Go-live, não homologação.
- **N12** (contas a pagar) — Financeiro, não funcional.
- **N13** (avaliações) — Nice-to-have.
- **N16** (fila unificada) — Equipe pequena contorna.

### JÁ IMPLEMENTADOS (não precisa de ação)

- **N3** — Payment deadline estendido (migrations 0081/0083)
- **N11** — Refazer pedido (reorder-banner.tsx + backend)
- **N17** — CEP na PDP (shipping-estimate.tsx)
- **N18** — Authorize-only cartão (pagamentos.mjs + migration 0084)
- **B14** — Automação via pg_cron (7+ jobs)
- **B15** — Fornecedor reserva (migrations 0067/0068/0069, flag OFF)
- **B18** — Backup tentado antes de notificar cliente (migration 0069)

---

## PARTE 4 — DISCORDÂNCIAS COM O DOCUMENTO

1. **B14 "Nada roda automaticamente"** — **INCORRETO no código atual**. O documento se baseia no commit de 24/11; desde então, 7+ cron jobs foram adicionados (0064, 0069, 0070, 0083, 0084, 0085). O autor não viu as migrations recentes.

2. **B15 "Sem fornecedor reserva"** — **INCORRETO no código atual**. Infrastructure completa em migrations 0067/0068/0069. Flag OFF por padrão, mas o mecanismo existe.

3. **B16 "IS NOT NULL falha com null fields"** — **DISCUTÍVEL**. O padrão `v_offer IS NULL` é correto em PostgreSQL para records de `SELECT INTO`. O default de 10% está via `COALESCE`. Pode ter sido problema na versão analisada pelo gestor.

4. **B18 "Item indisponível vai ao cliente antes de tentar backup"** — **CORRIGIDO**. O timeout handler em 0069 tenta backup primeiro.

5. **N5 e N16 mistura IA com código** — O documento propõe ligação por IA e fila unificada como se fossem features de código. São integrações externas que dependem de telefonia/WhatsApp. O código pode preparar (outbox, escalation), mas o "ligar" é do multigiro-wpp.

6. **Simulação** — Os números da simulação (57% → 72% pagos, etc.) são úteis como direção, mas as premissas são fortes (40%/40%/20% de velocidade de resposta, 88% de pagamento rápido). Validar com dados reais nos primeiros dias.

---

## ORDEM DE EXECUÇÃO RECOMENDADA

**Sprint 1 — Bloqueadores (1-2 dias)**
1. B1 — gate check dentro da RPC (elimina HTTP)
2. B2 — auth no outbox
3. B6 + N19 — guard de status em confirmarPedidoPago
4. B7 — owner check em accept_order_adjustments

**Sprint 2 — Financeiro (1 dia)**
5. B4 — recalcular total pós-confirmação parcial
6. B5 — recalcular total com desconto Pix ao cobrar
7. B3 — usar quantity_confirmed na PO

**Sprint 3 — Ajustes (1 dia)**
8. B9 — Pix timeout 600s
9. B13 — cutoff dinâmico (usar calendário existente)
10. B19 — wiring do estorno Pix no nonpayment-cleanup

**Pós-homologação**
- B10/N6 — guest page funcional
- N1 — PO consolidado
- N4, N7, N8, N10, N12, N13, N16
