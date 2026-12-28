-- #2725: a gestão é avisada antes de a candidatura vencer no VEP.
--
-- O VEP expira a candidatura que fica 90 dias sem resposta do recrutador. O prazo já é gravado (#902), e só a tela de
-- Seleção o mostrava. Medido em 27/12/2026: 73 candidaturas 'Submitted', as 73 com prazo, a primeira em 27/01/2027.
--
-- _prazos_alertas() (#2265) ganha o ramo candidatura_vence_no_vep, uma linha por vaga, sem nome de candidato. A
-- antecedência mora em sla_policies (14 dias). O alerta fecha quando o VEP deixa de devolver a candidatura como
-- 'Submitted'. Os outros ramos não mudam (corpo = captura 20261223130920).
--
-- Rollback: recriar _prazos_alertas pela captura 20261223130920 e apagar a linha vep_application_expiry_lead.

INSERT INTO public.sla_policies (policy_key, value_interval, category, description, min_interval, max_interval)
VALUES ('vep_application_expiry_lead', interval '14 days', 'sla',
        'Dias antes de a candidatura vencer no VEP em que a gestão é avisada (#2725).', interval '3 days', interval '45 days')
ON CONFLICT (policy_key) DO NOTHING;

CREATE OR REPLACE FUNCTION public._prazos_alertas()
RETURNS TABLE(kind text, key text, severity text, title text, detail jsonb)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $function$
  -- Uma linha por vaga e parte, não por candidatura: a gestão age sobre a vaga.
  SELECT 'avaliacao_vencida'::text, COALESCE(p.vaga, '?') || '|' || p.part, 'warning'::text,
         format('Avaliação vencida: vaga %s, parte %s, %s candidatura(s), prazo mais antigo %s',
                COALESCE(p.vaga, '?'), CASE p.part WHEN 'objective' THEN 'objetiva' ELSE p.part END,
                count(DISTINCT p.application_id), to_char(min(p.due_at) AT TIME ZONE 'America/Sao_Paulo', 'DD/MM')),
         jsonb_build_object('vaga', p.vaga, 'parte', p.part, 'atribuicoes', jsonb_agg(p.assignment_id), 'desde', min(p.due_at))
    FROM public._avaliacoes_pendentes() p
   WHERE p.due_at < now()
   GROUP BY p.vaga, p.part
  UNION ALL
  -- #2199: o VEP mandou o CV e o arquivo não foi salvo. O link do PMI vence; só outra exportação traz um novo.
  SELECT 'cv_nao_salvo'::text, COALESCE(sa.vep_opportunity_id, '?'), 'warning'::text,
         format('Currículo não salvo: vaga %s, %s candidatura(s). Exporte o VEP de novo para recuperar.',
                COALESCE(sa.vep_opportunity_id, '?'), count(*)),
         jsonb_build_object('vaga', sa.vep_opportunity_id, 'candidaturas', jsonb_agg(sa.id))
    FROM public.selection_applications sa
    JOIN public.selection_cycles c ON c.id = sa.cycle_id AND c.status = 'open'
   WHERE sa.resume_url IS NOT NULL AND sa.resume_storage_path IS NULL AND sa.anonymized_at IS NULL
     AND sa.status NOT IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled')
   GROUP BY sa.vep_opportunity_id
  UNION ALL
  -- #2725: o VEP expira a candidatura que fica sem resposta. Uma linha por vaga; respondida no VEP, sai na importação.
  SELECT 'candidatura_vence_no_vep'::text, COALESCE(sa.vep_opportunity_id, '?'), 'warning'::text,
         format('Candidatura vence no VEP: vaga %s, %s sem resposta, a primeira em %s. Sem resposta até lá, ela expira.',
                COALESCE(sa.vep_opportunity_id, '?'), count(*),
                to_char(min(sa.vep_offer_expires_at) AT TIME ZONE 'America/Sao_Paulo', 'DD/MM')),
         jsonb_build_object('vaga', sa.vep_opportunity_id, 'candidaturas', jsonb_agg(sa.id), 'desde', min(sa.vep_offer_expires_at))
    FROM public.selection_applications sa
    JOIN public.selection_cycles c ON c.id = sa.cycle_id AND c.status = 'open'
   WHERE sa.vep_status_raw = 'Submitted' AND sa.anonymized_at IS NULL
     AND sa.vep_offer_expires_at < now() + (SELECT s.value_interval FROM public.sla_policies s WHERE s.policy_key = 'vep_application_expiry_lead')
   GROUP BY sa.vep_opportunity_id
  UNION ALL
  SELECT 'vep_import_parado'::text, 'vep'::text, 'warning'::text,
         format('Importação do VEP parada: última em %s. Candidatura nova não entra até a próxima exportação.',
                COALESCE(to_char(v.ultima AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI'), 'nunca')),
         jsonb_build_object('ultima', v.ultima)
    FROM (SELECT max(sa.vep_last_seen_at) AS ultima FROM public.selection_applications sa) v
   WHERE EXISTS (SELECT 1 FROM public.selection_cycles c WHERE c.status = 'open')
     AND COALESCE(v.ultima, '-infinity'::timestamptz)
         < now() - (SELECT s.value_interval FROM public.sla_policies s WHERE s.policy_key = 'vep_import_stale');
$function$;
