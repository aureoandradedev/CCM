# Bloco 2 V2 — AUDITORIA (Fase 1)

**Data:** 2026-11-26
**Branch:** feature/pedro @ 0ca90f0
**Escopo:** Backup supplier flow — somente auditoria, nenhuma alteração de codigo.

---

## 1. Ranking / Seleção de Fornecedor

### Estado atual
- **products.supplier_id** (text, FK → suppliers.id) — cada produto aponta para UM fornecedor. Definido na importacao de catalogo via `catalog-processor.ts` + `matching_bindings`.
- **order_items.supplier_id** — copiado do produto no momento da venda pelo RPC `create_order_atomic` (0025).
- **orders.supplier_ids** (text[]) — array distinto dos supplier_ids dos itens.
- **supplier_requests** (0058) — criadas por `create_supplier_requests_for_order`, que agrupa `p_suppliers` (vindo do backend), 1 request por supplier_id.

### Mecanismo de seleção
- **NAO existe ranking/scoring**. O supplier_id vem do catalogo (1 fornecedor por produto). O backend monta `p_suppliers` agrupando order_items por supplier_id.
- **matching_bindings** (0031) liga master_product → supplier_offer. Apenas 1 binding ativo por master_product — nao suporta fornecedor secundario.

### Lacunas para backup
1. **Sem conceito de "segundo fornecedor"** — products/order_items tem campo para 1 supplier_id.
2. **Sem ranking de custo/desempenho** — nao ha tabela de scores.
3. **matching_bindings** so permite 1 binding ativo — precisara de coluna `rank` ou similar.
4. **create_supplier_requests_for_order** cria 1 request por supplier, round_number fixo em 1 — sem logica de round 2 (backup).

---

## 2. supplier_requests — Auditoria completa

### Schema (0058)
```
supplier_requests:
  id, order_id, supplier_id, status, round_number (default 1),
  sent_at, viewed_at, responded_at, responded_by, expires_at,
  created_at, idempotency_key (UNIQUE)

  status CHECK: aguardando_confirmacao | confirmado | confirmado_parcial |
                divergencia | revisao_necessaria | cancelado
```

```
supplier_request_lines:
  id, supplier_request_id, order_item_id, master_product_id,
  product_name, quantity_requested, unit, unit_cost_centavos,
  quantity_confirmed, status, cost_confirmed_centavos, notes

  status CHECK (nullable): pendente | confirmado | confirmado_parcial |
                           indisponivel | divergencia_quantidade |
                           divergencia_custo | revisao_necessaria
```

### RPCs existentes (0058)
| RPC | Chamador | Funcao |
|-----|----------|--------|
| create_supplier_requests_for_order | service_role | Cria requests + lines + outbox |
| confirm_supplier_request | authenticated (owns_supplier) | Supplier confirma item a item |
| check_order_request_gate | service_role | Avalia se todas requests resolvidas; avanca ordem |
| create_official_pos_from_requests | service_role | Cria POs oficiais apos pagamento |
| cancel_order_requests | service_role | Cancela requests pre-pagamento |
| mark_request_viewed | authenticated (owns_supplier) | Marca viewed_at |

### Lacunas para Bloco 2
1. **round_number hard-coded = 1** — sem incremento para round 2 (backup).
2. **Status faltando**: `transferido`, `expirado`, `backup_aguardando`.
3. **expires_at**: coluna existe mas NUNCA e preenchida — sem TTL/timer.
4. **Sem coluna backup_supplier_id** ou referencia ao request original.
5. **check_order_request_gate** so tem 2 estados finais: avanca ou pede aceite — nao tem "aguardando backup".
6. **confirm_supplier_request** so aceita status=aguardando_confirmacao — sem logica de race/claim.

---

## 3. Timers / Jobs / Scheduling

### Infraestrutura existente
1. **pg_cron** (0064) — extension ativa, 1 job: `expire-payment-locks` (cada minuto).
2. **order_notification_outbox** (0057) — tabela de outbox para notificacoes async, processada por worker backend.
3. **order_events** (0001) — audit trail com type/data/actor.

### O que NAO existe
- **Nenhum timer de expiração para supplier_requests** — expires_at nunca e preenchido.
- **Nenhuma notification ladder** (min 0/10/20/30/40/T) — nem tabela nem job.
- **Nenhum scheduler para notificacoes escalonadas** (app → email → WhatsApp → AI call → task).
- **Nenhuma logica de pausa** de timer fora de horario comercial.
- **Nenhum job de avaliacao de backup** (apos T_efetivo).

### Opcoes para implementar timers

| Opcao | Prós | Contras |
|-------|------|---------|
| **pg_cron** (SQL puro) | Ja esta habilitado; sem latencia; transacional | Resolucao minima = 1 min; logica complexa em PL/pgSQL |
| **Backend worker** (Express cron/setInterval) | TS nativo; logica rica | Nao transacional com DB; requer keep-alive |
| **Supabase Edge Functions** + pg_net | Serverless; timeout independente | Plano gratuito tem cold-start; pg_net pode nao estar habilitado |

**Recomendacao**: pg_cron para expiração + backend worker para notification ladder.
pg_cron ja roda a cada minuto; adicionar job `evaluate-supplier-timeouts` que checa expires_at.
Backend worker ja processa outbox — estender para consumir "notification_scheduled" events.

---

## 4. Horario Comercial do Fornecedor

### Schema existente (0033)
```
holiday_calendars:
  id, scope (national|state|municipal), state_code, city_name,
  holiday_date, name, recurring, created_by

supplier_commercial_terms (colunas adicionadas em 0033):
  business_hours jsonb — {"1":{"open":"08:00","close":"17:00"}, ...}
  lead_time_minutes int (default 30)
```

### Funcoes SQL (0033)
- **resolve_holidays(state, city)** → date[] (merge nacional + estadual + municipal)
- **effective_cutoff(supplier_id, dow)** → (cutoff_time, is_open)
- **add_business_days_v2(date, int, date[])** — com array de feriados

### Funcoes TypeScript (src/lib/supplier-calendar.ts)
- **resolveHolidays(state, city, calendars)** → string[]
- **resolveSupplierCutoff(terms, dayOfWeekISO, globalCutoff)** → CutoffResult
- **findNextValidOrderDay(terms, holidays, ...)** → Date | null
- **calculateExpectedAvailabilityDateV2(...)** — data de disponibilidade
- **isAfterSupplierCutoff(terms)** → boolean

### Adequacao para timer pausing
A infraestrutura de horario comercial e **robusta e pronta para uso**:
- business_hours por dia da semana com open/close
- Feriados por escopo geografico
- effective_cutoff ja calcula cutoff real = close - lead_time
- isAfterSupplierCutoff verifica se passou do horario

**O que falta**: funcao que calcula "tempo corrido dentro do horario comercial" (time-in-business-hours). Hoje so calcula dias — nao minutos. Para o timer de T=45min pausado fora do horario, precisamos de:
1. `addBusinessMinutes(start, minutes, supplierCalendar)` — avanca N minutos dentro do horario
2. `businessMinutesBetween(start, end, supplierCalendar)` — conta minutos uteis entre dois instantes

---

## 5. T padrao = 45 min

### Ladder de notificacao (spec)
| Minuto | Acao |
|--------|------|
| 0 | Notificacao app + email |
| 10 | Segunda notificacao (push/app) |
| 20 | WhatsApp |
| 30 | Chamada IA |
| 40 | Task equipe "ligar agora" |
| T_efetivo | Avaliar backup |

### Estado atual
- **NADA implementado.** Nenhuma notificacao escalonada. Apenas 1 outbox event (`nova_solicitacao_fornecedor`) no momento da criacao.
- `expires_at` na supplier_requests existe mas nunca e preenchido.

### O que construir
1. Preencher `expires_at = now() + T_efetivo` ao criar request.
2. Tabela `notification_schedule` (ou estender outbox) com (request_id, step, trigger_at, status).
3. Job pg_cron ou backend worker que avalia `trigger_at <= now()` e dispara.
4. Pausa/retomada usando business hours do fornecedor.

---

## 6. T dinamico

### Formula (spec)
```
T_efetivo = min(T_config, minutos_ate_envio - tempo_pagamento - tempo_resposta_reserva)
```
Defaults: T_config=45, tempo_pagamento=30, tempo_resposta_reserva=20

### Regras
- Se T_efetivo <= 0 ou < minimo operacional: **forward imediato** (nunca timer negativo).
- T_config em ccm_configs (key='supplier_response_timeout_minutes', default 45).
- tempo_pagamento e tempo_resposta_reserva tambem configuraveis.

### Estado atual
- **NADA implementado.** Nao existe calculo de T_efetivo.
- Nao existe calculo de "minutos ate envio" (baseado em delivery_date do pedido - prazo_entrega_cd - tempo_separacao).

### O que construir
1. Funcao pura `calculateEffectiveT(deliveryDate, supplierLeadTime, paymentBuffer, reserveBuffer, tConfig)` → minutes | 'immediate'.
2. Chamar no momento da criacao do supplier_request para definir expires_at.
3. Config keys em ccm_configs.

---

## 7. Modelo Winner / Backup

### Estado atual
- **NAO existe conceito de backup.** Cada produto tem 1 supplier_id. Cada order gera 1 supplier_request por supplier.
- **matching_bindings** (0031): 1 binding ativo por master_product. Sem rank.
- **supplier_offers** e **supplier_commercial_terms**: existem por fornecedor, mas sem "alternativas" rankeadas.

### Modelo proposto (spec)
1. **Winner** = fornecedor cujo binding esta ativo (rank 1).
2. **Backup** = fornecedor com binding de rank 2 (se existir, ativo, custo dentro de X%).
3. Ao expirar T_efetivo do winner sem resposta → transferir para backup.
4. Se backup tambem nao responde → decisao da equipe (NUNCA auto-forward para 3o).

### Schema necessario
- `matching_bindings`: adicionar `rank int DEFAULT 1` + `is_backup boolean DEFAULT false`.
- `supplier_requests`: adicionar `parent_request_id uuid` (FK self) para rastrear "veio de qual request".
- Novo status: `expirado` e `transferido`.
- Nova config: `ccm_supplier_backup_enabled` (default false).
- Nova config: `backup_cost_tolerance_pct` (default 10) por secao/global.

---

## 8. Estrategia de Claim Atomico

### Cenario de race
Se winner e backup receberem a request quase simultaneamente (edge case), ou se winner responder DEPOIS de expirar:

### Proposta
```sql
-- Atomic claim: primeiro a confirmar ganha
UPDATE supplier_requests
SET status = 'confirmado', responded_at = now()
WHERE id = p_request_id
  AND status = 'aguardando_confirmacao'  -- guard: ainda nao respondida
RETURNING id;
-- Se RETURNING vazio → outro supplier ja respondeu (race perdida)
```

### Estado atual
- `confirm_supplier_request` (0058) ja usa `SELECT ... FOR UPDATE` no request.
- Porem so 1 supplier pode responder (nao ha 2 requests concorrentes para o mesmo item).
- **Para o Bloco 2**: quando winner e backup tem requests simultaneas, o claim atomico e necessario.
- O RPC existente ja tem a estrutura certa — precisa ser estendido para:
  1. Verificar se a "outra" request (winner ou backup) ja foi confirmada.
  2. Se sim, cancelar a request atual (perdeu o race).
  3. Se nao, confirmar e cancelar a outra.

### Idempotencia
- Idempotency_key ja existe: `order_id:sr:supplier_id:r{round}`.
- Para backup: key seria `order_id:sr:supplier_id:r2` (round 2).
- **Risco**: se winner responder apos transferencia, o claim precisa verificar se backup ja confirmou.

---

## 9. Backup Timeout Handling

### Cenario
1. Winner nao responde em T_efetivo → transferir para backup.
2. Backup nao responde em T_efetivo → escalar para equipe.
3. **NUNCA auto-forward para 3o fornecedor.**

### Estado atual
- **NADA implementado.** Sem timer, sem transferencia, sem escalacao.

### O que construir
1. **Job pg_cron `evaluate-supplier-timeouts`** (a cada minuto):
   - Buscar requests com `status = 'aguardando_confirmacao' AND expires_at <= now()`.
   - Verificar se backup disponivel (matching_bindings rank 2, ativo, custo ok).
   - Se sim: marcar winner como `expirado`, criar backup request (round 2).
   - Se nao: marcar como `expirado`, criar outbox `decisao_equipe_necessaria`.
2. **Mesmo job para backup timeout**:
   - Request round 2 expirada → criar outbox `decisao_equipe_necessaria`.
   - **NAO criar round 3.**
3. **Cancelar winner request** quando backup confirma.
4. **Cancelar backup request** se winner confirma tardiamente (race).

---

## 10. Decisoes de Data de Entrega (worse-date)

### Cenario
Backup fornecedor pode ter prazo de entrega pior. Regras (spec):
- **Mesma data + custo dentro da tolerancia** → swap transparente, cliente nao sabe.
- **Data pior** → notificar cliente: "aceita nova data ou remove item?"
- **Data melhor** → swap transparente (melhor pra todo mundo).

### Estado atual
- `order_shipments` (0032) tem `expected_delivery_date` por grupo.
- `delivery-promise.ts` calcula data de disponibilidade baseada em calendario do fornecedor.
- `calculateExpectedAvailabilityDateV2` em supplier-calendar.ts.

### O que construir
1. Ao transferir para backup, recalcular delivery date usando termos do backup.
2. Comparar com delivery date original (do winner).
3. Se pior: criar outbox `decisao_data_entrega` (tipo customer, payload com opcoes).
4. Novo status de pedido ou flag: `aguardando_decisao_cliente_data` ou similar.
5. UI para cliente decidir (aceitar nova data / remover item).
6. Payment bloqueado enquanto decisao pendente.

---

## 11. Integracao com Payment Gate

### Estado atual
O fluxo atual de pagamento:

```
checkout → create_order (order_status = 'aguardando-confirmacao')
         → create_supplier_requests (outbox: nova_solicitacao)
         → supplier confirma (confirm_supplier_request)
         → check_order_request_gate
           ├─ sem ajustes → order_status = 'aguardando-pagamento' (pagamento liberado)
           └─ com ajustes → customer_acceptance_required = true
                          → cliente aceita → order_status = 'aguardando-pagamento'
```

### Pontos de bloqueio adicionais (Bloco 2)
Payment deve ser bloqueado TAMBEM quando:
1. **Aguardando backup** — winner expirou, backup em andamento.
2. **Aguardando decisao da equipe** — backup tambem expirou.
3. **Aguardando decisao do cliente sobre data** — backup tem data pior.

### O que mudar em check_order_request_gate
Atualmente conta requests resolvidas vs total. Precisa considerar:
- Requests `expirado` NAO contam como resolvidas.
- Requests round 2 (backup) `aguardando_confirmacao` = NAO resolvida.
- Novo estado intermediario entre "confirmacao concluida" e "pagamento liberado".

---

## 12. Integracao com CCM Stock

### Estado atual (0064)
```
stock_reservations: reservation → payment_lock → sold/released
ccm_stock_available: view (fisico - pagos - travados)
ccm_stock_enabled: flag em ccm_configs (OFF)
```

### Regras para Bloco 2 (spec)
1. **100% CCM stock → pular supplier flow inteiramente.** Nao criar supplier_request.
2. **Split (parte CCM, parte supplier)** → supplier request so para qty do fornecedor.
3. **ccm_qty** ja calculado em `get_order_ccm_display` (0066) por item:
   `ccmQty = sum(sold reservations)`, `supplierQty = totalQty - ccmQty`.

### O que mudar
1. No backend (pre-checkout): identificar itens 100% CCM vs split vs 100% supplier.
2. `create_supplier_requests_for_order`: receber `qty` ajustada (supplier qty, nao total).
3. Para itens 100% CCM: nao criar request. Se TODOS itens sao CCM: order vai direto para aguardando-pagamento.
4. `check_order_request_gate`: contabilizar que itens CCM-only nao precisam de supplier request.

### Integracao com backup
- Se CCM stock diminuir APOS reserva (shortfall) → item volta para supplier flow.
- `lock_ccm_stock_for_payment` ja lida com partial (cria split).
- Backup supplier pode ser acionado para a qty que faltou do CCM.

---

## 13. Schema Minimo

### Novas tabelas
Nenhuma tabela nova necessaria. Estender as existentes.

### Novas colunas

**supplier_requests**:
- `parent_request_id uuid REFERENCES supplier_requests(id)` — FK self para rastrear transferencia
- `transfer_reason text` — 'timeout' | 'manual'
- Status adicionais no CHECK: `expirado`, `transferido`

**matching_bindings** (ou nova tabela `supplier_alternatives`):
- `rank int DEFAULT 1` — 1=winner, 2=backup
- **OU** nova tabela `supplier_product_alternatives` para nao poluir matching_bindings

**ccm_configs** (novas keys):
- `ccm_supplier_backup_enabled` (default false)
- `supplier_response_timeout_minutes` (default 45)
- `backup_cost_tolerance_pct` (default 10)
- `payment_buffer_minutes` (default 30)
- `reserve_response_buffer_minutes` (default 20)
- `supplier_min_operational_timeout_minutes` (default 15)

**notification_schedule** (nova tabela):
```sql
CREATE TABLE notification_schedule (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_request_id uuid NOT NULL REFERENCES supplier_requests(id),
  step int NOT NULL,  -- 0,10,20,30,40,T
  trigger_at timestamptz NOT NULL,
  channel text NOT NULL,  -- app|email|whatsapp|ai_call|team_task
  status text NOT NULL DEFAULT 'pending',
  executed_at timestamptz,
  UNIQUE(supplier_request_id, step)
);
```

### Colunas modificadas
Nenhuma coluna existente precisa ser removida ou renomeada.

---

## 14. Migrations Planejadas

### Migration 0067: supplier_backup_foundation
1. ALTER supplier_requests: add `parent_request_id`, `transfer_reason`
2. Extend status CHECK: add `expirado`, `transferido`
3. INSERT ccm_configs: 6 novas keys
4. CREATE notification_schedule table + RLS
5. Extend matching_bindings OR create supplier_product_alternatives

### Migration 0068: backup_rpcs
1. RPC `transfer_to_backup(request_id)` — atomico: expirar winner, criar backup request, agendar notifications
2. RPC `claim_supplier_confirmation(request_id, supplier_id)` — atomic claim com race guard
3. RPC `evaluate_expired_requests()` — pg_cron handler
4. RPC `resolve_customer_date_decision(order_id, decision)` — aceitar nova data ou remover item

### Migration 0069: notification_ladder
1. RPC `schedule_notification_ladder(request_id, t_efetivo)` — cria rows em notification_schedule
2. RPC `fire_pending_notifications()` — pg_cron handler para disparar
3. Funcao `calculate_business_expires_at(start, minutes, supplier_id)` — com business hours

---

## 15. Riscos de Regressao

### ALTO RISCO
1. **check_order_request_gate** — alterar logica de "todas resolvidas" pode bloquear pagamento indevidamente em pedidos sem backup habilitado. **Mitigacao**: condicionar logica de backup ao flag `ccm_supplier_backup_enabled`.
2. **confirm_supplier_request** — adicionar logica de race pode rejeitar confirmacoes validas. **Mitigacao**: manter compatibilidade total quando round_number=1 e nao existe backup.
3. **create_supplier_requests_for_order** — alterar qty para CCM split pode quebrar calculo de totais. **Mitigacao**: testar com flag OFF (comportamento identico ao atual).
4. **order_notification_outbox** idempotency_key — novos event types podem colidir. **Mitigacao**: incluir round_number no key.

### MEDIO RISCO
5. **pg_cron jobs** — adicionar novo job pode conflitar com expire-payment-locks. **Mitigacao**: jobs independentes, sem overlap de tabelas.
6. **Frontend** — status `expirado`/`transferido` nao reconhecidos pela UI. **Mitigacao**: adicionar labels em ORDER_STATUS / supplier status display.

### BAIXO RISCO
7. **matching_bindings** — adicionar rank pode afetar catalog processor. **Mitigacao**: default rank=1, catalog processor nao altera rank.
8. **supplier_calendar** — funcoes puras, sem side effects. Adicionar `addBusinessMinutes` nao afeta existentes.

---

## 16. Plano Incremental (8 Etapas)

### Etapa 1 — Foundation (flag OFF, zero impacto)
- Migration 0067: novas colunas/configs/tabela
- Flag `ccm_supplier_backup_enabled = false`
- Testes: schema existe, flag OFF, fluxo existente inalterado

### Etapa 2 — Timer infrastructure
- `addBusinessMinutes` + `businessMinutesBetween` em supplier-calendar.ts
- RPC `calculate_business_expires_at` (SQL)
- Preencher `expires_at` ao criar request (baseado em T_efetivo)
- notification_schedule rows criadas ao criar request
- Testes: calculo de T_efetivo, business hours, feriados

### Etapa 3 — Notification ladder
- RPC `fire_pending_notifications` + pg_cron job
- Outbox events: `notificacao_app`, `notificacao_email`, `notificacao_whatsapp`, `notificacao_ai_call`, `notificacao_task_equipe`
- Backend worker: consumir novos event types
- Testes: ladder completa (6 steps), pausa fora de horario

### Etapa 4 — Backup supplier selection
- Estender matching_bindings com rank ou criar alternatives table
- Funcao `findBackupSupplier(masterProductId, winnerId, costTolerance)` → supplier_id | null
- Config: `backup_cost_tolerance_pct`
- Testes: backup disponivel, indisponivel, custo acima

### Etapa 5 — Timeout + transfer
- RPC `evaluate_expired_requests` + pg_cron job
- RPC `transfer_to_backup`
- Status transitions: aguardando → expirado → (backup) aguardando
- Testes: timeout triggers backup, backup timeout triggers team, race winner→backup

### Etapa 6 — Atomic claim + race resolution
- Estender `confirm_supplier_request` com race guard
- Se outro supplier ja confirmou → rejeitar com mensagem
- Cancel automatico do request perdedor
- Testes: concurrent confirmations (100 pairs), late winner, late backup

### Etapa 7 — Date decisions + payment gate
- Recalcular delivery date ao transferir
- UI de decisao para cliente (aceitar data / remover item)
- Estender check_order_request_gate para novos estados
- Payment blocked enquanto decisoes pendentes
- Testes: same date swap, worse date decision, payment gate states

### Etapa 8 — CCM stock integration + polish
- Excluir itens 100% CCM do supplier flow
- Split items: supplier request so para supplier qty
- Shortfall → reentrar no supplier flow
- UI: timeline adaptada (CCM vs supplier vs split)
- Testes: 100% CCM skip, split order, shortfall mid-flow

---

## 17. Testes Requeridos

### Unit tests (pure functions)
1. calculateEffectiveT — normal, zero, negative, immediate
2. addBusinessMinutes — across midnight, weekend, holiday
3. businessMinutesBetween — same day, multi-day, skipping closed days
4. findBackupSupplier — exists, not exists, cost too high, inactive
5. isWithinCostTolerance — edge cases (0%, exact, 1 centavo over)

### Integration tests (Supabase RPCs)
6. transfer_to_backup — winner expirado, backup criado, notifications agendadas
7. claim_supplier_confirmation — first claim wins, second rejected
8. evaluate_expired_requests — com e sem backup disponivel
9. fire_pending_notifications — pending → executed, skip paused
10. check_order_request_gate — with backup in progress (should block payment)
11. schedule_notification_ladder — 6 steps criados com trigger_at corretos

### E2E scenarios
12. Happy path: winner confirma a tempo
13. Winner timeout → backup confirma → swap transparente
14. Winner timeout → backup timeout → team decision
15. Winner timeout → backup com data pior → customer decide aceitar
16. Winner timeout → backup com data pior → customer decide remover
17. Late winner (apos transferencia) → race resolution
18. Late backup (apos team decision) → ignored
19. 100% CCM items → skip supplier flow
20. Split order: CCM + supplier → partial flow
21. CCM shortfall → item enters supplier flow
22. Payment gate: blocked while backup pending, released when resolved
23. Flag OFF: zero change in behavior
24. Flag ON → OFF mid-flight: graceful degradation

### Concurrency
25. 100 concurrent confirmation pairs (winner × backup) — exactly 1 wins per item
26. Concurrent timeout evaluation — idempotent (no double transfer)
27. Concurrent outbox processing — no duplicate notifications

### Regression
28. Existing checkout sem pagamento — unchanged with flag OFF
29. Existing supplier confirmation (single supplier) — unchanged
30. Existing CCM stock flow — unchanged with backup flag OFF

---

## Resumo de Decisoes Abertas

| # | Decisao | Opcoes | Recomendacao |
|---|---------|--------|--------------|
| D1 | Onde guardar backup supplier? | matching_bindings + rank | Nova tabela `supplier_product_alternatives` (menos risco de regressao) |
| D2 | Timer engine | pg_cron vs backend worker vs hibrido | Hibrido: pg_cron para expirar, backend worker para notifications |
| D3 | Notification channels | Outbox generico vs tabela dedicada | notification_schedule dedicada (mais controle de steps/pausa) |
| D4 | Business minutes calculation | SQL vs TypeScript | Ambos: SQL para expires_at, TS para display/calculo de tempo restante |
| D5 | Minimum operational timeout | Config vs hardcoded | Config key `supplier_min_operational_timeout_minutes` (default 15) |
| D6 | Cost tolerance scope | Global vs por secao | Config scoped: ccm_configs com scope='section:{slug}' + fallback global |

---

**STATUS: AUDITORIA COMPLETA. AGUARDANDO APROVACAO PARA FASE 2 (SCHEMA PROPOSAL).**
