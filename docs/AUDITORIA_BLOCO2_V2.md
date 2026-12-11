# Auditoria Bloco 2 V2 — Fornecedor Reserva

**Data:** 2026-11-26
**Branch:** feature/pedro
**Escopo:** Auditoria completa dos 17 itens antes de qualquer alteração de código.

---

## 1. Como funciona ranking/seleção de fornecedor HOJE

### Ranking Engine (`src/lib/ranking/engine.ts` + `config.ts` + `types.ts`)

**Pesos:** Custo 60%, Estoque 20%, Prazo 20% (somam 100).

**Critério de recomendação (R6.1):** O score ponderado é apenas BI informativo. A decisão real segue: **menor `unit_cost_centavos` entre ofertas elegíveis com `stock > 0`**. Se empate exato → `ambiguous = true`, nenhuma recomendação automática.

**Fluxo:**
1. `supplier_offers` com `status = 'ativa'` são filtradas.
2. Para cada `master_product_id`, `rankProductOffers()` calcula scores relativos.
3. `recommended_offer_id` é gravado em `products.winning_offer_id` via `sourcing_selections`.
4. No checkout (`pedido.mjs:montarItens`), cada item lê `products.supplier_id` → que mapeia para o fornecedor vencedor.

**Resultado:** Hoje existe UM ÚNICO fornecedor por produto no momento do checkout. Não há conceito de vencedor/reserva. O ranking escolhe 1, e esse fornecedor recebe a `supplier_request`.

### Seleção no Checkout (`backend/lib/pedido.mjs`)

Itens são agrupados por `supplier_id`. O backend chama `create_supplier_requests_for_order` com um payload por fornecedor. Cada `supplier_request` recebe `round_number = 1`.

**Lacuna para Bloco 2:** Não existe `round_number > 1`, nem mecanismo de transferência.

---

## 2. `supplier_request` atual (0058)

### Tabela `supplier_requests`

| Coluna | Tipo | Descrição |
|--------|------|-----------|
| id | uuid PK | |
| order_id | uuid FK orders | |
| supplier_id | text FK suppliers | |
| status | text | `aguardando_confirmacao`, `confirmado`, `confirmado_parcial`, `divergencia`, `revisao_necessaria`, `cancelado` |
| round_number | int (default 1) | Já existe, mas sempre = 1 hoje |
| sent_at | timestamptz | |
| viewed_at | timestamptz | Idempotente (G6) |
| responded_at | timestamptz | |
| responded_by | uuid FK profiles | |
| expires_at | timestamptz | **Existe mas NÃO é usado** — nunca é populado |
| idempotency_key | text UNIQUE | `{order_id}:sr:{supplier_id}:r{round}` |

### Tabela `supplier_request_lines`

Linhas individuais por `order_item_id`. Status por linha: `pendente`, `confirmado`, `confirmado_parcial`, `indisponivel`, `divergencia_quantidade`, `divergencia_custo`, `revisao_necessaria`.

### RPCs existentes

| RPC | Permissão | Descrição |
|-----|-----------|-----------|
| `create_supplier_requests_for_order` | service_role | Cria requests + lines + outbox. Idempotente. |
| `confirm_supplier_request` | authenticated (owns_supplier) | Fornecedor confirma item a item. Atualiza `order_items.qty_confirmed`. |
| `check_order_request_gate` | service_role | Verifica se todas as requests foram resolvidas. Auto-avança se sem ajustes. |
| `create_official_pos_from_requests` | service_role | Pós-pagamento: cria POs oficiais. Idempotente. |
| `cancel_order_requests` | service_role | Cancela requests pendentes. |
| `mark_request_viewed` | authenticated | Marca viewed_at (idempotente). |

### Observações para Bloco 2

- `round_number` já existe → pode ser usado para distinguir round 1 (vencedor) de round 2 (reserva).
- `expires_at` já existe → pode receber o T calculado.
- `idempotency_key` inclui `:r{round}` → suporta nativamente múltiplos rounds.
- `status` NÃO inclui `transferred` → precisa ser adicionado.
- Falta coluna `transferred_from_request_id` para rastrear a cadeia.

---

## 3. Timers/jobs existentes

### pg_cron (migration 0064)

Único cron job ativo: `expire_payment_locks` — roda a cada minuto via `cron.schedule('* * * * *', ...)`, chama `expire_payment_locks()` que libera `stock_reservations` com `status = 'payment_lock'` e `locked_until < now()`.

**Padrão reusável para Bloco 2:**
- Função SQL que processa expiração em lote.
- Job pg_cron que roda periodicamente (1 min para payment locks).
- Evento + outbox na expiração.

### Outbox (`order_notification_outbox`, migration 0057)

| event_type | Quando |
|------------|--------|
| `nova_solicitacao_fornecedor` | Request criada |
| `request_respondida` | Fornecedor respondeu |
| `divergencia_fornecedor` | Resposta com divergência |
| `confirmacao_concluida` | Todas requests resolvidas (com ajustes) |
| `pagamento_liberado` | Gate liberou pagamento |
| `po_oficial_criada` | PO criada pós-pagamento |
| `solicitacao_cancelada` | Request cancelada |
| `request_visualizada` | Fornecedor visualizou |

**Para Bloco 2 novos eventos necessários:**
- `request_transferida` — solicitação transferida para reserva
- `request_expirada` — timeout sem resposta
- `escalation_equipe` — escalou para equipe interna
- `data_piorou` — data de entrega mudou, cliente notificado

### Backend Route: `POST /api/outbox/supplier-gate`

Chamada pelo portal do fornecedor (`actions.ts:submitSupplierConfirmation`) após confirmação. Invoca `check_order_request_gate` RPC.

---

## 4. Horários/cortes existentes

### Infraestrutura completa (migrations 0033 + supplier-calendar.ts)

| Conceito | Implementação |
|----------|---------------|
| `holiday_calendars` | Tabela com scope national/state/municipal |
| `supplier_commercial_terms.business_hours` | JSONB `{"1":{"open":"08:00","close":"17:00"}, ...}` (ISO dow) |
| `supplier_commercial_terms.lead_time_minutes` | Default 30 min |
| `supplier_commercial_terms.cutoff_time` | Fallback fixo |
| `ccm_configs.horario_corte_ciclo` | Global fallback |
| `effective_cutoff(supplier_id, dow)` | SQL: close − lead_time, fallback chain |
| `resolveSupplierCutoff()` | TypeScript puro: mesma lógica |
| `findNextValidOrderDay()` | Próximo dia válido considerando tudo |
| `resolveHolidays()` | Merge feriados por contexto geográfico |

**Fallback chain:** `business_hours[dow].close − lead_time` → `cutoff_time` → `global` → `17:30`.

**Para Bloco 2:** Esta infraestrutura é suficiente para calcular T dinâmico (T = dispatch_at − now). O `dispatch_at` seria o próximo horário de despacho válido para o fornecedor reserva.

---

## 5. Como encaixar T padrão 45 min

### Situação atual

`expires_at` em `supplier_requests` existe mas nunca é populado. Não existe cron de expiração de requests.

### Proposta de encaixe

**T45 = 45 minutos contados de `sent_at`.**

Implementação:
1. `create_supplier_requests_for_order` passa a calcular `expires_at = sent_at + interval '45 minutes'`.
2. Novo cron job (`expire_supplier_requests`) roda a cada minuto:
   - `WHERE status = 'aguardando_confirmacao' AND expires_at < now()`
   - Muda status para `expirado` (novo valor de CHECK)
   - Insere outbox `request_expirada`
   - Insere order_event `request_expirada`
3. Tempo T45 armazenado em `ccm_configs` como `supplier_request_ttl_minutes = 45`.

**Riscos:**
- Requests que já estão aguardando sem `expires_at` → migration de backfill NÃO necessária se flag `ccm_supplier_backup_enabled = false` (cron ignora requests sem expires_at ou com flag OFF).
- Race condition: fornecedor confirma no instante da expiração → `confirm_supplier_request` já verifica `status = 'aguardando_confirmacao'`; a expiração muda para `expirado` primeiro → confirmação recebe "ja foi respondida". **Atomicidade garantida pelo `FOR UPDATE` no confirm.**

---

## 6. Como calcular T dinâmico

### Fórmula da spec

```
T_dinamico = max(T45, dispatch_at - now())
```

Onde `dispatch_at` = próximo horário de despacho válido do fornecedor reserva, calculado via `findNextValidOrderDay()` + `resolveSupplierCutoff()`.

### Implementação proposta

**Em SQL (na criação da request):**

```sql
-- Pseudo-código conceitual
v_dispatch_at := calculate_next_dispatch_time(v_backup_supplier_id);
v_t_base := GREATEST(
  interval '45 minutes',
  v_dispatch_at - now()
);
v_expires_at := now() + v_t_base;
```

**Em TypeScript (backend, se preferível):**

O backend já tem acesso a `supplier-calendar.ts` e pode calcular `dispatch_at` usando `findNextValidOrderDay()` + hora de cutoff. Vantagem: reutiliza toda a lógica de feriados/horários.

### Recomendação

**Calcular no backend (Node), não em SQL.** Motivos:
1. `findNextValidOrderDay` + `resolveSupplierCutoff` já existem em TypeScript puro.
2. SQL teria que replicar toda a lógica de feriados + business_hours.
3. Backend já é o ponto de criação das requests (pedido.mjs).

O backend calcula `expires_at` e passa como parâmetro para a RPC.

---

## 7. Modelo vencedor/reserva

### Hoje

Ranking seleciona 1 vencedor (`recommended_offer_id`). Os demais ficam com position 2, 3... mas não são usados operacionalmente.

### Proposta

**Na criação do pedido:**
1. Ranking determina posição 1 (vencedor) e posição 2 (reserva) para cada `master_product_id`.
2. `supplier_request` round 1 → fornecedor vencedor (posição 1).
3. Se round 1 expira/falha → `supplier_request` round 2 → fornecedor reserva (posição 2).
4. Se round 2 expira/falha → escalation para equipe.

**Schema delta necessário:**

```sql
-- supplier_requests: adicionar
ALTER TABLE supplier_requests
  ADD COLUMN transferred_from_request_id uuid REFERENCES supplier_requests(id),
  ADD COLUMN role text DEFAULT 'winner' CHECK (role IN ('winner', 'backup'));

-- status CHECK: adicionar 'expirado', 'transferido'
-- (alterar constraint sr_status_check)
```

**Dados de ranking por pedido:**
- Opção A: Gravar snapshot do ranking na `supplier_request` (campo `ranking_snapshot jsonb`).
- Opção B: Derivar do `products.winning_offer_id` + position 2 no momento do checkout.
- **Recomendação: Opção B** — mais simples, ranking já está calculado. Gravar `backup_supplier_id` e `backup_offer_id` nos `order_items` ou na request.

---

## 8. Estratégia de claim atômico

### Cenário

Dois pedidos simultâneos disputam o mesmo fornecedor reserva. Precisamos garantir que apenas um "claim" a reserva.

### Proposta

**Atomicidade via `FOR UPDATE` no SQL.**

A RPC `transfer_to_backup_supplier` (nova) deve:

```sql
-- 1. Lock a request original
SELECT * FROM supplier_requests WHERE id = p_request_id FOR UPDATE;

-- 2. Verificar que status = 'expirado' (ou 'aguardando_confirmacao' se timeout)
-- Se já foi transferida → retorno idempotente

-- 3. Criar nova request para backup (round 2) — idempotency_key inclui :r2
INSERT INTO supplier_requests (...)
ON CONFLICT (idempotency_key) DO NOTHING
RETURNING id;

-- 4. Marcar a original como 'transferido'
UPDATE supplier_requests SET status = 'transferido', ...
```

**Concorrência entre pedidos diferentes:**
Cada pedido tem suas próprias `supplier_requests`. O claim é por request, não por fornecedor. Dois pedidos podem ambos transferir para o mesmo fornecedor reserva — isso é correto (fornecedor recebe 2 requests independentes).

**Concorrência no MESMO pedido:**
O cron de expiração e um eventual retry simultâneo são protegidos pelo `FOR UPDATE` + idempotency_key `:r2`.

---

## 9. Tratamento reserva sem resposta (backup timeout → equipe)

### Fluxo proposto

```
Vencedor (round 1, T minutos)
  ├─ Confirma → gate resolve normalmente
  ├─ Expira → Transfer para Reserva (round 2, T minutos)
  │    ├─ Confirma → gate resolve
  │    ├─ Expira → Escala para equipe interna
  │    └─ Recusa → Escala para equipe interna
  └─ Recusa → Transfer para Reserva (round 2)
```

### Escalation para equipe

Novo status na request: `escalado`. Novo event_type na outbox: `escalation_equipe`.

A tela do compras/admin já mostra pedidos em `aguardando-confirmacao`. Uma nova badge ou filtro "Escalado" indicaria atenção urgente.

**Equipe pode:**
1. Atribuir manualmente a outro fornecedor → cria request round 3 manual.
2. Confirmar forçado como operação.
3. Cancelar os itens.

---

## 10. Decisão de data pior (date worsening)

### Cenário

Fornecedor reserva tem `lead_time_days` maior → data de disponibilidade piora.

### Hoje

`order_items.expected_availability_date` é gravado no checkout com base no fornecedor vencedor. Se o backup tem prazo diferente, o cliente precisa ser notificado.

### Proposta

Quando ocorre transferência para backup:
1. Recalcular `expected_availability_date` para os itens afetados usando `calculateExpectedAvailabilityDateV2()`.
2. Se a nova data > data original:
   - `customer_acceptance_required = true` (já existe em orders)
   - Outbox `data_piorou` com datas antiga/nova
   - Cliente confirma via `accept_order_adjustments` (já existe)
3. Se a nova data <= data original:
   - Avança normalmente sem perguntar ao cliente

**Risco de regressão:** `accept_order_adjustments` hoje só trata qty/price. Precisa ser estendido para tratar data worsening sem conflitar com a lógica de divergência de quantidade.

---

## 11. Integração com gate de pagamento

### Fluxo atual (`check_order_request_gate`, migration 0058)

```
Todas requests resolvidas?
  ├─ Sim + sem ajustes → order_status = 'aguardando-pagamento'
  ├─ Sim + com ajustes → customer_acceptance_required = true
  └─ Não → permanece em 'aguardando-confirmacao'
```

### Impacto do Bloco 2

O gate HOJE conta requests não-canceladas com `status NOT IN ('aguardando_confirmacao', 'revisao_necessaria')`.

**Novos status afetam a contagem:**
- `expirado` → NÃO é "resolvido" (transferência pendente)
- `transferido` → Deve ser EXCLUÍDO da contagem (já foi substituído pelo round 2)

**Proposta de ajuste no gate:**

```sql
-- Resolvidas: confirmado, confirmado_parcial, divergencia
-- Não-resolvidas: aguardando_confirmacao, revisao_necessaria
-- Ignoradas: cancelado, transferido (foram substituídas)
-- Temporárias: expirado (cron vai transferir em breve)

SELECT
  COUNT(*) FILTER (WHERE status NOT IN ('cancelado','transferido')),
  COUNT(*) FILTER (WHERE status IN ('confirmado','confirmado_parcial','divergencia')
                     AND status NOT IN ('cancelado','transferido'))
INTO v_total_requests, v_resolved_requests
```

**Risco:** Se o cron de expiração criar a request backup ANTES de marcar a original como `transferido`, o gate pode contar temporariamente ambas. Mitigação: fazer tudo na mesma transação SQL.

---

## 12. Integração com estoque CCM

### Fluxo atual (migrations 0064-0066)

```
Checkout → routeAndReserveCcmStock()
  ├─ CCM cobre tudo → 0 qty para supplier → sem request → aguardando-pagamento
  ├─ CCM cobre parcial → qty reduzida para supplier → request com qty menor
  └─ CCM OFF → qty original para supplier → request normal
```

### Impacto do Bloco 2

**Cenário crítico:** Fornecedor vencedor não confirma → transfere para backup → CCM routing original pode estar desatualizado.

**Proposta:** NÃO re-rotear CCM na transferência.
- As reservations CCM foram feitas no checkout e são válidas.
- Apenas a porção "fornecedor" é transferida para o backup.
- Os `qty` já ajustados pelo CCM routing seguem iguais na request de backup.

**Se `ccm_stock_enabled = true` e shortfall no pagamento:**
- `handleShortfall()` em `ccm-payment-lock.mjs` já cria novas supplier_requests.
- Bloco 2 precisa garantir que requests criadas por shortfall também participem do sistema de expiração/backup.

---

## 13. Schema mínimo (delta sobre o que existe)

### Alterações em `supplier_requests`

```sql
-- 1. Novos status
ALTER TABLE supplier_requests DROP CONSTRAINT sr_status_check;
ALTER TABLE supplier_requests ADD CONSTRAINT sr_status_check CHECK (status IN (
  'aguardando_confirmacao',
  'confirmado',
  'confirmado_parcial',
  'divergencia',
  'revisao_necessaria',
  'cancelado',
  'expirado',          -- NEW: timeout sem resposta
  'transferido',       -- NEW: foi substituído por round 2
  'escalado'           -- NEW: equipe deve intervir
));

-- 2. Rastreabilidade
ALTER TABLE supplier_requests
  ADD COLUMN IF NOT EXISTS transferred_from_request_id uuid
    REFERENCES supplier_requests(id),
  ADD COLUMN IF NOT EXISTS role text DEFAULT 'winner'
    CHECK (role IN ('winner','backup'));

-- 3. Feature flag
INSERT INTO ccm_configs (key, scope, value)
VALUES ('ccm_supplier_backup_enabled', 'global', 'false')
ON CONFLICT DO NOTHING;

-- 4. T padrão configurável
INSERT INTO ccm_configs (key, scope, value)
VALUES ('supplier_request_ttl_minutes', 'global', '45')
ON CONFLICT DO NOTHING;
```

### Novo índice

```sql
CREATE INDEX IF NOT EXISTS idx_sr_expires
  ON supplier_requests(expires_at)
  WHERE status = 'aguardando_confirmacao' AND expires_at IS NOT NULL;
```

### Novo cron job

```sql
-- expire_supplier_requests: a cada minuto
SELECT cron.schedule(
  'expire_supplier_requests',
  '* * * * *',
  $$SELECT expire_pending_supplier_requests()$$
);
```

### NÃO precisa

- Nova tabela (tudo cabe em supplier_requests + configs existentes)
- Alterar supplier_request_lines (linhas são copiadas na transferência)
- Alterar order_items (qty_confirmed continua funcionando)
- Alterar orders (customer_acceptance_required já existe)

---

## 14. Migrations previstas

| # | Nome | Conteúdo |
|---|------|----------|
| 0067 | `supplier_backup_infra.sql` | Altera CHECK de status, adiciona colunas `transferred_from_request_id` + `role`, configs, índice. Idempotente. |
| 0068 | `supplier_backup_cron.sql` | Função `expire_pending_supplier_requests()` + cron job. Padrão 0064. |
| 0069 | `supplier_backup_transfer.sql` | RPC `transfer_expired_request_to_backup(p_request_id)`. Atômica: expira + cria round 2 + outbox. |
| 0070 | `supplier_backup_gate_fix.sql` | Ajusta `check_order_request_gate` para ignorar `transferido`/`expirado`. |

**Total: 4 migrations incrementais**, cada uma idempotente e sem breaking changes.

---

## 15. Riscos de regressão

| # | Risco | Severidade | Mitigação |
|---|-------|------------|-----------|
| R1 | Gate conta requests `expirado`/`transferido` como pendentes → pedido fica travado | ALTA | Migration 0070 ajusta contagem antes de habilitar flag |
| R2 | Cron expira request no instante que fornecedor confirma → race condition | MÉDIA | `FOR UPDATE` em ambas RPCs garante serialização |
| R3 | `confirm_supplier_request` aceita status `expirado` como "respondível" | MÉDIA | RPC já verifica `status IN ('aguardando_confirmacao')` — `expirado` é rejeitado naturalmente |
| R4 | `accept_order_adjustments` não trata date worsening | MÉDIA | Estender para incluir comparação de datas (opt-in, atrás da flag) |
| R5 | Backend `create_supplier_requests` não popula `expires_at` → cron ignora | BAIXA | Defaults: se `ccm_supplier_backup_enabled = true`, backend DEVE passar expires_at |
| R6 | Idempotency_key collision entre shortfall-requests e backup-requests | BAIXA | Keys são diferentes: shortfall usa `:sr:`, backup usa `:sr:{sid}:r2` |
| R7 | Portal do fornecedor não mostra requests de round 2 | BAIXA | RLS policies já permitem SELECT por `owns_supplier` — round 2 aparece automaticamente |
| R8 | Outbox duplica notificações (round 1 expirado + round 2 criado) | BAIXA | Idempotency_key diferente por round → são notificações distintas (correto) |
| R9 | Suites de teste existentes quebram com novo CHECK de status | BAIXA | Novo CHECK é superset do anterior — testes existentes passam |
| R10 | `ccm_stock_enabled=true` + backup habilitado → interação complexa CCM/backup | MÉDIA | Testar cenário cruzado; manter flags independentes; documentar precedência |

---

## 16. Plano incremental completo

### Etapa 1: Infraestrutura (migration 0067)
- Altera CHECK de status (+`expirado`, `transferido`, `escalado`)
- Adiciona `transferred_from_request_id`, `role`
- Configs: `ccm_supplier_backup_enabled` (OFF), `supplier_request_ttl_minutes` (45)
- Índice `idx_sr_expires`
- **Zero breaking changes. Flag OFF.**

### Etapa 2: Expiração automática (migration 0068)
- `expire_pending_supplier_requests()` — processa em lote
- Cron job `expire_supplier_requests` (1/min)
- Outbox + events para expiração
- **Guarded:** só processa se `ccm_supplier_backup_enabled = true`
- **Testável isoladamente:** manualmente setar expires_at no passado → cron expira

### Etapa 3: Transferência atômica (migration 0069)
- RPC `transfer_expired_request_to_backup`
- Lógica: expira round N → cria round N+1 para backup_supplier
- Calcula `expires_at` para round 2 (T dinâmico ou T45)
- Idempotente via idempotency_key
- **Pode ser chamada pelo cron ou por endpoint manual**

### Etapa 4: Ajuste do gate (migration 0070)
- `check_order_request_gate` ignora `transferido`/`expirado`
- Conta apenas requests ativas (round corrente)
- **Backward compatible:** sem a flag, não existem requests com esses status

### Etapa 5: Backend — criação com expires_at
- `pedido.mjs`: ao criar requests, calcular e passar `expires_at`
- Usar `supplier-calendar.ts` para T dinâmico
- Passar `role = 'winner'` explicitamente
- Gravar `backup_supplier_id` nos order_items (ou derivar do ranking)

### Etapa 6: Backend — rota de transferência manual
- `POST /api/outbox/transfer-request` — equipe pode forçar transferência
- Rota de escalation manual
- **Permissão:** admin/compras only

### Etapa 7: UX Fornecedor
- Portal mostra countdown até `expires_at`
- Badge de urgência quando < 10 min
- Requests de round 2+ mostram "Transferido de [fornecedor anterior]"

### Etapa 8: UX Equipe / Admin
- Painel de escalations em /compras
- Ação "Atribuir a outro fornecedor" (round 3+ manual)
- Ação "Confirmar como operação"
- Dashboard com métricas de resposta por fornecedor

### Ativação
- Ligar `ccm_supplier_backup_enabled = true` em ccm_configs
- Monitorar por 1 semana com alertas
- Ajustar T45 se necessário

---

## 17. Testes necessários

### Unitários (TypeScript puro)

| # | Teste | Arquivo sugerido |
|---|-------|------------------|
| T1 | T45: request expira após 45 min sem resposta | `supplier-backup.test.ts` |
| T2 | T dinâmico: dispatch_at − now > 45min → usa T dinâmico | `supplier-backup.test.ts` |
| T3 | T dinâmico: dispatch_at − now < 45min → usa T45 (mínimo) | `supplier-backup.test.ts` |
| T4 | T dinâmico com feriado → pula para próximo dia útil | `supplier-backup.test.ts` |
| T5 | T dinâmico com fornecedor fechado (business_hours) → pula | `supplier-backup.test.ts` |

### Integração (SQL / RPC via service_role)

| # | Teste | Descrição |
|---|-------|-----------|
| T6 | Expiração em lote | Cron processa 3 requests expiradas, ignora 2 não-expiradas |
| T7 | Transferência atômica | Request expirada → round 2 criado → original marcada `transferido` |
| T8 | Idempotência da transferência | Chamar transfer 2x → segunda é no-op |
| T9 | Race confirm vs expire | Confirmar request no instante que cron expira → uma vence, outra é rejeitada |
| T10 | Gate com status mistos | 1 `confirmado` + 1 `transferido` + 1 `aguardando` round 2 → gate = não resolvido |
| T11 | Gate com todos resolvidos | round 1 `transferido` + round 2 `confirmado` → gate = resolvido |
| T12 | Escalation | Round 2 expira → status = `escalado`, outbox gerado |
| T13 | Date worsening | Backup tem lead_time 5 vs 3 do vencedor → customer_acceptance_required = true |
| T14 | Date same/better | Backup tem lead_time 2 → avança sem perguntar |
| T15 | CCM + backup | CCM cobre 60%, supplier round 1 expira, round 2 recebe mesma qty reduzida |

### Concorrência

| # | Teste | Descrição |
|---|-------|-----------|
| T16 | 100 requests simultâneas, 50 confirmam + 50 expiram | Verificar: sem requests orphaned, sem duplicatas |
| T17 | 2 pedidos disputam mesmo backup supplier | Ambos criam request round 2 — correto, não conflitam |

### E2E (fluxo completo)

| # | Teste | Descrição |
|---|-------|-----------|
| T18 | Happy path: vencedor confirma em < T | Gate resolve, pagamento liberado |
| T19 | Timeout → backup confirma | Round 1 expira, round 2 criado, backup confirma, gate resolve |
| T20 | Timeout → backup timeout → escalation | Round 1 + round 2 expiram, equipe notificada |
| T21 | Partial confirmation + backup | Vencedor confirma parcial, items restantes transferidos (se spec requer) |
| T22 | Cancelamento durante round 2 | Cliente cancela pedido → round 2 é cancelado, não fica orphan |

### Regressão

| # | Teste | Descrição |
|---|-------|-----------|
| T23 | Flag OFF: fluxo 100% original | Com flag OFF, nenhum expires_at, nenhum cron processa |
| T24 | Confirm com status `expirado` → erro | RPC retorna "ja foi respondida" |
| T25 | Outbox: sem duplicatas | Idempotency keys são únicas por round |
| T26 | Portal fornecedor: round 2 visível | RLS permite SELECT de request round 2 |
| T27 | POs oficiais: apenas de requests não-transferidas | `create_official_pos_from_requests` ignora `transferido` |

---

## Resumo de decisões abertas (para discussão)

| # | Questão | Recomendação |
|---|---------|--------------|
| D1 | Calcular T dinâmico em SQL ou Node? | **Node** — reutiliza supplier-calendar.ts |
| D2 | Gravar backup_supplier_id onde? | **order_items** ou **snapshot na supplier_request** |
| D3 | Partial confirmation → transfere itens individuais ou request inteira? | **Request inteira** (simplifica; parcial é divergência, não timeout) |
| D4 | Escalation automática ou só notificação? | **Notificação** (equipe decide ação) |
| D5 | Round 3+ (equipe reatribui)? | **Sim**, mas manual via admin. Mesmo mecanismo, role='manual'. |
| D6 | Expirar requests existentes (sem flag) no deploy? | **Não** — cron ignora requests sem expires_at |
