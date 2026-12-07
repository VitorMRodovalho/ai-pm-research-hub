# ADR-0136 - Vínculo "Apoio do Grupo de Estudos": o kind declara o termo, a pessoa o satisfaz, e a governança fica isenta por dado

**Status:** Proposta (06/12/2026). Organiza a decisão do GP de 06/12/2026; nada aqui foi aplicado ao banco nem ao código.
**Relacionadas:** ADR-0006 (pessoa e vínculo), ADR-0007 (`can()`), ADR-0008 (ciclo de vida e base legal por kind), ADR-0009 (tipo novo é configuração, não código), ADR-0012 (uma fonte por conceito), ADR-0060 (boas-vindas por kind), ADR-0121 (concessão interina), ADR-0126 (membro ativo operacional), ADR-0131 (externo é atributo do vínculo).
**Rastreio:** item interno 61.

## Decisões complementares do GP (06/12/2026, depois da proposta)

As quatro pendências listadas em "O que não foi medido nem decidido" foram fechadas pelo GP no mesmo dia:

1. **`study_group_owner` passa a `volunteer_term`.** O instrumento próprio, que só existia como marcador sem corpo, é abandonado; o dono do grupo de estudos assina o termo de voluntário do Núcleo.
2. **Isentos por governança (`exempt_governance`):** `committee_coordinator`, `committee_member` e `external_signer`, além de `chapter_board`, `sponsor` e `institutional_auditor`. **`partner_contact` vai para `not_required`**: é ponto focal de parceira, não governança.
3. **O kind novo entra no ramo `researcher`** da escada de `operational_role`: conta como membro ativo operacional (ADR-0126) e recebe onboarding e boas-vindas de voluntário.
4. **Convivência com o `observer` para quem precisa reassinar: 14 dias.** Passado o prazo, o vínculo `observer` é encerrado e o acesso ao quadro volta quando a pessoa assinar a versão vigente.

---

## Decisão do GP que esta ADR organiza (06/12/2026)

1. Um kind novo de vínculo, "Apoio do Grupo de Estudos" (o time de apoio de um grupo de estudos), **exige o termo de voluntário**.
2. Quem já assinou o termo de voluntário do Núcleo **está em dia automaticamente**, salvo se o termo assinado for de uma **versão antiga (superada)**.
3. Vínculos de **governança** ficam **isentos** dessa regra.
4. Hoje não existe RPC nem tela para criar um kind: é escrita direta em `engagement_kinds` e `engagement_kind_permissions`. A ADR-0009 diz que tipo novo é configuração no admin, não código.
5. Estado provisório: as pessoas aprovadas para o apoio entraram como `observer` com papel `participant`, que concede `write_board` no escopo da iniciativa e não exige termo, para que o líder do grupo de estudos pudesse começar. Elas precisam migrar para o kind novo **sem perder o acesso ao quadro**.

## Contexto, lido no repositório em 06/12/2026

Tudo abaixo vem das migrations e testes do repositório. **Nenhuma contagem viva foi feita** nesta proposta; onde o número importa, a seção "O que não foi medido" diz o que medir.

### Onde o termo é exigido hoje: por KIND, satisfeito por VÍNCULO

- `engagement_kinds.requires_agreement` (boolean, criado em `20260413300000_v4_phase3_engagement_kinds.sql`) é a exigência, por kind.
- `engagements.agreement_certificate_id` é a satisfação, **por vínculo**. A view `auth_engagements` (corpo em `20260805000341_interim_leader_grant_auth_engagements.sql`, `security_invoker` restaurado em `20260805000465`) decide:
  `is_authoritative = ativo e dentro do prazo AND (agreement_certificate_id IS NOT NULL OR NOT requires_agreement OR metadata.interim_grant)`.
- Pela trilha das migrations, só **dois** kinds terminam com `requires_agreement = true`: `volunteer` e `study_group_owner` (este com `agreement_template = 'study_group_owner_agreement_v1'`, um marcador sem corpo, `20260805000021_p235_323_study_group_catalog_config_decision.sql`). `ambassador` (`20260803000001`), `study_group_participant` (`20260805000021`) e `external_reviewer` (`20260805000359`) foram virados para `false`.

### O buraco que o kind novo cairia hoje

1. **A assinatura só liga o certificado ao vínculo `volunteer`.** A captura mais nova de `sign_volunteer_agreement` (`20261008032910_2585_portao_de_filiacao.sql`) faz `UPDATE engagements SET agreement_certificate_id = v_cert_id WHERE ... AND kind = 'volunteer' AND status = 'active' AND agreement_certificate_id IS NULL`. Um vínculo de outro kind que exija termo nunca é ligado.
2. **A criação do vínculo não procura termo.** `manage_initiative_engagement` (captura em `20260802000001_p209_issue_226_phase_b_drift_capture_26_fns.sql`) insere em `engagements` sem `agreement_certificate_id`.
3. **E a pessoa não consegue assinar de novo para destravar:** `sign_volunteer_agreement` devolve `already_signed` quando já existe certificado `volunteer_agreement` `issued` no ciclo do ano corrente.

Resultado: se o kind novo nascesse hoje com `requires_agreement = true`, **quem já assinou o termo ficaria não autoritativo nele**, sem `write_board`, e sem caminho próprio para sair disso. É o oposto da decisão 2.

### Onde mora a versão do termo

- **Versão vigente:** `governance_documents` com `doc_type = 'volunteer_term_template'` e `status = 'active'` (no máximo uma linha, índice único parcial `uq_one_active_volunteer_term`, `20260805000352_1153_volunteer_term_signing_sync.sql`). O corpo vigente é `governance_documents.current_version_id` apontando para `document_versions` (`content_html`, `version_label`, `locked_at`).
- **Quem ativa:** `activate_volunteer_term_version(p_doc_id)`, com `manage_platform`. Ela marca como `superseded` as outras linhas `volunteer_term_template` ativas e carimba `governance_documents.version` com o `version_label` (`20260805000370_1187_...`).
- **Versão assinada:** cada `certificates` de `type = 'volunteer_agreement'` grava `template_id` (o id do `governance_documents`, como texto) e, no `content_snapshot`, `template_version` (rótulo), `body_version_id` (o `document_versions.id` assinado) e `html_body`. O `body_version_id` entrou com a #1153 (`20260805000352`); certificados anteriores não o têm.
- **Termo vigente da pessoa, já existente:** `_member_current_term(p_member_id)` (`20261027020721_pertencimento_consentimento_da_clausula_11.sql`) devolve o `volunteer_agreement` `issued`, sem `revoked_at`, mais recente. É o precedente de leitura por pessoa; ele **não** compara versão.
- Dois sentidos de "superado" coexistem e não podem ser confundidos: **versão superada do modelo** (outra versão foi ativada) e **certificado `superseded`** (o gestor reemitiu via `reissue_agreement`, `20260805000196`, que também desliga o certificado de todo vínculo que o aponta). Esta ADR trata do primeiro.

### Catálogo e auditoria

- Não existe coluna de categoria nem de isenção em `engagement_kinds` (tipo gerado em `src/lib/database.gen.ts`).
- O gatilho `trg_audit_engagement_kinds` é **`BEFORE UPDATE`** apenas (`20260418010000`) e registra só quatro campos (`legal_basis`, `retention_days_after_end`, `anonymization_policy`, `requires_agreement`, `20260419010000`). **Criar um kind não gera linha de auditoria**, e nas migrations não há gatilho de auditoria em `engagement_kind_permissions`.
- A escada de `operational_role` (`_derive_operational_role`, `20260825163644_1925_...`) lista kinds por nome. Kind que ela não conhece cai em `guest`; `observer` cai em `observer`.
- A boas-vindas por kind (ADR-0060) ignora em silêncio kind que não está mapeado.

## Questões e opções

### Q1. A exigência é por KIND ou por PESSOA?

| opção | o que é | problema |
|---|---|---|
| **A. Por vínculo, como hoje** | cada vínculo precisa do próprio `agreement_certificate_id` | é o buraco descrito acima: só `volunteer` é ligado, e a pessoa não consegue reassinar |
| **B. Por pessoa, calculado na view** | `auth_engagements` passa a consultar, a cada linha, se a pessoa tem termo válido na versão vigente | ativar uma versão nova do termo tiraria a autoridade de **todos** os voluntários no mesmo instante; e a view, lida por RLS e por `can()`, ganharia uma subconsulta a `certificates` e `governance_documents` por linha |
| **C. As duas camadas, cada uma no seu lugar (recomendada)** | o **kind declara** se exige o termo; a **pessoa satisfaz** com um termo válido; o **vínculo registra** a satisfação no `agreement_certificate_id` no momento em que ela é verificada | a verificação de versão acontece em dois pontos de escrita, e não em toda leitura |

**Recomendação: C.** Concretamente:

1. Um ajudante novo, `_person_valid_volunteer_term(p_person_id)`, devolve o certificado que satisfaz a regra ou NULL. Ele parte de `_member_current_term` e acrescenta a comparação de versão:
   válido = `type = 'volunteer_agreement'`, `status = 'issued'`, `revoked_at IS NULL`, **e** `content_snapshot->>'body_version_id'` igual ao `current_version_id` da linha `governance_documents` `volunteer_term_template` `active`. Comparar `template_id` não basta: uma versão nova pode ser um `document_versions` novo sob o mesmo documento.
2. **Na criação do vínculo** (`manage_initiative_engagement` e qualquer outro caminho que insira vínculo de kind que exija o termo de voluntário), o `agreement_certificate_id` é preenchido com o resultado do ajudante.
3. **Na assinatura**, `sign_volunteer_agreement` passa a ligar o certificado a **todos** os vínculos ativos da pessoa cujo kind exige o termo de voluntário e ainda não têm certificado, e não só ao `kind = 'volunteer'`.
4. `auth_engagements` **não muda**: continua lendo o vínculo, e por isso a fila de `/admin/filiacao` (#2720), a fila de termos pendentes e `reissue_agreement` continuam corretos sem alteração.

A versão só é comparada quando um vínculo nasce ou quando um termo é assinado. Ativar uma versão nova do termo **não** desautoriza ninguém que já está dentro; ela passa a valer para o próximo vínculo.

### Q2. Termo de versão superada: bloquear o vínculo novo, ou criar e pedir nova assinatura?

| opção | efeito | custo |
|---|---|---|
| **Bloquear** | a criação devolve erro (`agreement_outdated`) e o vínculo não existe | a aprovação não fica registrada; o líder não vê a pessoa no time; alguém precisa lembrar de refazer depois da assinatura |
| **Criar sem certificado e pedir nova assinatura (recomendada)** | o vínculo nasce com `agreement_certificate_id` NULL, logo **não autoritativo**; a pessoa entra na fila de termo pendente e recebe o pedido; ao assinar a versão vigente, o passo 3 da Q1 liga o certificado e a autoridade chega sozinha | exige que a reassinatura seja possível sem `reissue_agreement` |

**Recomendação: criar e pedir nova assinatura.** `manage_initiative_engagement` já devolve `agreement_pending` quando o kind exige termo; a decisão do GP vira estado observável em vez de erro.

A condição para isso funcionar é mudar a guarda `already_signed` de `sign_volunteer_agreement`: hoje ela olha "certificado `issued` neste ano"; passa a olhar "certificado `issued` **na versão vigente**". Sem essa mudança, a única saída seria `reissue_agreement`, que marca o certificado como `superseded` e **desliga também o vínculo `volunteer` da pessoa**, tirando dela a autoridade de voluntário até reassinar (comportamento por desenho, #1191). Com a mudança, a pessoa assina a versão nova, o certificado antigo continua como prova do que foi assinado antes, e `_member_current_term` passa a devolver o mais recente.

### Q3. Isenção de governança como DADO

Isenção escrita em prosa é a que um kind novo esquece. A proposta é uma coluna no catálogo, **obrigatória e sem valor padrão**, para que o `INSERT` de um kind novo falhe se não disser de que lado está:

```sql
ALTER TABLE public.engagement_kinds
  ADD COLUMN agreement_policy text
  CHECK (agreement_policy IN ('volunteer_term', 'own_term', 'exempt_governance', 'not_required'));
-- preencher todas as linhas, depois:
ALTER TABLE public.engagement_kinds ALTER COLUMN agreement_policy SET NOT NULL;  -- sem DEFAULT
ALTER TABLE public.engagement_kinds ADD CONSTRAINT engagement_kinds_agreement_policy_matches
  CHECK ((agreement_policy IN ('volunteer_term', 'own_term')) = requires_agreement);
```

- `volunteer_term`: exige o termo de voluntário do Núcleo, satisfeito por pessoa (Q1).
- `own_term`: exige um instrumento próprio do kind (é onde `study_group_owner` está hoje, com o marcador sem corpo).
- `exempt_governance`: vínculo de governança; a autoridade vem de outro instrumento (mandato de capítulo, acordo de cooperação, patrocínio).
- `not_required`: não exige termo por natureza (candidato, palestrante, convidado).

`requires_agreement` **fica**, porque a view, as filas e vários guards o leem. A restrição `engagement_kinds_agreement_policy_matches` impede que as duas colunas divirjam, então não há segunda fonte (ADR-0012): `requires_agreement` passa a ser consequência de `agreement_policy`. Separar `exempt_governance` de `not_required`, mesmo com o mesmo efeito na view, é o que torna a isenção auditável: "por que esta pessoa não assinou?" passa a ter resposta no catálogo.

**Classificação proposta dos kinds que as migrations criam** (22 slugs; o catálogo vivo precisa ser relido antes da migration, porque pode ter linha criada fora de arquivo):

| classe proposta | kinds | observação |
|---|---|---|
| `volunteer_term` | `volunteer`, kind novo do apoio | `volunteer` hoje exige; o kind novo nasce aqui |
| `own_term` | `study_group_owner` | **decisão do GP pendente**: manter instrumento próprio (marcador sem corpo desde `20260805000021`) ou passar para `volunteer_term` |
| `exempt_governance` | `chapter_board`, `sponsor`, `institutional_auditor` | descrições: diretoria de capítulo, patrocinador, auditoria institucional por acordo de cooperação |
| a confirmar pelo GP | `committee_coordinator`, `committee_member`, `partner_contact`, `external_signer` | a descrição de `committee_coordinator` cita "curador, co-GP, liaison"; `external_signer` assina documentos de governança; `partner_contact` é ponto focal de parceira. Nenhum exige termo hoje |
| `not_required` | `observer`, `alumni`, `ambassador`, `guest`, `candidate`, `speaker`, `study_group_participant`, `workgroup_member`, `workgroup_coordinator`, `external_reviewer`, `vertical_lead`, `vertical_member`, `selection_evaluator` | nenhum exige termo hoje; a classe só torna isso explícito |

**Limite da isenção por kind:** os papéis de gestão (GP, adjunto, co-GP) são `kind = 'volunteer'` com `role` `manager`, `deputy_manager` ou `co_gp` na escada de `_derive_operational_role`. Uma isenção por kind não os alcança, e esta proposta não muda isso: eles continuam sob o termo de voluntário. Se o GP quis dizer também esses papéis, é outra decisão, por papel, e precisa ser dita.

### Q4. Criar kind pelo admin (ADR-0009), mantendo a auditoria

- **RPC `admin_upsert_engagement_kind(p_slug, p_config jsonb, p_permissions jsonb)`**, `SECURITY DEFINER`, com a mesma porta de `activate_volunteer_term_version`: `can_by_member(..., 'manage_platform')`, falha fechada.
- Valida, antes de escrever: `agreement_policy` presente; `legal_basis` no conjunto aceito; e **os dois lados da admissibilidade na mesma transação**, `engagement_kinds.initiative_kinds_allowed` e `initiative_kinds.allowed_engagement_kinds`, porque um par de permissão inalcançável fica verde em todo teste de permissão (lição da #2417, etapa 0 de `.claude/rules/database.md`).
- **Permissões que o admin não concede:** ações destrutivas ou de autoridade sobre membros e plataforma (`manage_member`, `manage_platform` e as que o procedimento de `docs/reference/V4_AUTHORITY_MODEL.md` apontar) são recusadas pela RPC e seguem só por migration revisada. Isso evita que "seed por tela" vire o atalho de escalada que a regra de banco já documenta.
- **Auditoria:** o gatilho do catálogo passa a `BEFORE INSERT OR UPDATE` e inclui `agreement_policy`; `engagement_kind_permissions` ganha gatilho de auditoria próprio para inserção e remoção. A RPC não escreve a auditoria por conta própria: quem audita é o gatilho, para que a escrita direta (que continua possível para quem tem a chave de serviço) também deixe rastro.
- **Tela:** uma página de catálogo em `/admin` lê e chama a RPC. A ADR-0008 já marcava "Admin UI lista todos os kinds" como postergado; esta proposta entrega primeiro a RPC e a auditoria, e a tela depois.
- **O que continua sendo código:** a escada de `operational_role` e o mapa de boas-vindas listam kinds por nome. Um kind criado pela tela cai em `guest` na escada e não recebe boas-vindas. Isto fica registrado como limite, não resolvido aqui.

### Q5. Caminho de migração das pessoas provisórias (`observer` x `participant`)

Ordem pensada para que ninguém fique um instante sem quadro:

1. **Criar o kind novo** (slug proposto `study_group_support`, nome "Apoio do Grupo de Estudos"), `agreement_policy = 'volunteer_term'`, admissível em `study_group` dos dois lados, com o par `(study_group_support, member, write_board, initiative)`, o mesmo escopo do par `observer x participant` (`20260922115541_2400b_...`). Recomendado: pela RPC da Q4, como primeiro uso real dela. O estado provisório já destravou o líder do grupo de estudos, então não há pressa que justifique uma escrita direta a mais.
2. **Decidir a escada antes de mover alguém:** hoje `observer` gera `operational_role = 'observer'`; o kind novo, sem entrada na escada, geraria `guest`, e o onboarding filtra por `operational_role`. O GP decide se o apoio entra no ramo `researcher` (e então conta como membro ativo operacional da ADR-0126) ou ganha valor próprio.
3. **Para cada pessoa, nesta ordem:** medir o termo dela com o ajudante da Q1; criar o vínculo novo; conferir, como a própria pessoa, que `can(write_board)` na iniciativa é verdadeiro pelo vínculo novo; **só então** encerrar o vínculo `observer`.
4. **Quem tiver termo de versão superada** ganha o vínculo novo sem certificado (Q2) e **mantém o `observer`** até reassinar; encerrar antes tiraria o quadro. O GP decide o prazo dessa convivência, porque enquanto ela durar a pessoa escreve no quadro sem termo vigente, que é exatamente a exceção provisória de hoje.
5. **Antes de encerrar o `observer`, medir o que vai junto** (acesso a Drive, notificações, boas-vindas do kind novo) e registrar antes e depois.

## Guards

Cada regra tem um contrato em `tests/contracts/`, registrado nas duas listas do `package.json`, e cada asserção amarra a condição ao resultado dentro do bloco que decide, sobre a captura mais nova da função (`latestFunctionCapture`, comentários mascarados), como manda `.claude/rules/guards.md`. Cada mutação abaixo precisa mudar o arquivo de fato (md5 antes e depois) e reprovar o guard; o controle sem mutação precisa passar.

| regra | o que o guard afirma | mutação que tem de reprovar |
|---|---|---|
| catálogo sem omissão | a coluna `agreement_policy` é `NOT NULL`, **sem** `DEFAULT`, com o `CHECK` das quatro classes, e a restrição liga `agreement_policy` a `requires_agreement` | acrescentar `DEFAULT 'not_required'`; remover o `CHECK` de ligação |
| governança isenta | na migration de classificação, cada slug de governança ratificado aparece ligado a `'exempt_governance'` no mesmo `UPDATE`; com banco, o conjunto vivo de `exempt_governance` é igual à lista ratificada (três estados: igual, diferente, não medido) | trocar `chapter_board` para `'volunteer_term'`; tirar um slug da lista |
| kind isento não pede termo | no ajudante e na criação, o ramo `exempt_governance` não exige certificado e o vínculo nasce autoritativo | fazer o ramo isento exigir certificado |
| termo de versão antiga | no corpo de `_person_valid_volunteer_term`, `content_snapshot->>'body_version_id'` é comparado ao `current_version_id` da linha `volunteer_term_template` **`active`**, na mesma cláusula | remover a comparação de versão; comparar com `template_id`; tirar o filtro `status = 'active'` |
| versão antiga, camada viva | com banco: certificado com `body_version_id` de versão não vigente faz o ajudante devolver NULL, e o de versão vigente devolve o id (controle positivo) | (prova viva, não mutação de arquivo) |
| criação liga o termo | o `INSERT` de `manage_initiative_engagement` preenche `agreement_certificate_id` com o ajudante, condicionado a `agreement_policy = 'volunteer_term'` | inserir sem o certificado; condicionar a `kind = 'volunteer'` |
| assinatura liga todos | o `UPDATE` pós-assinatura em `sign_volunteer_agreement` filtra por `agreement_policy = 'volunteer_term'`, e não por `kind = 'volunteer'` | voltar ao filtro por `kind = 'volunteer'` |
| reassinatura possível | a guarda `already_signed` compara a versão vigente, e não o ano | voltar à comparação por ano |
| auditoria | o gatilho do catálogo é `BEFORE INSERT OR UPDATE` e registra `agreement_policy`; existe gatilho de auditoria em `engagement_kind_permissions` | voltar a `BEFORE UPDATE`; remover o campo |
| RPC de admin | a porta `manage_platform` está ligada ao retorno de erro; a lista de ações recusadas está ligada à rejeição; os dois lados da admissibilidade são escritos na mesma função | remover a porta; tirar `manage_member` da lista recusada; escrever só um lado |
| migração das provisórias | antes de encerrar cada `observer`, `can(write_board)` como a pessoa, pelo vínculo novo, é verdadeiro; depois, nenhum `observer x participant` restante na iniciativa sem vínculo novo autoritativo | (prova viva com controle positivo, registrada no PR) |

## Consequências

- **Positiva:** a decisão 2 passa a ser verdade no sistema: quem já assinou a versão vigente entra no apoio com autoridade, sem assinar de novo.
- **Positiva:** a isenção de governança fica no catálogo, e um kind novo não consegue nascer sem dizer de que lado está.
- **Positiva:** ativar uma versão nova do termo continua sem desautorizar ninguém; a versão só pesa no próximo vínculo.
- **Custo:** `sign_volunteer_agreement` e `manage_initiative_engagement` mudam de corpo, e as duas têm guards e capturas; cada mudança passa pelo ritual de `.claude/rules/database.md`.
- **Custo:** a guarda `already_signed` deixa de ser por ano. Quem lê "assinou neste ano" (por exemplo `get_volunteer_agreement_status`, cuja captura mais nova, `20261018013202_2726_...`, filtra por `EXTRACT(YEAR FROM c.issued_at)`) precisa ser revisto para não contar dois termos no mesmo ano como dois.
- **Limite:** a escada de `operational_role` e o mapa de boas-vindas continuam listando kinds por nome; a ADR-0009 só fica completa para kinds quando isso também virar catálogo.

## O que não foi medido nem decidido

- **Catálogo vivo:** a lista de 22 slugs vem das migrations. Precisa ser relida no banco antes da migration de classificação.
- **Certificados sem `body_version_id`** (anteriores à #1153): quantos ainda são o termo vigente de alguém. A proposta os trata como versão antiga (falha fechada); se forem muitos, o GP pode preferir comparar pelo `template_version`.
- **Quantas pessoas provisórias têm termo na versão vigente** e quantas teriam de reassinar.
- **Se toda ativação de versão conta como "superada"**, ou só algumas. Hoje o banco não distingue ajuste de redação de mudança material; a proposta segue a decisão literal (qualquer versão não vigente é antiga).
- **Se o prazo do termo (`period_end`) também conta** para "em dia". A decisão 2 fala só de versão.
- ~~Decisões do GP pendentes~~: fechadas em 06/12/2026, ver "Decisões complementares do GP" no topo.
