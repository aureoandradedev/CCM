# Auditoria: CCM Funcionamento da Plataforma (09/12/2026)

**Documento base**: `CCM_Funcionamento_da_Plataforma.docx` v2 (revisão)
**Base do documento**: código do commit de 24/11/2026
**Base desta auditoria**: código atual (97 migrações, ~09/12/2026)
**Aviso**: o código evoluiu significativamente desde 24/11. Muitos dos bugs relatados no documento já foram corrigidos ou são imprecisos.

---

## PARTE 1 — BUGS (B1–B20)

### PRIORIDADE CRÍTICA — Corrigir antes da homologação

#### B1 — Supplier gate sem auth ❌ CONFIRMADO
- **Onde**: `src/app/(store)/fornecedores/(portal)/pedidos/actions.ts:57-61`
- **Problema**: `submitSupplierConfirmation` chama `/api/outbox/supplier-gate` via fetch sem headers de autenticação. A rota backend em `backend/routes/outbox.mjs:74` exige `exigirLogin`. O erro é engolido por `.catch(() => {})`.
- **Efeito**: O pedido nunca transita para `aguardando-pagamento` após confirmação do fornecedor. O cliente nunca recebe "Pagar agora".
- **Severidade**: CRÍTICA — bloqueia o fluxo de pagamento inteiro.
- **Correção**: Passar o token de sessão Supabase no header Authorization da chamada fetch, e tratar o erro em vez de engolir.

#### B4 — Total não recalculado após confirmação parcial ❌ CONFIRMADO
- **Onde**: `supabase/migrations/0057_supplier_confirmation.sql:432-456` (RPC `accept_order_adjustments`)
- **Problema**: O RPC só faz `UPDATE orders SET customer_accepted_at = now(), order_status = 'aguardando-pagamento'` — NÃO recalcula `total_centavos` baseado nos itens confirmados.
- **Efeito**: Se o fornecedor confirma menos ou diz "não tenho", o cliente paga o total original (dinheiro sem produto).
- **Severidade**: CRÍTICA — cobrança a mais = risco financeiro direto.
- **Correção**: Dentro de `accept_order_adjustments`, recalcular: (1) somar `order_items` que ainda estão ativos × preço; (2) recalcular descontos e frete; (3) atualizar `total_centavos` + `pricing_version`.

#### B5 — Desconto Pix não aplicado ❌ CONFIRMADO
- **Onde**: `backend/lib/pedido.mjs:309` → `calcularTotais` chamado com `paymentMethod: paymentMethod ?? ""`
- **Problema**: O pedido nasce sem `payment_method` (checkout sem pagamento). `calcularTotais` recebe string vazia → `metodoEhPix()` retorna false → desconto Pix = 0. O `total_centavos` armazenado não inclui desconto Pix. Quando `criarPix` cobra, usa `order.total_centavos` (sem desconto).
- **Efeito**: Cliente vê "R$ X no Pix" com desconto na UI, mas é cobrado o total cheio.
- **Severidade**: CRÍTICA — preço exibido ≠ preço cobrado.
- **Correção**: Recalcular o total no momento de `criarPix`/`criarCartao` baseado na forma escolhida, ou recalcular e atualizar `total_centavos` quando o pagamento é iniciado.

#### B7 — accept_order_adjustments sem verificação de dono ❌ CONFIRMADO
- **Onde**: `supabase/migrations/0057_supplier_confirmation.sql:432-456`
- **Problema**: O RPC é `SECURITY DEFINER`, concedido a `authenticated`, e NÃO verifica `auth.uid()` contra `v_order.profile_id`.
- **Efeito**: Qualquer usuário logado pode aceitar ajustes em pedidos de outros clientes.
- **Severidade**: CRÍTICA (segurança) — IDOR que permite manipular pedidos alheios.
- **Correção**: Adicionar `IF v_order.profile_id <> auth.uid() THEN RETURN error END IF;`

#### B3 — PO usa quantidade pedida, não confirmada ❌ CONFIRMADO
- **Onde**: `supabase/migrations/0058_supplier_requests.sql:717-719`
- **Problema**: `create_official_pos_from_requests` insere `quantity_units = v_line.quantity_requested` e `unit_cost_centavos = v_line.unit_cost_centavos` (solicitado). As colunas `qty_supplier_confirmed` e `cost_confirmed_centavos` são salvas em campos separados mas NÃO usadas para os valores principais.
- **Efeito**: Se o fornecedor confirma 2 de 4, o pedido oficial vai com 4. CCM compra mais do que o confirmado.
- **Severidade**: CRÍTICA — overclaim ao fornecedor.
- **Correção**: Usar `COALESCE(v_line.quantity_confirmed, v_line.quantity_requested)` e `COALESCE(v_line.cost_confirmed_centavos, v_line.unit_cost_centavos)`.

### PRIORIDADE ALTA — Corrigir antes da homologação

#### B2 — Rotas outbox sem autenticação ❌ CONFIRMADO
- **Onde**: `backend/routes/outbox.mjs:22` (GET /) e `backend/routes/outbox.mjs:40` (PATCH /)
- **Problema**: Ambas as rotas não têm middleware de autenticação. Qualquer pessoa pode listar notificações pendentes (order_id, event_type, recipient info) e marcar como enviadas.
- **Efeito**: Vazamento de dados de pedidos; possível sabotagem de notificações.
- **Severidade**: ALTA (segurança).
- **Correção**: Adicionar uma chave API exclusiva para o consumidor (multigiro-wpp), ou `exigirAdmin`, ou Bearer token estático.

#### B10 — Página guest é placeholder estático ❌ CONFIRMADO
- **Onde**: `src/app/(store)/pedido/[token]/page.tsx:58-85`
- **Problema**: A página valida o token (funciona) mas renderiza uma timeline estática fixa ("Pedido registrado" → "Confirmando disponibilidade" → "Pagamento liberado"). Não busca dados reais do pedido, não mostra status real, e não permite pagamento.
- **Efeito**: Cliente guest (sem login) não consegue pagar nem acompanhar.
- **Severidade**: ALTA — bloqueia pagamento de clientes guest.
- **Correção**: Buscar dados do pedido via RPC com o token validado, renderizar status real, incluir botões de pagamento.

#### B13 — Cutoff fixo 12:30 e UTC ❌ CONFIRMADO
- **Onde**: `src/components/product/cutoff-hint.tsx:21` e `src/components/product/cutoff-hint.tsx:26`
- **Problema**: (1) `globalCutoff = "12:30"` é default fixo; (2) `new Date().toISOString().slice(0,10)` usa UTC — após 21h BRT (00h UTC) o "today" avança para o dia seguinte.
- **Efeito**: Horário limite exibido pode estar errado (produto mostra "compre até 12:30" quando deveria ser outro horário; e após 21h o cutoff pode referir o dia errado).
- **Severidade**: ALTA — informação incorreta ao cliente.
- **Correção**: (1) Ler horário de corte da config do fornecedor (ou config global) em vez de hardcodar; (2) Usar `new Date().toLocaleDateString('sv', { timeZone: 'America/Sao_Paulo' })` ou similar para data local.

### PRIORIDADE MÉDIA — Desejável antes da homologação

#### B11 — Estoque CCM: sem reserva antecipada / promessa dividida ⚠️ PARCIALMENTE VÁLIDO
- **Onde**: `backend/lib/pedido.mjs:139-141` (montarItens) e `backend/lib/ccm-payment-lock.mjs`
- **Situação**: montarItens rejeita qty > stock. A reserva CCM acontece em `lockCcmStockForPayment` (no momento do pagamento, não na criação do pedido). Não há "promessa dividida" (4 hoje + 2 terça).
- **É bug?**: É uma limitação de design, não um bug. O sistema funciona (reserva no pagamento, FOR UPDATE lock), mas pode permitir overselling entre criação e pagamento se vários clientes pedirem o mesmo produto.
- **Risco**: MÉDIO — para 10 fornecedores/10 clientes na homologação o risco é baixo; em escala pode ser problema.
- **Recomendação**: Priorizar após homologação.

#### B12 — delivery-promise simplificado ⚠️ PARCIALMENTE VÁLIDO
- **Onde**: `src/lib/delivery-promise.ts:149-162`
- **Situação**: CCM stock é priorizado (line 149: `stock > 0 → today`). Usa `addBusinessDays` com holidays. Mas dá faixa (1-3 dias úteis), não data exata por rota/CEP. Não consolida "tudo junto na última data".
- **É bug?**: É limitação, não erro. O delivery-promise funciona corretamente para o que faz.
- **Recomendação**: Melhoria (N17) — pode ser pós-homologação.

#### B19 — Estorno Pix automático ausente ⚠️ PARCIALMENTE CORRIGIDO
- **Onde**: `backend/lib/pagamentos.mjs:647` (legacy) e `backend/lib/pagamentos.mjs:697` (V2)
- **Situação**: O sistema legado (`estornarLegacy`) bloqueia Pix explicitamente. O V2 (`executeRefund` → `gateway.devolver` → `cielo.devolverPix`) suporta Pix, mas só com flag `payment_cycle_v2` ON.
- **Risco**: Se V2 estiver OFF na homologação, não há estorno Pix automático.
- **Recomendação**: Garantir que `payment_cycle_v2 = true` para homologação.

### SEM RISCO / NÃO SÃO BUGS

#### B6 — Pagamento em pedido cancelado ✅ NÃO É BUG
- **Onde**: `backend/lib/pagamentos.mjs:206-212` (guardaPedidoPagavel)
- **Evidência**: `guardaPedidoPagavel` checa `order_status === "cancelado"` e lança erro 409. Chamado no início de `criarPix` (line 224) e `criarCartao`. O único risco seria webhook Pix pós-cancelamento — `confirmarPedidoPago` tem `.neq("payment_status", "pago")` e só avança de `aguardando-pagamento`.
- **Veredicto**: Já protegido. Risco residual de webhook é baixo e pode ser tratado na reconciliação.

#### B8 — Race condition no estoque ✅ NÃO É BUG
- **Onde**: `supabase/migrations/0064_ccm_stock_reservations.sql:240` (FOR UPDATE)
- **Evidência**: A reserva de estoque usa `SELECT ... FOR UPDATE` no `ccm_inventory`, serializando acessos concorrentes.
- **Veredicto**: Corretamente implementado.

#### B9 — Pix timeout mismatch ✅ NÃO É BUG
- **Onde**: `backend/lib/pagamentos.mjs:243,270,280` e `backend/lib/ccm-payment-lock.mjs:253`
- **Evidência**: `pixExpiracaoEfetivo` é o MESMO valor enviado ao gateway (line 270) e usado para calcular `expiraEm` ao cliente (line 280). `getEffectivePixExpiration` limita ao TTL do lock com margem.
- **Veredicto**: Timeout é consistente.

#### B14 — Nada roda sozinho (cron) ✅ DESATUALIZADO
- **Evidência**: 10+ pg_cron jobs ativos: expire payment locks (0064), supplier request timeouts (0069), notification ladder (0070), payment cycle enforcement (0083), card lifecycle (0084), reconciliation (0085), nonpayment cleanup (0086), payment reminders (0088), released stock queue (0092).
- **Veredicto**: O documento usou código de 24/11; desde então tudo foi automatizado com pg_cron.

#### B15 — Sem fornecedor reserva ✅ DESATUALIZADO
- **Evidência**: `supplier_claims` com `role IN ('vencedor','reserva','manual')`, `backup_supplier_id`, flag `ccm_supplier_backup_enabled` (migration 0067+0070). Handoff automático em 0069.
- **Veredicto**: Sistema de fornecedor reserva existe e está completo. Flag OFF por default (como spec manda).

#### B16 — auto_switch_sourcing_safe IS NOT NULL ✅ NÃO É BUG
- **Evidência**: 0023_auto_sourcing.sql usa `v_offer IS NULL` (line 88) para checar se SELECT retornou row (correto em PL/pgSQL para record), e `v_product.id IS NOT NULL` (line 155) para checar campo PK (sempre NOT NULL quando row existe).
- **Veredicto**: Padrão correto.

#### B17 — Avisos dependem de programa externo ⚠️ VERDADEIRO MAS BY DESIGN
- **Situação**: O outbox é polling-based (GET /api/outbox). O consumidor é o multigiro-wpp (externo). Dentro do CCM, pg_cron insere eventos no outbox e payment reminders. O envio real (WhatsApp, SMS) é responsabilidade do multigiro-wpp.
- **Veredicto**: Arquitetura correta para a integração. O envio é responsabilidade do sistema externo.

#### B18 — Item indisponível vai direto ao cliente ✅ DESATUALIZADO
- **Evidência**: `0069_timeout_gate_confirm_v2.sql:480-498` — item indisponível chama `create_backup_request`, que tenta handoff ao reserva. Se não há reserva, escala ao time. Cliente só é chamado se data piorar.
- **Veredicto**: Já implementado conforme especificação.

#### B20 — Testes que não rodam ⚠️ INFRAESTRUTURA
- **Situação**: O documento reporta 10 arquivos de teste fora do `npm test` e 48 testes que só verificam texto.
- **Veredicto**: Não é bug funcional. É melhoria de CI/testes. Baixa prioridade para homologação.

---

## PARTE 2 — PROPOSTAS (N1–N19)

### RECOMENDO IMPLEMENTAR (antes ou durante homologação)

#### N3 — Prazo de pagamento estendido para pedidos confirmados >2h após criação
- **Status**: NÃO IMPLEMENTADO
- **Análise**: A simulação mostra melhoria de 57% → 72% em pedidos pagos. Faz sentido operacionalmente — metade dos pedidos é confirmada com cliente longe do celular.
- **Implementação**: Ajustar `flag_nonpayment_cleanup` (0086) para usar prazo dinâmico: se `confirmed_at - created_at > 2h`, deadline = horário de envio do fornecedor (já temos `shipment_date`). Requer: config do threshold, ajuste no cron.
- **Complexidade**: MÉDIA
- **Prioridade para homologação**: ALTA — impacto direto na conversão.

#### N4 — Previsão de confirmação na tela de espera
- **Status**: NÃO IMPLEMENTADO
- **Análise**: Hoje o cliente vê status genérico. Mostrar "confirmando com fornecedores — previsão até 10h40" melhora a experiência e reduz desistências.
- **Complexidade**: BAIXA — já temos `expires_at` nos supplier_requests.
- **Prioridade para homologação**: MÉDIA — boa UX mas não bloqueia funcionalidade.

#### N6 — Convidado paga e acompanha pelo link
- **Status**: PARCIAL (token validado mas página é placeholder — B10)
- **Análise**: Infraestrutura existe (token, validate-token RPC, revoke_order_tokens). Falta: buscar dados reais do pedido, renderizar status/itens, integrar payment-step.
- **Complexidade**: MÉDIA
- **Prioridade para homologação**: ALTA — sem isso, clientes guest não pagam.

### RECOMENDO AVALIAR (pós-homologação ok)

#### N1 — Pedido oficial consolidado por fornecedor por envio
- **Status**: NÃO IMPLEMENTADO (hoje é 1 PO por pedido, via `create_official_pos_from_requests` em `confirmarPedidoPago`)
- **Análise**: De ~120 POs/dia para ~15. Reduz trabalho do fornecedor. Mas requer: (1) cron de consolidação no horário de envio; (2) só incluir itens pagos; (3) lógica de "não entra neste pedido" no rodapé.
- **Complexidade**: ALTA — muda a semântica de quando e como POs são criados.
- **Recomendação**: Pós-homologação. Para 10 fornecedores a carga é gerenciável.

#### N2 — Cancelamento silencioso (item não pago só não entra no PO)
- **Status**: NÃO IMPLEMENTADO (hoje o sistema cria PO no pagamento)
- **Análise**: Depende de N1 (consolidação). Sem N1, não faz sentido.
- **Recomendação**: Junto com N1, pós-homologação.

#### N5 — Time liga só se IA falhou + sem reserva + envio perto
- **Status**: PARCIAL — notification ladder existe (0070 + escalate_to_team), mas sem integração com IA de ligação.
- **Análise**: A escada de notificação já funciona (0/10/20/30/40/50 min). A filtragem "só ligar se IA falhou" depende de integração com o multigiro-wpp.
- **Recomendação**: Pós-homologação — depende de integração externa.

#### N7 — Conta criada automaticamente no checkout
- **Status**: PARCIAL — Supabase Auth já cria a conta, mas o checkout exige cadastro explícito.
- **Complexidade**: MÉDIA
- **Recomendação**: Desejável mas não bloqueia homologação.

#### N8 — Horário-limite real no produto (corrige B13)
- **Status**: NÃO IMPLEMENTADO
- **Análise**: Vinculado a B13 (cutoff fixo). Requer: ler horário de envio do fornecedor, calcular trânsito até CD, mostrar horário dinâmico.
- **Complexidade**: MÉDIA
- **Recomendação**: Corrigir B13 (timezone) é urgente; cutoff dinâmico pode ser pós-homologação.

#### N11 — "Comprar de novo" / "Refazer pedido"
- **Status**: PARCIAL — `src/lib/reorder.ts` existe (pure functions), `PaymentCycleInfo` + `ReorderBanner` existem.
- **Complexidade**: BAIXA — a lógica existe, falta wiring na UI de conta.
- **Recomendação**: Pós-homologação.

#### N13 — Avaliação de 1 pergunta após entrega
- **Status**: NÃO IMPLEMENTADO
- **Complexidade**: BAIXA
- **Recomendação**: Pós-homologação.

#### N16 — Fila única do time por urgência
- **Status**: PARCIAL — Compras panel existe com pendências e escalações. Mas não é uma fila única ordenada por "minutos até envio".
- **Complexidade**: MÉDIA
- **Recomendação**: Pós-homologação.

#### N17 — CEP antes do checkout para data exata
- **Status**: PARCIAL — CEP persistence existe (Fases D-F). delivery-promise funciona mas sem data por rota.
- **Complexidade**: ALTA — requer integração com tabela de rotas por região.
- **Recomendação**: Pós-homologação.

#### N18 — Pagamento automático no crédito (authorize → capture post-confirmation)
- **Status**: PARCIAL — `authorize-only` card flow existe (migration 0084, Fase 3). `capture_card_ready` outbox event e `capturarCartaoAutorizado` existem. O que falta: UI opt-in do cliente + wiring "autoriza no checkout, cobra após aceite do fornecedor".
- **Complexidade**: MÉDIA
- **Recomendação**: A infraestrutura já existe. Para homologação, testar com sandbox. Full feature pós-homologação.

#### N19 — Pagamento após prazo: reativa se válido, senão devolve
- **Status**: NÃO IMPLEMENTADO (B6-related)
- **Análise**: Hoje `guardaPedidoPagavel` rejeita pagamento se status ≠ aguardando-pagamento. Se prazo venceu, o cron de nonpayment já cancelou.
- **Complexidade**: ALTA — requer: verificar se confirmação e estoque ainda valem, reverificar preço, tentar reativar, caso contrário refund imediato.
- **Recomendação**: Pós-homologação. Para 10 clientes, o time pode tratar manualmente.

### NÃO RECOMENDO (redundante ou complexidade desproporcional)

#### N10 — Pós-venda com fluxo de troca/devolução/arrependimento
- **Análise**: Enorme escopo. Precisa de regras com advogados. Para homologação de 10 clientes, política manual basta.
- **Recomendação**: Fase posterior. Priorizar o fluxo happy path primeiro.

#### N12 — Contas a pagar do fornecedor
- **Análise**: Sistema financeiro completo (NF → recebimento → contas a pagar → diferenças). Escopo equivalente a um módulo ERP.
- **Recomendação**: Fase posterior. Para homologação, controle manual por planilha.

---

## PARTE 3 — O QUE CORRIGIR ANTES DA HOMOLOGAÇÃO

### Bloqueadores (sem estes, o fluxo não funciona)

| # | Bug | Impacto | Esforço |
|---|-----|---------|---------|
| **B1** | supplier-gate sem auth | Pagamento nunca liberado | 30 min |
| **B4** | Total não recalculado após confirmação parcial | Cobrança errada | 2-3h |
| **B5** | Desconto Pix não aplicado | Preço errado | 1-2h |
| **B7** | accept_order_adjustments sem check de dono | Segurança IDOR | 15 min |
| **B3** | PO usa qty pedida, não confirmada | Overclaim ao fornecedor | 30 min |

### Importantes (risco alto, devem ser corrigidos)

| # | Bug | Impacto | Esforço |
|---|-----|---------|---------|
| **B2** | Outbox routes sem auth | Vazamento de dados | 30 min |
| **B10** | Guest page é placeholder | Guest não paga | 4-6h |
| **B13** | Cutoff fixo + UTC | Info errada ao cliente | 1h |

### Desejáveis (podem ir após primeiras correções)

| # | Proposta | Impacto | Esforço |
|---|----------|---------|---------|
| **N3** | Prazo estendido >2h | +15% pagos | 3-4h |
| **N6** | Guest paga pelo link (complementa B10) | Conversão guest | (junto com B10) |
| **N4** | Previsão na tela de espera | UX | 2-3h |

### Resumo de esforço total para bloqueadores + importantes: ~10-13h de desenvolvimento.

---

## PARTE 4 — DISCORDÂNCIAS COM O DOCUMENTO

1. **B6, B8, B9, B14, B15, B16, B18** — O documento os lista como bugs, mas no código atual todos já estão corrigidos ou nunca foram bugs. O documento usou código de 24/11; desde então: stock locking (0064), pg_cron jobs (0064-0092), supplier backup (0067-0070), timeout gate (0069) foram todos implementados.

2. **B11** — Classificado como bug, é uma limitação de design. O estoque CCM é reservado no pagamento (com FOR UPDATE lock). "Reserva antecipada na criação" é uma mudança de arquitetura, não correção de bug.

3. **B12** — delivery-promise funciona corretamente para o que faz. "Data exata por rota/CEP" é feature request (N17), não bug.

4. **B17** — Outbox polling é by design. O envio real é do multigiro-wpp. Dentro do CCM, pg_cron já insere eventos automaticamente.

5. **B20** — Questão de CI, não de funcionalidade. Baixa prioridade.

6. **Simulação** — Os números da simulação (60 dias × 5 seeds) são úteis para tendência, mas as suposições (40% respondem rápido, 20% lento, etc.) são fabricadas. Sem dados reais, os percentuais exatos não são confiáveis. A direção (mais tempo = mais pagos) está correta.

7. **N1 (PO consolidado)** — O documento considera "120 POs/dia" com 15 fornecedores. Para a homologação de 10 fornecedores + 10 clientes, o volume será ~5-10 POs/dia. A consolidação só faz diferença em escala.

8. **N10 (Pós-venda)** e **N12 (Contas a pagar)** — São módulos inteiros, não "correções". Não cabem pré-homologação.
