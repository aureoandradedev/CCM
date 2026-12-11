# Auditoria Bloco 2 V2 — Fluxo de Fornecedor Reserva (Backup Supplier)

**Data:** 2026-11-26  
**Branch:** `feature/pedro`  
**Flag de controle:** `ccm_supplier_backup_enabled` (nova, separada de `ccm_stock_enabled`)

---

## 1. Ranking / Seleção de Fornecedor Hoje

**Arquivos-chave:**
- `src/lib/ranking/engine.ts` — scoring engine
- `src/lib/ranking/config.ts` — pesos (COST 60%, STOCK 20%, LEAD_TIME 20%)
- `src/lib/ranking/types.ts` — `RankableOffer`, `RankedOffer`, `ProductRanking`
- `src/lib/admin/auto-sourcing.ts` — `auto_switch_sourcing_safe` RPC
- `sourcing_selections` table — registro da oferta escolhida

**Fluxo atual:**
1. `rankProductOffers()` recebe ofertas de um `master_product_id` e computa score ponderado
2. Regra R6.1 oficial: **menor `unit_cost_centavos` entre elegíveis com stock > 0** (score é só BI)
3. Se ambíguo (empate de custo unitário), `recommended_offer_id = null`
4. `auto_switch_sourcing_safe` RPC grava em `sourcing_selections` e atualiza `products.winning_offer_id` + `products.supplier_id`
5. No checkout, `pedido.mjs` lê `supplier_id` diretamente do `products` via `.select(..., supplier_id, ...)`

**Para o Bloco 2:**
- O ranking já retorna **todas** as ofertas ordenadas por `position` → o reserva é `position: 2`
- `ProductRanking.offers` tem a lista completa → não precisa de novo algoritmo de seleção
- O que falta: persistir a noção de "reserva" (segundo classificado) e usá-la quando o vencedor falhar
- O supplier_id no `order_items` já é do vencedor; ao criar supplier_request para o reserva, precisa de lógica que busque o 2º na mesma família de ofertas

**Lacuna:** Nenhuma entidade hoje registra "quem é o reserva de cada item". Precisamos ou derivar em tempo real (re-executar ranking no handoff) ou persistir um `backup_supplier_offer_id` no momento do pedido.

---

## 2. supplier_request — Fluxo Atual

**Arquivos-chave:**
- `supabase/migrations/0058_supplier_requests.sql`
- `src/app/(fornecedor)/fornecedores/pedidos/actions.ts`
- `backend/routes/outbox.mjs`

**Schema:**
```
supplier_requests
  id, order_id, supplier_id, status, round_number (default 1),
  sent_at, viewed_at, responded_at, responded_by, expires_at,
  idempotency_key
```

**Status possíveis:** `aguardando_confirmacao`, `confirmado`, `confirmado_parcial`, `divergencia`, `revisao_necessaria`, `cancelado`

**Lifecycle:**
1. **Criação:** `create_supplier_requests_for_order(order_id, suppliers_jsonb)` — backend chama via service_role no checkout; cria 1 request por fornecedor com linhas por item; insere outbox `nova_solicitacao_fornecedor`
2. **Visualização:** `mark_request_viewed(request_id)` — idempotente, registra `viewed_at`
3. **Confirmação:** `confirm_supplier_request(request_id, supplier_id, confirmations)` — FOR UPDATE no request; atualiza linhas item a item; feeds back `qty_confirmed` no `order_items`; determina status final
4. **Gate check:** `check_order_request_gate(order_id)` — conta requests resolvidos; se todos ok sem ajustes → avança para `aguardando-pagamento`; se com ajustes → `customer_acceptance_required = true`
5. **PO oficial:** `create_official_pos_from_requests(order_id)` — pós-pagamento, cria POs definitivos

**Observações críticas para o Bloco 2:**
- `round_number` existe mas é **hardcoded 1**, sem lógica multi-round
- `expires_at` existe mas é **sempre NULL** — nunca populado
- Não há timeout/expiração de nenhum tipo
- `idempotency_key` usa formato `{order_id}:sr:{supplier_id}:r1` — o `r1` sugere que multi-round foi previsto mas nunca implementado
- A confirmação verifica `status NOT IN ('aguardando_confirmacao')` → só confirma uma vez
- O gate `check_order_request_gate` conta TODOS os requests não-cancelados → se adicionarmos um request de backup, o gate espera automaticamente por ele também (bom!)

---

## 3. Infraestrutura de Timers / Jobs

**Existente:**
| Mecanismo | Onde | Função |
|---|---|---|
| `pg_cron` extension | 0064 | Instalada |
| `cron.schedule('expire-payment-locks', '* * * * *', ...)` | 0064 | Expira payment_locks expirados a cada minuto |
| `order_notification_outbox` | 0057 | Polling-based: backend GET /api/outbox busca pendentes |
| `outbox.mjs` route | backend | PATCH /api/outbox marca sent/failed |

**NÃO existente:**
- ❌ Fila de jobs genérica (tipo BullMQ, pg_boss, ou similar)
- ❌ Mecanismo "execute X daqui a Y minutos" (delayed job)
- ❌ Tabela de escalation/ladder events
- ❌ Polling periódico de requests expirados
- ❌ Worker de background no backend

**Avaliação:**
O `pg_cron` já está instalado e funciona (prova: job de expire-payment-locks roda todo minuto). Podemos reutilizar o mesmo padrão:
- Job pg_cron que roda a cada 1-2 minutos
- Função SQL que busca `supplier_requests WHERE status = 'aguardando_confirmacao' AND expires_at <= now()`
- Para escalation: mesma função pode verificar timestamps e inserir eventos de escada

**Alternativa:** Backend cron via `setInterval` ou `node-cron` (mais flexível para notificações WhatsApp/email, mas menos robusto que pg_cron).

**Recomendação:** Usar pg_cron para a detecção de expiração (robusto, transacional) + outbox para notificações (padrão já existente). O backend só precisa de um novo handler no polling de outbox para disparar notificações de escalation.

---

## 4. Horários / Cutoffs de Fornecedor

**Arquivos-chave:**
- `supabase/migrations/0033_holiday_calendars.sql`
- `src/lib/supplier-calendar.ts`
- `src/lib/delivery-promise.ts`

**Infraestrutura completa:**
- `supplier_commercial_terms.business_hours` — JSON `{"1":{"open":"08:00","close":"17:00"}, ...}` (1=seg..7=dom)
- `supplier_commercial_terms.lead_time_minutes` — default 30
- `effective_cutoff(supplier_id, dow)` — SQL: close_time − lead_time, fallback chain → cutoff_time → global → 17:30
- `resolveSupplierCutoff()` — TypeScript puro, mesma lógica
- `holiday_calendars` — feriados por scope (national/state/municipal)
- `resolve_holidays(state, city)` — merge de feriados
- `findNextValidOrderDay()` — próximo dia válido considerando cutoff + feriados + dias_pedido

**Para o Bloco 2:**
- Tudo pronto para calcular "minutos até o próximo envio" (base para T dinâmico)
- `isAfterSupplierCutoff()` já diz se passou do cutoff
- `calculateExpectedAvailabilityDateV2()` calcula data esperada com calendários separados (fornecedor vs CD)

---

## 5. Como Encaixar T = 45 min

**Situação atual:** `expires_at` existe no schema mas nunca é preenchido. Não há job de expiração.

**Plano:**
1. **Na criação do request:** `create_supplier_requests_for_order` passa a calcular `expires_at = now() + interval 'X minutes'` onde X = T_efetivo (ver item 6)
2. **Config:** `ccm_configs` key `supplier_response_timeout_minutes`, scope `global`, value `45`
3. **Job pg_cron:** Nova função `check_expired_supplier_requests()` que roda a cada 2 minutos:
   - Busca requests com `status = 'aguardando_confirmacao' AND expires_at <= now()`
   - Para cada expirado: muda status para novo valor (ex: `expirado` ou `timeout`)
   - Insere evento de escalation
   - Insere outbox para notificação
4. **Escada de escalation:** verificar timestamps intermediários (minuto 0, 10, 20, 30, 40, T) em função de `sent_at`:
   - `0 min`: app + email (já existente via outbox `nova_solicitacao_fornecedor`)
   - `10 min`: app reminder
   - `20 min`: WhatsApp + app + email
   - `30 min`: AI call (futuro, outbox placeholder)
   - `40 min`: team task (outbox para admin)
   - `T_efetivo`: avaliar backup

**Impacto no schema:**
- Novo status `expirado` no CHECK constraint de `supplier_requests`
- Nova tabela `supplier_request_escalations(id, request_id, level, triggered_at, channel, delivery_status)`
- Novo pg_cron job

---

## 6. Como Calcular T Dinâmico

**Fórmula:** `T_efetivo = min(T_config, minutos_até_envio − tempo_pagamento − tempo_resposta_reserva)`

**Componentes existentes:**
- `T_config`: vem de `ccm_configs.supplier_response_timeout_minutes` (default 45)
- `minutos_até_envio`: calculável via `effective_cutoff(supplier_id, dow)` → cutoff do dia − hora atual. Se já passou do cutoff hoje, usa o próximo dia útil do fornecedor
- `tempo_pagamento`: config estimada (ex: 15 min para Pix, 5 min para cartão). Novo key em ccm_configs
- `tempo_resposta_reserva`: config estimada. Novo key em ccm_configs

**Lógica (TypeScript puro + SQL):**
```
function calcularTEfetivo(supplier_id, now_sp):
  cutoff = effective_cutoff(supplier_id, iso_dow(now_sp))
  if cutoff.is_open and now_sp.time < cutoff.cutoff_time:
    minutos_ate_envio = cutoff.cutoff_time - now_sp.time (em minutos)
  else:
    // Próximo dia útil do fornecedor → T_config (sem pressão)
    return T_config
  
  folga = minutos_ate_envio - tempo_pagamento - tempo_resposta_reserva
  return min(T_config, max(folga, T_MINIMO))
```

**T_MINIMO:** Sugestão = 15 minutos. Abaixo disso não faz sentido enviar ao fornecedor; melhor ir direto ao backup ou ao time.

**Lacunas:**
- Duas novas configs: `payment_estimate_minutes` (default 15), `backup_response_estimate_minutes` (default 15)
- Uma nova config: `supplier_response_timeout_min_minutes` (default 15)
- Lógica pode ser SQL function ou TypeScript pura chamada pelo backend na criação do request

---

## 7. Modelo Primário / Reserva

**Estado atual:**
- 1 supplier por `order_item` (via `products.supplier_id` → `order_items.supplier_id`)
- 1 `supplier_request` por fornecedor por pedido (round_number = 1)
- Se um pedido tem 5 itens de 2 fornecedores → 2 requests

**Modelo proposto:**
- Cada item pode ter um **vencedor** (position 1 do ranking) e um **reserva** (position 2)
- Quando o vencedor timeout/recusa:
  1. Marcar request do vencedor como `expirado` ou `indisponivel`
  2. Criar NOVO request para o reserva (`round_number = 2`)
  3. O gate espera automaticamente pelo novo request (já funciona: conta todos não-cancelados)
  4. Se o reserva também falhar → team task (NÃO auto-escala para 3º)

**Onde guardar o reserva:**
- **Opção A (recomendada):** No momento do checkout, persistir `backup_supplier_id` e `backup_offer_id` na `supplier_request_lines`. Se o ranking mudar depois, não importa — vale o snapshot do momento do pedido.
- **Opção B:** Derivar em tempo real (re-executar ranking). Mais correto mas mais complexo e pode dar resultado diferente.

**O ranking engine não precisa mudar** — já retorna position 1 e 2. Só o backend `pedido.mjs` precisa:
1. No checkout: calcular ranking por produto, guardar offer position 1 (vencedor) e 2 (reserva)
2. No handoff: usar o reserva guardado para criar novo request

---

## 8. Estratégia de Claim Atômico

**Cenário:** vencedor e reserva podem ambos confirmar ao mesmo tempo. Exatamente um deve ganhar.

**Infra existente reutilizável:**
- `confirm_supplier_request` já usa `FOR UPDATE` no request
- `stock_reservations` já tem race protection via `FOR UPDATE` + CHECK constraints

**Proposta:**
O claim atômico é por **item** (linha de request), não por request inteiro. Quando o vencedor "perde" um item (timeout/indisponível) e o reserva recebe esse item:
1. Nova coluna `claimed_by_request_id` na `supplier_request_lines` (ou na `order_items`)
2. Quando qualquer fornecedor confirma uma linha: `UPDATE order_items SET claimed_by = request_id WHERE order_item_id = X AND claimed_by IS NULL`
3. Se `claimed_by` já não é NULL → rejeitar (outro já confirmou)
4. Tudo dentro da mesma transação do `confirm_supplier_request`

**Alternativa mais simples:**
Se vencedor original ainda pode confirmar depois que o item foi para o reserva:
- Ambos tentam `UPDATE order_items SET claimed_by = request_id WHERE claimed_by IS NULL`
- Quem atualizar 0 rows → perdeu a corrida
- Quem atualizar 1 row → ganhou

**Ponto de atenção:** Se o vencedor confirma PARCIALMENTE (3 de 5 itens) e os 2 restantes vão pro reserva, o vencedor mantém os 3 e o reserva compete pelos 2. A granularidade deve ser por **linha**, não por request.

---

## 9. Backup Sem Resposta

**Regra de negócio:** Se o reserva também não responder dentro de T_efetivo → escala para o **time** (admin/operação). NÃO passa automaticamente para um terceiro fornecedor.

**Implementação:**
1. Request do reserva (`round_number = 2`) expira → status `expirado`
2. Outbox: `backup_timeout_team_task` → notificação para admin/operação
3. Order event: `backup_supplier_timeout`
4. O pedido permanece em `aguardando-confirmacao` até o time resolver manualmente (admin confirma, cancela itens, ou designa fornecedor)
5. Pode ter um TTL máximo do pedido (ex: 24h) após o qual é automaticamente cancelado

**Admin UX:** Nova seção no painel admin: "Pedidos aguardando intervenção" (filtro por `supplier_requests` com `status = 'expirado' AND round_number >= 2`)

---

## 10. Decisão de Data Pior

**Regra de negócio:**
- Se reserva tem **mesma data** e custo dentro da regra → troca silenciosa (sem incomodar cliente)
- Se reserva tem **data pior** → cliente escolhe: aceitar nova data OU retirar o item

**Mecanismo existente reutilizável:**
- `customer_acceptance_required` + `customer_accepted_at` no `orders` (migration 0057)
- O padrão de "aceite do cliente" já existe para divergências de quantidade

**Implementação:**
1. Quando backup confirma com data pior:
   - `customer_acceptance_required = true` no pedido
   - Outbox: `backup_data_pior_aceite_necessario` → notificação ao cliente
   - Novo campo no frontend: exibir itens com datas alteradas + botão aceitar/remover por item
2. Quando backup confirma com mesma data e custo ok:
   - Troca transparente — o claim atômico resolve
   - Nenhuma ação do cliente necessária
3. "Custo dentro da regra": definir threshold em `ccm_configs` (ex: `backup_cost_tolerance_pct`, default 5%)

**Lacuna:** Hoje `customer_acceptance_required` é boolean global. Para o Bloco 2, talvez precisemos de granularidade por item (qual item precisa de aceite). Pode ser via flag na `order_items` ou via uma nova tabela `customer_acceptance_items`.

---

## 11. Integração com Gate de Pagamento

**Estado atual:**
- `check_order_request_gate(order_id)` conta `supplier_requests` não-cancelados
- Só avança quando TODOS estão resolvidos
- Status `aguardando-confirmacao` bloqueia pagamento no frontend:
  ```typescript
  aguardandoAceite = customer_acceptance_required && !customer_accepted_at && status === "aguardando-confirmacao"
  podePagar = status === "aguardando-pagamento" && !isPago
  ```

**Para o Bloco 2 — NENHUMA mudança no gate!**
O gate já funciona corretamente:
1. Vencedor confirma → request vencedor = `confirmado`
2. Se algum item vai pro backup → novo request backup (round_number = 2, `aguardando_confirmacao`)
3. Gate conta: 2 requests (1 confirmado + 1 aguardando) → `all_resolved = false` → pagamento bloqueado
4. Backup confirma → 2 requests resolvidos → `all_resolved = true` → gate libera

**Único ajuste necessário:** Na lógica de handoff, cancelar as linhas do vencedor que foram para o backup (não o request inteiro, só as linhas). Ou: marcar o request do vencedor como `confirmado_parcial` se ele confirmou parcialmente e os itens restantes foram pro backup.

---

## 12. Integração com CCM Stock

**Estado atual (Bloco 1 V2, flag OFF):**
- `ccm_stock_enabled` = `'false'` em `ccm_configs`
- `stock_reservations`: reservation → payment_lock → sold/released
- `ccm_stock_available` view: `disponivel = fisico - pagos - travados`
- RPCs: `reserve_ccm_stock`, `lock_for_payment`, `confirm_ccm_stock_sale`, `release_ccm_stock`

**Para o Bloco 2:**
- Se `ccm_stock_enabled = true` **e** item tem estoque CCM disponível:
  1. Item NÃO vai para supplier_request de nenhum fornecedor
  2. Item já é "confirmado" automaticamente (fonte = CCM)
  3. Reserva CCM é feita no checkout → payment_lock no pagamento → sold na confirmação
- Se CCM tem estoque parcial:
  1. Parte atendida pelo CCM (sem request)
  2. Resto vai para supplier_request normal (vencedor + backup)
- Se CCM não tem estoque:
  1. Fluxo normal (vencedor + backup)

**Lacuna de integração:**
- `create_supplier_requests_for_order` precisa de lógica para excluir itens com estoque CCM suficiente
- `order_items` já tem `source_reservation_id` (migration 0065) → se preenchido, indica fonte CCM
- A decisão CCM vs fornecedor pode ser feita no backend `pedido.mjs` antes de chamar o RPC

**Complexidade baixa:** As duas flags são independentes. `ccm_supplier_backup_enabled` controla o fluxo de backup; `ccm_stock_enabled` controla se CCM stock é consultado. Ambas OFF = fluxo atual inalterado.

---

## 13. Schema Mínimo

### Alterações em tabelas existentes

**`supplier_requests`:**
```sql
-- Novo status
ALTER ... CHECK (status IN (..., 'expirado', 'transferido'))
-- Novo campo: referência ao request original (quando é round 2+)
ADD COLUMN parent_request_id uuid REFERENCES supplier_requests(id)
```

**`supplier_request_lines`:**
```sql
-- Quem ganhou a corrida de confirmação
ADD COLUMN claimed_by_request_id uuid REFERENCES supplier_requests(id)
-- Snapshot do reserva no momento do pedido
ADD COLUMN backup_supplier_id text REFERENCES suppliers(id)
ADD COLUMN backup_offer_id text
```

**`order_items`:**
```sql
-- Flag de item que precisa de aceite do cliente (data pior)
ADD COLUMN needs_customer_date_acceptance boolean DEFAULT false
-- Data de entrega do backup (se diferente)
ADD COLUMN backup_delivery_date date
```

### Novas tabelas

**`supplier_request_escalations`:**
```sql
CREATE TABLE supplier_request_escalations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id    uuid NOT NULL REFERENCES supplier_requests(id),
  level         int NOT NULL,       -- 0, 10, 20, 30, 40, T
  channel       text NOT NULL,      -- 'app', 'email', 'whatsapp', 'ai_call', 'team_task'
  triggered_at  timestamptz NOT NULL DEFAULT now(),
  delivered_at  timestamptz,
  delivery_status text DEFAULT 'pending'
);
```

### Novas configs em `ccm_configs`

| key | scope | value (default) |
|---|---|---|
| `ccm_supplier_backup_enabled` | global | `'false'` |
| `supplier_response_timeout_minutes` | global | `'45'` |
| `supplier_response_timeout_min_minutes` | global | `'15'` |
| `payment_estimate_minutes` | global | `'15'` |
| `backup_response_estimate_minutes` | global | `'15'` |
| `backup_cost_tolerance_pct` | global | `'5'` |

### Novo pg_cron job

```sql
SELECT cron.schedule(
  'check-supplier-request-timeouts',
  '*/2 * * * *',  -- cada 2 minutos
  $$SELECT public.check_supplier_request_timeouts()$$
);
```

---

## 14. Migrações Planejadas

**Migration 0067: `supplier_backup_infrastructure`**
1. Extend `supplier_requests` CHECK constraint (adicionar `expirado`, `transferido`)
2. Add `parent_request_id` column
3. Add `backup_supplier_id`, `backup_offer_id`, `claimed_by_request_id` on `supplier_request_lines`
4. Add `needs_customer_date_acceptance`, `backup_delivery_date` on `order_items`
5. Create `supplier_request_escalations` table
6. Insert feature flag `ccm_supplier_backup_enabled` (ON CONFLICT DO NOTHING)
7. Insert config keys (timeout, estimates, tolerance)
8. Create RPC `check_supplier_request_timeouts()` (pg_cron target)
9. Create RPC `transfer_items_to_backup(request_id, line_ids[])` — cria round 2 request
10. Create RPC `claim_item_atomic(line_id, request_id)` — race-safe claim
11. Schedule pg_cron job

**Princípio:** tudo idempotente (IF NOT EXISTS, ON CONFLICT DO NOTHING), tudo dentro de um BEGIN/COMMIT, flag OFF por padrão.

---

## 15. Riscos de Regressão

| # | Risco | Severidade | Mitigação |
|---|---|---|---|
| R1 | Alterar `confirm_supplier_request` pode quebrar confirmação atual | ALTA | Novo RPC separado (`confirm_supplier_request_v2`) ou extensão condicional (flag OFF = bypass completo) |
| R2 | Novo status `expirado` pode confundir `check_order_request_gate` | MÉDIA | O gate já conta `NOT IN ('aguardando_confirmacao', 'revisao_necessaria')` como resolvido → `expirado` cairia como "resolvido". Precisamos decidir: expirado = resolvido (item foi pro backup) ou expirado = bloqueante (time precisa agir)? |
| R3 | pg_cron job novo pode conflitar com `expire-payment-locks` | BAIXA | Jobs diferentes, nomes diferentes, não compartilham tabelas |
| R4 | `round_number > 1` com idempotency_key hardcoded `:r1` | MÉDIA | A criação do request de backup precisa gerar key `:r2`, `:r3`, etc. Se reutilizar o RPC `create_supplier_requests_for_order`, o idempotency_key precisa incluir `round_number` |
| R5 | Atomic claim race com `customer_acceptance_required` | MÉDIA | Se vencedor confirma 3 itens e reserva confirma 2, e um dos 2 do reserva tem data pior: o `customer_acceptance_required` precisa ser por item, não global |
| R6 | Testes existentes dependem de um único round | BAIXA | Todos os 25 test files de node:test + 7 vitest-only files podem rodar com flag OFF → sem mudança comportamental |
| R7 | `order_notification_outbox` polling pode ficar lento com mais event types | BAIXA | Já tem index por status; volume é baixo |

---

## 16. Plano de Implementação Incremental

### Fase 1 — Schema + Flag (1 migration, 0 lógica)
- Migration 0067: tabelas, colunas, configs, flag OFF
- Aplica em DEV, roda testes existentes → ZERO regressão
- **Critério de saída:** tsc ok, npm test ok, build ok

### Fase 2 — Timer de Expiração (pg_cron + RPC)
- RPC `check_supplier_request_timeouts()` que busca requests expirados
- Popula `expires_at` na criação do request (quando flag ON)
- pg_cron job
- **Dependência:** Fase 1
- **Teste:** criar request com expires_at = now()-1min, verificar que pg_cron marca como expirado

### Fase 3 — Escada de Escalation
- Tabela `supplier_request_escalations` já criada na Fase 1
- Lógica no `check_supplier_request_timeouts`: verifica elapsed time e dispara nível adequado
- Outbox events para cada canal
- **Dependência:** Fase 2
- **Teste:** simular relógio avançando e verificar que escalations são criados nos momentos certos

### Fase 4 — Handoff para Reserva
- RPC `transfer_items_to_backup()`: cria request round 2 para o backup
- Backend: snapshot do backup_supplier no checkout (`pedido.mjs`)
- Lógica de handoff: timeout do vencedor → criar request para reserva
- **Dependência:** Fase 3
- **Teste:** vencedor timeout → request criado para reserva, gate continua bloqueado

### Fase 5 — Claim Atômico
- RPC `claim_item_atomic()`: race-safe
- Extend `confirm_supplier_request` para chamar claim por linha
- Cenário: vencedor e reserva confirmam simultaneamente → um ganha, outro notificado
- **Dependência:** Fase 4
- **Teste:** concurrent confirm → exatamente 1 vencedor

### Fase 6 — UX Cliente (Data Pior)
- Frontend: exibir itens com data alterada
- Lógica de decisão: mesma data = troca silenciosa, data pior = aceite do cliente
- Extend `customer_acceptance` para ser por item
- **Dependência:** Fase 5
- **Teste:** backup com data pior → cliente vê prompt → aceita/remove

### Fase 7 — Integração CCM Stock (opcional, depende de ccm_stock_enabled)
- Lógica no checkout: se item tem estoque CCM → pula supplier_request
- Se estoque parcial → request só para o gap
- **Dependência:** Bloco 1 V2 (ccm_stock_enabled ON) + Fase 4
- **Teste:** item com CCM stock → sem request; item parcial → request para diferença

### Fase 8 — Testes E2E + Regressão
- 30 cenários conforme spec (ver item 17)
- Teste de concorrência (claim atômico)
- Regressão: flag OFF → fluxo idêntico ao atual
- **Dependência:** Fase 7

---

## 17. Testes Obrigatórios

### Grupo A — Timer e Expiração
| # | Cenário | Critério |
|---|---|---|
| A1 | Request criado com T=45 → expires_at = sent_at + 45min | campo correto |
| A2 | T dinâmico: cutoff em 30min → T_efetivo < 45 | calcula corretamente |
| A3 | T dinâmico: cutoff amanhã → T_efetivo = T_config (45) | sem pressão = default |
| A4 | pg_cron marca request expirado após T | status = expirado |
| A5 | Request confirmado antes de T → não expira | confirmado prevalece |

### Grupo B — Escada de Escalation
| # | Cenário | Critério |
|---|---|---|
| B1 | t=0: app + email enviados | outbox com 2 entries |
| B2 | t=10: reminder app | escalation nível 10 |
| B3 | t=20: WhatsApp + app + email | 3 canais |
| B4 | t=30: AI call placeholder | outbox event |
| B5 | t=40: team task | outbox para admin |
| B6 | t=T: avaliar backup | handoff triggered |

### Grupo C — Handoff para Reserva
| # | Cenário | Critério |
|---|---|---|
| C1 | Vencedor timeout → request round 2 criado para reserva | round_number=2, supplier correto |
| C2 | Vencedor confirma "indisponível" → handoff imediato | sem esperar T |
| C3 | Vencedor confirma 3/5 → 2 itens vão pro reserva | request parcial |
| C4 | Reserva não existe (produto single-supplier) → team task | sem request round 2 |
| C5 | Gate bloqueado enquanto reserva pendente | all_resolved=false |

### Grupo D — Claim Atômico
| # | Cenário | Critério |
|---|---|---|
| D1 | Vencedor confirma antes do reserva | vencedor ganha |
| D2 | Reserva confirma antes do vencedor | reserva ganha |
| D3 | Ambos simultaneamente (concurrent) | exatamente 1 ganha |
| D4 | Vencedor confirma 3 itens, reserva confirma 2 | splits corretos |

### Grupo E — Data / Custo
| # | Cenário | Critério |
|---|---|---|
| E1 | Reserva mesma data, custo ≤ 5% → troca silenciosa | sem prompt cliente |
| E2 | Reserva data pior → prompt cliente | customer_acceptance |
| E3 | Reserva custo > 5% → prompt cliente | threshold respeitado |
| E4 | Cliente aceita data pior → pedido avança | gate libera |
| E5 | Cliente remove item com data pior → pedido recalcula | totais atualizados |

### Grupo F — Backup Timeout
| # | Cenário | Critério |
|---|---|---|
| F1 | Reserva timeout → team task | NÃO vai para 3º fornecedor |
| F2 | Pedido com 2 fornecedores, 1 timeout → backup só dos itens daquele | isolamento correto |

### Grupo G — Integração
| # | Cenário | Critério |
|---|---|---|
| G1 | Flag OFF → fluxo idêntico ao atual | zero regressão |
| G2 | Flag ON + CCM stock available → pula request | integração CCM |
| G3 | Flag ON + CCM stock parcial → request para diferença | split correto |
| G4 | Pagamento só libera quando todos os requests (incluindo backup) resolvidos | gate funciona |
| G5 | Cancelamento do pedido cancela requests de todos os rounds | cleanup correto |

### Grupo H — Idempotência
| # | Cenário | Critério |
|---|---|---|
| H1 | Criar request round 2 duas vezes → 1 criado | idempotency_key |
| H2 | Claim atômico chamado 2x para mesmo item → 1 sucesso | idempotente |
| H3 | pg_cron roda 2x no mesmo minuto → sem duplicação | check de status antes |

### Teste de Concorrência (separado)
| # | Cenário | Critério |
|---|---|---|
| CC1 | 10 confirms simultâneos para a mesma linha → exatamente 1 ganha | pg advisory lock ou FOR UPDATE |

---

## Resumo de Decisões Pendentes (para aprovar antes da implementação)

1. **Onde guardar o backup:** snapshot no checkout (Opção A, recomendada) vs derivar em tempo real (Opção B)?
2. **Status `expirado` no gate:** conta como "resolvido" (item foi pro backup) ou "bloqueante" (time precisa agir)?
3. **Granularidade de `customer_acceptance`:** global (como hoje) ou por item?
4. **T_MINIMO:** 15 minutos é ok?
5. **Backend cron vs pg_cron para escalation:** pg_cron detecta + outbox notifica (recomendado) vs backend faz tudo?
6. **Nomenclatura do status do vencedor após handoff:** `expirado` vs `transferido` vs `timeout`?

---

*Auditoria concluída. Aguardando aprovação antes de qualquer alteração de código.*
