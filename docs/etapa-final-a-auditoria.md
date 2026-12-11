# ETAPA FINAL A — Auditoria Completa do CCM

**Data:** 2026-11-18  
**Commit base:** `733a3f4` (main)  
**Migrations aplicadas:** 0001–0038 (38 migrations)  
**Testes:** 204 unit tests, 11 suites, todos passando  
**Build:** typecheck + build verdes

---

## 1. Matriz de Auditoria (22 Áreas)

| # | Área | Estado | Pronto? | Gap | Bloqueia piloto? |
|---|------|--------|---------|-----|-----------------|
| 1 | **Cliente (cadastro/login)** | Supabase Auth + profiles + handle_new_user trigger | SIM | — | NÃO |
| 2 | **Checkout (carrinho → pedido)** | Completo: validação server-side, CPF/CNPJ, rate limit, idempotência (creation_key), stock decrement atômico (create_order_atomic RPC) | SIM | — | NÃO |
| 3 | **Pagamento Pix** | Completo: Cielo real + mock (PAGAMENTO_MOCK), lock idempotente, webhook reconferido, polling, reuso de QR, reconciliação, pricing version check | SIM | — | NÃO |
| 4 | **Pagamento Cartão** | Completo: SOP (tokenização client-side), 3DS para débito, crédito à vista, captura automática. CAMPOS_CARTAO_PROIBIDOS bloqueia PAN/CVV no servidor | SIM | — | NÃO |
| 5 | **Estorno** | Completo: admin-only, claim transacional, reconsulta em caso de erro, estados (processando/estornado/falhou/incerto) | SIM | Só cartão Cielo; Pix sem estorno automático | NÃO (manual resolve) |
| 6 | **Pedidos (gestão)** | Completo: CRUD, status lifecycle (aguardando-pagamento → em-separacao → enviado → entregue → cancelado), consulta por CPF+código sem login | SIM | — | NÃO |
| 7 | **Sourcing (seleção de fornecedor)** | Completo: sourcing_selections + auto-sourcing engine + flags | SIM | — | NÃO |
| 8 | **Compras (ciclo de compra)** | Completo: purchase_requirements, supplier_purchase_orders, purchase_order_items, generate_purchase_order RPC, consolidate_cycle, minimum-order 4 opções | SIM | Timeout scheduler (Fase 8) não implementado | SIM (parcial) |
| 9 | **Recebimento** | Completo: receiving_sessions + receiving_items + confirm_allocation_atomic RPC + performance events | SIM | — | NÃO |
| 10 | **Estoque (inventário CCM)** | Completo: ccm_inventory + inventory_movements + record_inventory_movement RPC + leftover management | SIM | Backfill semântica duvidosa (ver memory: backfill-audit-pendente) | NÃO (cuidado no backfill) |
| 11 | **Shipments (multi-entrega)** | Completo: order_shipments + delivery-promise + state machine (separacao→enviado→entregue) + occurrências + transition RPC | SIM | Backfill 0032 pode não refletir estado real (separados→enviado) | NÃO (cuidado no backfill) |
| 12 | **Tracking (cliente)** | Completo: tracking_code + carrier + status_url em order_shipments, visível na conta do cliente e consulta por código | SIM | — | NÃO |
| 13 | **Fornecedor (cadastro)** | Completo: suppliers + supplier_access_requests + invites + registration flow + operational guards | SIM | — | NÃO |
| 14 | **Performance (fornecedor)** | Completo: 11 event types, idempotente, RLS admin-only, aggregação pura | SIM | Sem dashboard visual de KPIs (Fase 7) | NÃO |
| 15 | **Pedido mínimo** | Completo: 4 opções (wait/move/pay_fee/complete_extra), cálculo puro, UI com cards | SIM | move_supplier e pay_fee são advisory (sem automação real) | NÃO |
| 16 | **FISCAL** | **NÃO EXISTE** | **NÃO** | Zero código fiscal. Sem DAV, sem NF-e, sem integração Uniplus. | **SIM — BLOQUEIO EXTERNO** |
| 17 | **Segurança (autenticação)** | Robusto: RLS em TODAS as tabelas (44+ policies), is_admin() SECURITY DEFINER, exigirAdmin middleware, REVOKE/GRANT granular, helmet, CORS por origin, rate limiting em todas as rotas de pagamento | SIM | section_config_history sem RLS (baixo impacto: audit log interno) | NÃO |
| 18 | **Segurança (pagamento)** | Robusto: PAN/CVV nunca no servidor (SOP tokeniza no browser), lock idempotente com CAS, pricing version check contra race, webhook sempre reconferido | SIM | — | NÃO |
| 19 | **LGPD / Privacidade** | Implementado: anonymize_my_account() (SECURITY DEFINER), exportMyData (JSON download), DeleteAccountForm com double-confirm, política de privacidade, política de cookies, termos de uso | SIM | Newsletter form NÃO grava no Supabase (TODO em newsletter.tsx:22) — lead perdido mas sem risco LGPD | NÃO |
| 20 | **Admin (dashboard)** | Implementado: Visão geral com KPIs (vendido hoje, recebido, faturamento mês), "Atenção hoje" (separação + pendências + exceções), últimos pedidos, pedidos por status | PARCIAL | "Atenção hoje" não inclui: POs sem confirmação, shipments atrasados, needs_payment_review | SIM (Fase 7) |
| 21 | **Observabilidade** | Básica: console.log/warn/error estruturado, order_events como audit trail, registrarEvento para cada ação, /api/status healthcheck | PARCIAL | Sem APM, sem alertas, sem métricas estruturadas, sem log aggregation | SIM (Fase 6) |
| 22 | **Deploy** | Backend Express pronto para VPS (Hostinger). Frontend Next.js pronto para Hostinger/Vercel. | PARCIAL | Sem CI/CD pipeline, sem script de deploy, sem env validation em startup, Hostinger constraints desconhecidos | SIM (Fase 12) |
| 23 | **Backup / Recuperação** | Supabase managed backups (plano Pro: daily + PITR). | PARCIAL | Sem backup explícito de config/secrets, sem runbook de DR, sem teste de restore | SIM (Fase 9) |
| 24 | **Mock → Real** | Gateway mock funciona (PAGAMENTO_MOCK=true). Site roda sem Supabase (mock.ts). | SIM | Sem checklist de "desligar mock" para prod. PAGAMENTO_MOCK em .env pode ficar ligado acidentalmente. | NÃO (checklist resolve) |

---

## 2. Inventário de Tabelas e RLS

### Tabelas com RLS ativo + policies (44 tabelas):
- **0001:** profiles, suppliers, categories, subcategories, brands, products, banners, campaigns, site_settings, addresses, orders, order_items, order_events, leads
- **0008:** sourcing_selections
- **0009:** publication_log
- **0011:** procurement_exceptions, procurement_audit_log, orchestrator_lease
- **0013:** supplier_catalog_items, supplier_offers, master_products, margin_rules, supplier_catalogs (+ products re-enabled)
- **0015:** supplier_access_requests
- **0016:** supplier_commercial_terms, section_configs, product_config_overrides, config_audit_log, ccm_configs, ccm_config_history
- **0017:** ccm_inventory, inventory_movements
- **0018:** purchase_requirements, supplier_purchase_orders, purchase_order_items
- **0019:** price_change_log, supplier_replacement_log
- **0024:** supplier_invites, supplier_registration_requests
- **0031:** matching_bindings
- **0032:** order_shipments
- **0033:** holiday_calendars
- **0034:** receiving_sessions, receiving_items, operational_exceptions, exception_links
- **0035:** shipment_occurrences
- **0037:** supplier_performance_events

### Tabela SEM RLS:
- **section_config_history** (0027) — audit log de mudanças em section_configs. Risco baixo (só admin escreve via RPC), mas deveria ter RLS admin-only.

---

## 3. Endpoints do Backend e Proteção

| Endpoint | Auth | Rate Limit | Finalidade |
|----------|------|-----------|-----------|
| GET /api/status | Nenhuma | Nenhum | Healthcheck (sem dados sensíveis) |
| POST /api/pagamentos/criar-pedido | Opcional (Bearer) | limitPagamento (10/min) + rate por documento | Criar pedido |
| POST /api/pagamentos/consultar-pedido | Nenhuma | limitConsulta (10/min) | Consulta por CPF+código |
| POST /api/pagamentos/calcular-frete | Nenhuma | limitFrete (30/min) | Preview de frete |
| POST /api/pagamentos/pix | Nenhuma | limitPagamento (10/min) | Gerar Pix |
| GET /api/pagamentos/pix/:id/status | Nenhuma | limitPolling (60/min) | Polling status Pix |
| POST /api/pagamentos/webhook | Nenhuma | Nenhum | Webhook Cielo (sempre 200) |
| POST /api/pagamentos/cartao | Nenhuma | limitPagamento (10/min) | Cobrar cartão |
| GET /api/pagamentos/cartao/sop-token | Nenhuma | limitToken (20/min) | Token SOP (sessão) |
| GET /api/pagamentos/cartao/3ds-token | Nenhuma | limitToken (20/min) | Token 3DS |
| POST /api/pagamentos/estornar-pagamento | **exigirAdmin** | limitPagamento (10/min) | Estorno (admin) |
| /api/imagens/* | Variável | limitProxy (30/min) | Proxy de imagens |
| /api/recebimento/* | **exigirAdmin** | — | Recebimento |
| /api/shipments/* | **exigirAdmin** | — | Ações de shipment |

**Nota:** Rotas de pagamento (pix, cartão, criar-pedido) não exigem login — by design, pois o cliente pode comprar como visitante. A proteção é por rate limit + orderId válido + pricing version.

---

## 4. Segurança — Resumo

**Pontos fortes:**
- RLS em todas as tabelas operacionais
- is_admin() como SECURITY DEFINER (não recursiva)
- PAN/CVV bloqueado no servidor (CAMPOS_CARTAO_PROIBIDOS)
- Payment lock CAS (compare-and-set) no payment_lock JSON
- Webhook NUNCA confia no corpo (reconferido via consulta)
- Helmet + CORS restrito + Permissions-Policy
- Rate limiting em todas as rotas públicas
- HMAC para customer hash (rate limit por documento, não IP)
- Idempotência em criação de pedido e performance events
- SECURITY DEFINER RPCs para operações cross-table

**Gaps a endereçar (Fase 4):**
1. section_config_history sem RLS
2. /api/status expõe flags (pagamentoMock, cieloConfigurado) — information leakage leve
3. Sem CSRF protection explícito (Express + JSON mitiga mas não elimina)
4. Sem Content-Security-Policy no backend (helmet CSP desabilitado)
5. Sem audit trail de logins/tentativas de auth
6. Webhook Cielo sem validação de IP de origem (a Cielo não assina os webhooks)

---

## 5. LGPD — Resumo

**Implementado:**
- anonymize_my_account() — anonimiza pedidos, deleta addresses, leads, desvinca FKs, deleta auth.users (cascade deleta profile)
- Exportar dados (JSON: perfil + endereços + pedidos)
- Página /conta/privacidade com double-confirm para exclusão
- Política de privacidade (/politica-privacidade)
- Política de cookies (/politica-cookies)
- Termos de uso (/termos-de-uso)
- Pedidos anonimizados preservam histórico operacional (obrigação legal)

**Gaps:**
1. Newsletter form não grava no Supabase (leads perdidos, mas sem risco LGPD por não haver dado a apagar)
2. Sem cookie consent banner interativo (só página estática)
3. Sem DPO designado/contato
4. anonymize_my_account() não limpa dados em supplier_registration_requests se o mesmo email pediu acesso como fornecedor
5. Sem log de consentimento explícito (data + hora + versão dos termos aceitos)

---

## 6. Fiscal — BLOQUEIO EXTERNO

**Estado:** ZERO código fiscal implementado.

**Necessário para piloto:**
- Integração com Uniplus (DAV → NF-e)
- Schema de DAV (referência externa ao ERP)
- Fluxo: pedido pago → gerar DAV no Uniplus → emissão NF-e → vincular ao pedido
- Regras de tributação: competência do contador / Uniplus
- API Uniplus: especificação depende do fornecedor (BLOQUEIO EXTERNO)

---

## 7. Observabilidade — Gaps

**Existe:**
- console.log/warn/error em todos os módulos
- order_events como audit trail (pedido-criado, pagamento-confirmado, cartao-negado, estorno-*, etc.)
- /api/status healthcheck
- registrarEvento() nunca lança (resilient)

**Não existe:**
- APM (Application Performance Monitoring)
- Log aggregation (Loki, Datadog, etc.)
- Alertas (Pix em verificação, estorno incerto, erro de gateway)
- Métricas de negócio (tempo médio de pagamento, taxa de conversão)
- Error tracking (Sentry ou similar)
- Uptime monitoring

---

## 8. Deploy — Status

**Backend (VPS Hostinger):**
- Express standalone (servidor.mjs), pronto para pm2/systemd
- Precisa: .env preenchido, Node.js, pm2, proxy reverso (nginx)
- Sem script de deploy automatizado
- Sem CI/CD

**Frontend (Hostinger ou Vercel):**
- Next.js 16, `npm run build` funciona
- Hostinger: precisa de Node.js hosting ou static export (output: 'export')
- Vercel: deploy direto via git (mais simples)
- Sem CI/CD

**Supabase:**
- 38 migrations aplicadas no dev
- Prod precisa: projeto separado, migrations re-aplicadas, secrets, buckets
- Backup: managed pelo Supabase (plano Pro)

---

## 9. TODOs no Código

| Arquivo | Linha | TODO |
|---------|-------|------|
| src/components/home/newsletter.tsx | 22 | Gravar em `leads` no Supabase quando o banco estiver ligado |

(Único TODO encontrado no src/)

---

## 10. Features que Parecem Prontas mas Têm Gaps

1. **Newsletter:** Form funciona visualmente mas NÃO persiste (simula envio com setTimeout)
2. **ERP Connectors:** `src/lib/integrations/connectors.ts` lista connectors mas TODOS são `coming_soon`
3. **Timeout de PO:** Config existe (po_confirmation_timeout_hours = 48h) mas NÃO há scheduler/cron para verificar
4. **move_supplier / pay_fee:** Decisões disponíveis na UI mas sem automação backend (advisory only)
5. **"Atenção hoje":** Mostra 3 métricas mas faltam: POs sem confirmação, shipments atrasados, pagamentos em revisão

---

## 11. Testes — Cobertura

- **204 testes unitários** em 11 suites (todos passando)
- Cobertura: business rules, delivery groups, supplier calendar, receiving, allocation, shipment lifecycle, isolation/RLS, matching bindings, minimum-order, supplier performance
- **Sem testes E2E automatizados** (foram executados manualmente durante cada bloco)
- **Sem testes de integração** com Cielo real (sandbox)
- **Sem testes de carga/stress**

---

## 12. Bloqueadores para Piloto

### BLOQUEIOS EXTERNOS (dependem de terceiro):
1. **Fiscal / Uniplus** — sem especificação de API, sem contrato, sem integração
2. **Hostinger deploy constraints** — desconhecidos (Node.js version, pm2, SSL, etc.)

### BLOQUEIOS INTERNOS (implementação necessária):
3. **Observabilidade mínima** — ao menos error tracking + healthcheck alerting
4. **Admin "Atenção Hoje" completo** — POs sem confirmação + shipments atrasados + needs_payment_review
5. **PO confirmation timeout** — scheduler ou check periódico
6. **Checklist de "desligar mock"** — env validation que impede PAGAMENTO_MOCK=true em prod
7. **Cookie consent banner** — interativo, não só página estática
8. **Backup runbook** — documentação de como restaurar

### NÃO BLOQUEIA (nice-to-have pré-piloto):
- section_config_history RLS (baixo risco)
- /api/status information leakage (pode remover flags)
- Newsletter persistência (não é core)
- ERP connectors (todos coming_soon, correto)
- move_supplier/pay_fee automação (advisory é suficiente)
- Testes E2E automatizados (manuais OK para piloto)

---

## 13. Resumo Executivo

O CCM está **substancialmente completo** para as funcionalidades core:
- E-commerce funcional (catálogo, carrinho, checkout, pagamento Pix+cartão, estorno)
- Operações internas (sourcing, compras, recebimento, estoque, shipments, performance)
- Segurança robusta (RLS, auth, rate limiting, payment lock, LGPD)
- 204 testes passando, build verde

**O único bloqueador crítico externo é a integração fiscal (Uniplus).** Sem ela, não é possível emitir nota fiscal, o que impede operação legal.

Internamente, os bloqueadores são de **observabilidade e operação** (monitoramento, alertas, timeout, backup), não de funcionalidade. São implementáveis em 2-3 fases de trabalho.

A recomendação é: resolver os bloqueadores internos (Fases 6-9) em paralelo com a negociação do bloqueio externo (Fases 1-2), e só avançar para QA final (Fase 10-11) quando o fiscal estiver ao menos especificado.
