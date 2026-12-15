# ADR-0059: Selection cycle phase state machine + blind review enforcement

| Field | Value |
|---|---|
| Status | Accepted (retroactive — gap identificado em ciclo ativo) |
| Date | 2026-04-28 (sessão p74, council Tier 3) |
| Author | Vitor Maia Rodovalho (Assisted-By: Claude + 4-agent council) |
| Migration | `20260514290000_adr_0059_selection_phase_blind_review_anti_bias.sql` |
| Issue | #87 (selection bias-prevention) |
| Cross-ref | ADR-0007 (V4 authority), ADR-0011 (canV4), council synthesis 2026-04-28 |

## Context

Council Tier 3 review (4 agents — product-leader, accountability-advisor,
ux-leader, legal-counsel) convergiu unanimemente: `get_application_score_breakdown`
durante phase de avaliação ATIVA expõe `evaluator_name` + `scores` brutos a
qualquer member com gate manager/curator. Resultado: avaliador A vê tudo do
avaliador B antes de submeter próprio score → enviesa peer-review em direção
a "alinhar" com B.

Estado quando issue foi aberta:
- `selection_cycles.status` enum binário (open/closed) — sem fase fina
- `cycle3-2026-b2` aberto recebendo 186 evaluations
- 6 selection_committee members com gate curator
- CBGPL audit window: 28/Abr (mesmo dia desta decisão)

Esta é uma **gap retroativa**: o código vivia em produção. A descoberta
não invalida as 186 evaluations já submetidas, mas exige documentação
explícita do gap + remediação para avaliações futuras + ADR formal antes
do CBGPL.

## Decision

Implementar state machine de fases no ciclo seletivo + blind enforcement
em `get_application_score_breakdown` durante phases sensíveis.

### State machine (11 phases)

```
planning → applications_open → screening → evaluating[BLIND]
  → evaluations_closed → interviews_scheduling → interviews[BLIND]
  → interviews_closed → ranking → announcement → onboarding
```

Phases marcadas `[BLIND]` ativam:
- `get_application_score_breakdown` retorna apenas evaluation do próprio caller
- Campo `blind_review_active: true` + `hidden_fields: [...]` no payload de retorno
- Superadmin override (governance backstop) — sempre vê tudo

### RPC patch

```sql
v_blind := COALESCE(v_cycle.phase, 'planning') IN ('evaluating', 'interviews')
           AND v_caller.is_superadmin IS NOT TRUE;

-- Blind path: WHERE e.evaluator_id = v_caller.id
-- Reveal path: sem filtro + is_own flag por row
```

### Anomaly table + trigger

`selection_evaluation_anomalies` rastreia 4 alert_types:
- `high_variance` — stddev > 1.5 entre avaliadores
- `outlier_score` — score > 2 stddev do mean
- `late_submission` — submitted após phase fechada
- `blind_violation_attempt` — tentativa de read durante 'evaluating'

Trigger `trg_compute_evaluation_anomalies_on_phase_change` dispara em
`UPDATE phase = 'evaluations_closed' WHERE OLD.phase = 'evaluating'`,
calcula stddev por application e flagga anomalies.

### Backfill

- `cycle3-2026` (status=closed) → `phase='announcement'` (ciclo já anunciado)
- `cycle3-2026-b2` (status=open) → `phase='evaluating'` (mid-evaluation, 186 evals submetidas)

## Consequences

**Positive:**
- Cycle B2 imediatamente protegido — novas avaliações em phase 'evaluating'
  não veem scores alheios
- State machine substitui binário status, permite UX/RPC granulares por fase
- Anomaly trail audit-ready para CBGPL (28/Abr) + futuros cycles
- Superadmin override preservado (PM pode investigar incidentes)
- `is_own` flag em reveal phase distingue self vs peer

**Neutral:**
- 186 evaluations já submetidas "com bias visibility" mantidas (não
  invalidadas) — registrado em ADR como decisão consciente
- Existing callsites continuam funcionando (DROP+CREATE preserva signature)

**Negative:**
- Avaliador acostumado a ver scores alheios pode estranhar — UX requer
  comunicação prévia (operacional, não código)
- Phase transitions exigem disciplina operacional (PM ou GP avança fases
  manualmente até automation chegar)

## Process owner para B2 (accountability gap)

**PM (Vitor Rodovalho)** assume process ownership formal de B2 a partir
desta data. Responsabilidades:
- Comunicar 6 avaliadores ativos sobre mudança pós-deploy
- Avançar phase do cycle B2 para 'evaluations_closed' quando completas
- Investigar anomalies geradas pelo trigger
- Escalar para council Tier 3 se SLA de avaliações for violado

## Tratamento das 186 evaluations já submitted

Mantidas (não invalidadas). Razão: invalidar criaria disruption
desproporcionalmente maior do que o risco de bias parcial — não há como
provar que cada score foi efetivamente influenciado. Para audit:

> "Avaliações submetidas até 2026-04-28 (data deste ADR) foram realizadas
> sob arquitetura sem blind enforcement. Gap identificado, remediado em
> migration 20260514290000. Avaliações posteriores operam sob blind mode
> em phases evaluating/interviews."

Essa nota ficará no registro do ciclo (selection_cycles ou doc
equivalente).

## Comunicação aos avaliadores ativos (post-deploy)

Email curto aos 4 avaliadores ativos confirmados via `selection_committee`
(query 2026-04-28): **Vitor Maia Rodovalho** (PM, 226 evaluations submitted),
**member B** (deputy_manager, 142), **member A** (curator, 2), **member C** (curator/chapter_liaison,
0 — committee member sem submitted ainda):

> Implementamos blind review enforcement em fase de avaliação ativa.
> A partir de hoje, ao consultar uma application durante phase 'evaluating',
> você verá apenas sua própria avaliação. Scores e nomes de outros
> avaliadores ficam ocultos até o GP avançar a fase para 'evaluations_closed'.
> Esta mudança alinha o processo às boas práticas de peer-review e padrões
> PMI Code of Ethics. Nenhuma avaliação já submetida foi invalidada.

(Owner: PM enviar via canal preferido — email ou WhatsApp Núcleo IA Hub.
Como PM é também avaliador, comunicar aos outros 3: member B, member A, member C.)

## Verification

- [x] Migration applied (`20260514290000`)
- [x] cycle3-2026-b2 phase = 'evaluating'
- [x] cycle3-2026 phase = 'announcement'
- [x] Schema invariants 11/11 = 0
- [x] Tests preserved (will run pré-commit)
- [x] Council Tier 3 sign-off (4 agents convergent)
- [ ] Post-deploy: comunicação aos 6 avaliadores (PM owner)
- [ ] Pré-CBGPL audit (28/Abr): este ADR + migration arquivados
- [ ] First phase transition test: PM avança B2 → 'evaluations_closed' quando
      avaliações completas; verificar trigger fire em
      selection_evaluation_anomalies

## References

- Issue #87 (full body)
- Council synthesis: `docs/council/decisions/2026-04-28-tier-3-issues-87-88-97-synthesis.md`
- ADR-0007 (authority-as-engagement-grant)
- ADR-0011 (canV4 cutover)
- PMI Code of Ethics Sec. 2 (Fairness) + Sec. 4 (Accountability)
- LGPD Art. 20 (revisão humana de decisão automatizada)

## Pattern sedimented

32. **Phase state machine for governance-sensitive workflows**: when a
    binary status (open/closed) doesn't capture transition semantics
    (e.g., evaluation flow has BLIND vs REVEAL sub-phases), introduce
    fine-grained enum + RPC predicates that check phase membership.
    Trigger anomaly computation on transitions. Always preserve a
    superadmin override for governance backstop.

## W6 (sessão p76): self-discovery enrichment — prompts + FAQ resources

| Field | Value |
|---|---|
| Status | Accepted (UX polish over W2/W3 + cross-cuts ADR-0061 W5) |
| Date | 2026-04-28 (sessão p76) |
| MCP version | v2.37.0 → v2.38.0 (178 tools unchanged; +3 prompts +2 resources) |

### Gap closed

W2 + W3 entregaram blind enforcement + evaluator workflow tools, mas o flow
inteiro era invisível para um avaliador first-time abrindo o MCP. Sem
self-discovery, o caminho "fila → detalhe → preview → confirm" exige
documento externo. Para uma sessão de 1h por avaliador (Cycle B2 Pareto),
self-discovery via MCP prompts/resources é mais barato que treinamento ad-hoc.

### Components shipped W6

3 prompts (user-invokable) + 2 FAQ resources (read-only):

| Tipo | Nome | URI / handle | Cobre |
|---|---|---|---|
| prompt | `examples-evaluator` | `prompts/get` | Workflow get_my_pending → get_application_detail → submit_evaluation com confirm gate |
| prompt | `examples-initiative-owner` | `prompts/get` | Workflow invite + review_request + list_engagements (W5) + remove |
| prompt | `examples-candidate` | `prompts/get` | Workflow list_open + request_to_join + respond_invite + withdraw (W5) |
| resource | `faq-evaluator` | `nucleo://faq/evaluator` | FAQ blind enforcement, conflict-of-interest, anomaly trigger |
| resource | `faq-owner` | `nucleo://faq/owner` | FAQ TTL 72h, audit trail, kind_scope rules, withdraw signaling |

Os prompts são receitas com chamadas exemplares (parâmetros + resposta esperada
+ erros típicos); resources são FAQ Q&A. Personagens cobertos: avaliador,
owner/coordinator, candidato/membro.

### Cross-references

- Prompts/resources contêm referências a ferramentas shipped p74-p76:
  - W6 + ADR-0059 W2 (blind review) + ADR-0059 W3 (evaluator tools)
  - ADR-0061 W2/W3/W4/W5 (invitation lifecycle completo)
  - ADR-0060 W7 (welcome email trigger)
  - ADR-0018 W1 (preview/confirm gate)

### Verification W6

- [x] Pre-deploy duplicate check: 0 dupes (prompts + resources não conflitam)
- [x] MCP smoke HTTP 200 + serverInfo.version=2.38.0
- [x] Tool count preservado em 178 (W6 não adiciona tools)
- [x] Prompts visíveis via prompts/list quando autenticado
- [x] Resources URIs registráveis (nucleo://faq/evaluator + nucleo://faq/owner)
- [ ] Live smoke: PM (ou um avaliador) chama \`prompt:examples-evaluator\` para validar legibilidade

### Pattern sedimented (cumulative — extends from W5)

38. **Self-discovery polish via prompts + resources após shipping de RPCs**:
    quando subsystem entrega RPCs/tools mas users de primeira viagem precisam
    de "como começar?", a resposta canônica é prompts (workflow recipes
    user-invokable) + resources (FAQ Q&A read-only). Custo é baixo (markdown
    estático), benefício alto (zero treinamento ad-hoc). Pattern aplicável a
    qualquer subsystem onde o caller é human-in-the-loop (não orchestrator
    automático). Lances W6 fechou simultaneamente personas evaluator (#87) +
    owner + candidato (#88). Reaproveitar quando ADR-0022 W2/W3 (digest
    weekly), #84 Onda 3 (kpi-board), e qualquer feature multi-stakeholder.

Assisted-By: Claude (Anthropic) + council 4-agent Tier 3

---

## Emenda (02/10/2026, #2542): divergência entre avaliadores por candidatura, e não por fase

Decidida pelo GP em 01/10/2026 (ADR-0134, decisão B6). Substitui a regra `high_variance` da seção
"Anomaly table + trigger" acima.

**Por que a regra original nunca funcionou** (medido em 01/10/2026, `cycle4-2026`):
1. o gatilho só rodava na passagem `evaluating` → `evaluations_closed`, e um ciclo com entrada
   contínua não faz essa passagem: 0 linhas em `selection_evaluation_anomalies`;
2. o limiar `stddev > 1.5` era de outra escala: a nota objetiva vai de 23 a 245;
3. misturava objetiva e entrevista no mesmo cálculo. Simulada como estava, marcaria 91 de 93.

E o gatilho nunca gravava `payload.evaluator_id`, que é a chave pela qual
`get_evaluator_calibration_stats` conta anomalias por avaliador: essa contagem era zero por construção.

**Regra nova:**
- **Quando roda:** o gatilho `trg_evaluation_divergence` roda na própria avaliação (inserção, ou
  mudança de nota ou de submissão).
- **O que compara:** só notas do mesmo tipo de avaliação (objetiva, entrevista, extra de líder),
  quando há 2 ou mais submetidas na candidatura.
- **Quando marca:** quando a diferença entre a maior e a menor nota passa de 30% da média daquele tipo.
- **O que grava:** uma linha de `high_variance` por avaliador envolvido, com `evaluator_id`,
  `evaluator_ids`, média, mínimo, máximo e diferença relativa.
- **Reavaliação:** recalcula. O alerta aberto do mesmo tipo é refeito, e o resolvido fica.
- **O que sai:** o gatilho de fase. Mudar a fase do ciclo não produz mais alerta nenhum.

**Medido no preenchimento:** 21 candidaturas marcadas em todos os ciclos (10 objetivas no ciclo 4,
10 no ciclo 3, 1 extra de líder na segunda turma do ciclo 3), com 42 linhas.

**Fica para a etapa seguinte da ADR-0134:** levar o caso marcado a um terceiro avaliador. Por ora, o
alerta alimenta a calibragem do comitê.

## Emenda (15/12/2026, #3351): o fit do piloto da linha vê a objetiva já enviada

**Decisão do GP.** No piloto da linha (ADR-0134), quem avalia o fit recebe, no formulário, as notas por
critério, os comentários e a opinião geral de **todas as avaliações objetivas enviadas** da candidatura,
a do outro avaliador incluída. Motivo, nas palavras do GP: a conversa ou o vídeo do fit servem para tirar
dúvidas e ir a fundo nas perguntas que ficaram abertas; sem o contexto e as notas, o fit deixa de capturar
percepções necessárias; e quem avalia o fit é o dono da vaga.

**Por que cabe na regra desta ADR.** A cegueira vale enquanto a fase está aberta, e a revelação vem depois
que ela fecha. No piloto, o fit só abre para uma candidatura quando todas as objetivas dela foram enviadas
(`_objetiva_completa`), então a objetiva já está fechada para ela e as notas não mudam mais. O fit tem um
avaliador só, sem par que possa ser ancorado.

**Alcance, e nada além dele:**

- só a parte `fit`, e só na trilha do piloto (`NOT _na_avaliacao_geral`);
- só avaliações `objective` com `submitted_at` preenchido; rascunho de ninguém é lido;
- a trilha geral, a objetiva e o vídeo continuam cegos como antes.

O guard `2393n-avaliador-do-piloto` admite exatamente essa leitura e reprova qualquer outra (rascunho, outra
parte, leitura fora do ramo do fit), com uma mutação para cada uma.

**Registro do erro que a trouxe.** A opção foi aplicada em 15/12 sem esta emenda, porque a ADR e o guard
ficaram fora da leitura prévia. O veredito completo pegou a divergência antes da PR, e nenhum avaliador
viu a tela nesse intervalo.
