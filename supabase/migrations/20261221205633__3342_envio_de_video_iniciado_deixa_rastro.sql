-- #3342: envio de video iniciado e nao concluido passa a deixar rastro e alerta.
--
-- MEDIDO em 15/12/2026: o envio do portal falhou por duas causas (#3337 CSP, #3339 organization_id) e a
-- plataforma nao viu nada; o defeito so apareceu porque um candidato avisou por fora. A linha em
-- pmi_video_screenings so nasce em register_video_screening, DEPOIS do upload concluido.
--
-- DESENHO:
--   1. selection_video_upload_attempts: uma linha por chamada a pmi-video-init-upload que passou do token
--      (candidatura, pilar, pergunta, tamanho, mime, hora; sem nome de arquivo). init_error guarda o codigo
--      quando a propria abertura da sessao no Drive falha. Sem politica de RLS: so service_role e SECDEF.
--   2. A conclusao e LIDA, nao gravada: a tentativa esta concluida quando existe, para a mesma
--      (candidatura, pilar, pergunta), linha em pmi_video_screenings 'uploaded' ou 'opted_out' tocada em
--      ou depois do inicio da tentativa. Nada muda em register_video_screening.
--   3. _video_envios_abertos(): tentativas abertas ha mais de 2 h, dos ultimos 14 dias, de candidatura
--      fora de rejected/withdrawn. A ultima tentativa por pergunta e a que vale.
--   4. _video_envio_alertas(): um alerta warning por candidatura, como Fonte E de _alert_sweep_cron.
--   5. get_video_envios_health(): o que a tela da gestao le (view_internal_analytics), por vaga.
--   6. _erase_application_pii apaga as tentativas junto com as outras filhas da candidatura.
--
-- ROLLBACK: recriar _alert_sweep_cron e _erase_application_pii a partir das capturas anteriores; DROP das
-- 3 funcoes novas; DROP TABLE selection_video_upload_attempts.

CREATE TABLE public.selection_video_upload_attempts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id  uuid NOT NULL REFERENCES public.selection_applications(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  pillar          text NOT NULL,
  question_index  integer NOT NULL CHECK (question_index BETWEEN 1 AND 10),
  size_bytes      bigint,
  mime_type       text,
  init_error      text,
  started_at      timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.selection_video_upload_attempts IS
  '#3342: cada abertura de envio de video do portal (pmi-video-init-upload). Concluida = existe pmi_video_screenings uploaded/opted_out da mesma pergunta tocada depois do inicio. Sem nome de arquivo.';

CREATE INDEX selection_video_upload_attempts_app_idx
  ON public.selection_video_upload_attempts (application_id, pillar, question_index, started_at DESC);
CREATE INDEX selection_video_upload_attempts_started_idx
  ON public.selection_video_upload_attempts (started_at DESC);

ALTER TABLE public.selection_video_upload_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.selection_video_upload_attempts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.selection_video_upload_attempts TO service_role;

CREATE OR REPLACE FUNCTION public._video_envios_abertos()
 RETURNS TABLE (application_id uuid, vep_opportunity_id text, perguntas integer,
                mais_antiga timestamptz, mais_recente timestamptz, erro_init text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH ultima AS (
    SELECT DISTINCT ON (t.application_id, t.pillar, t.question_index)
           t.application_id, t.pillar, t.question_index, t.started_at, t.init_error
      FROM public.selection_video_upload_attempts t
     WHERE t.started_at >= now() - interval '14 days'
     ORDER BY t.application_id, t.pillar, t.question_index, t.started_at DESC
  ), abertas AS (
    SELECT u.* FROM ultima u
     WHERE u.started_at < now() - interval '2 hours'
       AND NOT EXISTS (
         SELECT 1 FROM public.pmi_video_screenings v
          WHERE v.application_id = u.application_id
            AND v.pillar = u.pillar
            AND v.question_index = u.question_index
            AND v.status IN ('uploaded', 'opted_out')
            AND v.updated_at >= u.started_at)
  )
  SELECT a.application_id, sa.vep_opportunity_id, count(*)::int, min(a.started_at), max(a.started_at),
         max(a.init_error)
    FROM abertas a
    JOIN public.selection_applications sa ON sa.id = a.application_id
   WHERE sa.status NOT IN ('rejected', 'withdrawn')
   GROUP BY a.application_id, sa.vep_opportunity_id;
$function$;

CREATE OR REPLACE FUNCTION public._video_envio_alertas()
 RETURNS TABLE (kind text, key text, severity text, title text, detail jsonb)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT 'video_envio_nao_concluido'::text,
         e.application_id::text,
         'warning'::text,
         format('Envio de vídeo iniciado e não concluído: candidatura %s, vaga %s, %s pergunta(s)',
                left(e.application_id::text, 8), COALESCE(e.vep_opportunity_id, '?'), e.perguntas),
         jsonb_build_object('application_id', e.application_id, 'vaga', e.vep_opportunity_id,
                            'perguntas', e.perguntas, 'iniciado_em', e.mais_antiga,
                            'erro_na_abertura', e.erro_init)
    FROM public._video_envios_abertos() e;
$function$;

CREATE OR REPLACE FUNCTION public.get_video_envios_health()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'view_internal_analytics') THEN
    RETURN jsonb_build_object('error', 'Not authorized: requires view_internal_analytics');
  END IF;

  RETURN jsonb_build_object(
    'tentativas_14d', (SELECT count(*) FROM public.selection_video_upload_attempts t
                        WHERE t.started_at >= now() - interval '14 days'),
    'abertas', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'vaga', x.vep_opportunity_id, 'titulo', x.titulo,
               'candidaturas', x.candidaturas, 'perguntas', x.perguntas, 'mais_antiga', x.mais_antiga)
             ORDER BY x.mais_antiga)
        FROM (SELECT e.vep_opportunity_id, max(o.title) AS titulo, count(*)::int AS candidaturas,
                     sum(e.perguntas)::int AS perguntas, min(e.mais_antiga) AS mais_antiga
                FROM public._video_envios_abertos() e
                LEFT JOIN public.vep_opportunities o ON o.opportunity_id = e.vep_opportunity_id
               GROUP BY e.vep_opportunity_id) x), '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public._video_envios_abertos() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._video_envio_alertas() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_video_envios_health() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._video_envios_abertos() TO service_role;
GRANT EXECUTE ON FUNCTION public._video_envio_alertas() TO service_role;
GRANT EXECUTE ON FUNCTION public.get_video_envios_health() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public._erase_application_pii(p_application_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'storage', 'pg_temp'
AS $function$
DECLARE
  v_resume_path text;
  v_resume_deleted int := 0;  -- #3329: sempre 0 aqui; o arquivo sai pelo worker da fila (resume_objects_queued)
  v_resume_queued int := 0;
  v_video_deleted int := 0;
  v_children_total int := 0;
  v_calib_scrubbed int := 0;
  v_n int;
BEGIN
  -- (a) #3329: o arquivo do CV entra na fila de exclusão. A Supabase barra DELETE direto em storage.objects
  --     (storage.protect_delete), e apagar só a linha deixaria o arquivo órfão no armazenamento. A Edge Function
  --     storage-deletion-drain apaga pela API de Storage e marca deleted_at na fila.
  SELECT sa.resume_storage_path INTO v_resume_path
  FROM public.selection_applications sa WHERE sa.id = p_application_id;
  IF v_resume_path IS NOT NULL THEN
    INSERT INTO public.storage_deletion_queue (bucket_id, object_name, source)
    VALUES ('selection-resumes', v_resume_path, 'erase_application_pii')
    ON CONFLICT (bucket_id, object_name) DO NOTHING;
    GET DIAGNOSTICS v_resume_queued = ROW_COUNT;
  END IF;

  -- (b) DELETE biometric-adjacent video screenings (transcription + Drive/YouTube links).
  --     External binaries (Drive/YouTube) are not reachable from SQL -> follow-up cleanup (#905 R3).
  DELETE FROM public.pmi_video_screenings WHERE application_id = p_application_id;
  GET DIAGNOSTICS v_video_deleted = ROW_COUNT;

  -- (c) DELETE pure candidate-derived child content (no aggregate value once the subject is erased).
  DELETE FROM public.ai_analysis_runs                     WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.ai_processing_log                    WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.ai_score_validations                 WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.selection_evaluation_ai_suggestions  WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.selection_membership_snapshots       WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.selection_application_service_history WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.selection_topic_views                WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.selection_dispatch_url_log           WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.onboarding_progress                  WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  -- #3382: as notas da entrevista do dono da vaga são só texto livre sobre a pessoa, sem número a guardar.
  DELETE FROM public.selection_owner_interview_notes      WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  -- #3342: tentativas de envio de video (hora, pergunta, tamanho), filhas da candidatura.
  DELETE FROM public.selection_video_upload_attempts      WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;

  -- (d) SCRUB free-text but KEEP structured scores (de-identified cohort/fairness analytics)
  UPDATE public.selection_evaluations
     SET notes = NULL, criterion_notes = NULL
   WHERE application_id = p_application_id;
  -- #3351: a nota de fit substituida fica no historico; o texto livre dela sai pelo mesmo caminho, e a nota em numero
  -- fica, como na linha viva.
  UPDATE public.selection_evaluation_supersessions
     SET snapshot = snapshot - 'notes' - 'criterion_notes', supersede_reason = '[removido pela LGPD]'
   WHERE application_id = p_application_id;
  UPDATE public.selection_interviews
     SET notes = NULL, theme_of_interest = NULL, calendar_event_id = NULL
   WHERE application_id = p_application_id;
  UPDATE public.gate_attempts
     SET payload = NULL, gate_failed_reason = NULL
   WHERE application_id = p_application_id;
  -- #3320: selection_evaluation_anomalies fica como está. payload é NOT NULL e só guarda notas, avaliadores e a
  -- regra do alerta, nenhum dado do candidato; o SET payload = NULL derrubava a anonimização inteira da pessoa.

  -- (e) SCRUB the mother row: direct identifiers + free-text + AI (incl. triage + scraped LinkedIn)
  --     + external VEP ids + voice evidence. Mirrors the consent-revocation purge. KEEP: human
  --     scores/ranks/pert/cohort_n, gender/age_band/industry/sector/seniority, coarse geo, cycle_id,
  --     status, tags (categorical), referral_source/referrer_member_id, consent_* ledger fields.
  --     anonymized_at is SET so the pre-member cron never re-touches an already-erased ex-member
  --     application (whose email no longer matches the now-scrubbed member email).
  UPDATE public.selection_applications SET
    applicant_name = 'Candidato Anonimizado',
    first_name = NULL, last_name = NULL,
    email = 'anon_' || substr(id::text, 1, 8) || '@removed.local',
    phone = NULL, pmi_id = NULL,
    linkedin_url = NULL, profile_linkedin_url = NULL, credly_url = NULL,
    resume_url = NULL, resume_storage_path = NULL, resume_synced_at = NULL,
    cv_extracted_text = NULL,
    motivation_letter = NULL, non_pmi_experience = NULL, reason_for_applying = NULL,
    proposed_theme = NULL, leadership_experience = NULL, academic_background = NULL,
    areas_of_interest = NULL, availability_declared = NULL, feedback = NULL,
    conversion_reason = NULL, interview_reschedule_reason = NULL,
    chapter_affiliation = NULL,
    profile_about_me = NULL, profile_specialties = NULL, profile_designation = NULL,
    profile_company = NULL, profile_volunteer_interest = NULL,
    profile_location = NULL, profile_city = NULL, applicant_city = NULL,
    profile_certifications = NULL, certifications = NULL, service_history_chapters = NULL,
    ai_analysis = NULL, ai_triage_reasoning = NULL, last_briefing_jsonb = NULL,
    ai_triage_score = NULL, ai_triage_confidence = NULL, ai_triage_at = NULL, ai_triage_model = NULL,
    linkedin_relevant_posts = NULL, ai_pm_focus_tags = NULL,
    vep_application_id = NULL, vep_opportunity_id = NULL,
    consent_voice_biometric_evidence = NULL, vep_reconciled_note = NULL,
    pmi_memberships = NULL, utm_data = NULL,
    anonymized_at = now(),
    updated_at = now()
  WHERE id = p_application_id;

  -- (f) SCRUB ai_calibration_runs.sample_payload: the jsonb array holds one element per scored
  --     applicant ({ai_score, applicant_name, application_id, delta_signed, human_score_normalized}).
  --     Overwrite applicant_name for this application's element(s); KEEP the numeric calibration data.
  --     Only rewrite rows that actually reference this application (text-compare, order-preserving).
  UPDATE public.ai_calibration_runs r
  SET sample_payload = (
    SELECT jsonb_agg(
      CASE WHEN e->>'application_id' = p_application_id::text
           THEN e || jsonb_build_object('applicant_name', 'Candidato Anonimizado')
           ELSE e END
      ORDER BY ord
    )
    FROM jsonb_array_elements(r.sample_payload) WITH ORDINALITY AS arr(e, ord)
  )
  WHERE r.sample_payload IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(r.sample_payload) e2
      WHERE e2->>'application_id' = p_application_id::text
    );
  GET DIAGNOSTICS v_calib_scrubbed = ROW_COUNT;

  RETURN jsonb_build_object(
    'resume_objects_deleted', v_resume_deleted,
    'resume_objects_queued', v_resume_queued,
    'video_screenings_deleted', v_video_deleted,
    'child_rows_deleted', v_children_total,
    'calibration_runs_scrubbed', v_calib_scrubbed
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public._alert_sweep_cron(p_deliver_email boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_now         timestamptz := now();
  v_t0          timestamptz := clock_timestamp();   -- #1649: relógio de parede, não o da transação
  v_novo        int := 0;
  v_resolvidos  int := 0;
  v_abertos     int := 0;
  v_emails      int := 0;
  v_rec         record;
  v_w           record;
  v_gp          record;
  v_efeito      numeric;
  v_erros       numeric;
  v_silenciosas int;
  v_ultima_run  timestamptz;
  v_tem_critico boolean := false;
  v_txt         text := '';
  v_html        text := '';
  v_send        jsonb;
  v_duracao_ms  int;
  -- #1649 — pré-filtro por faixa de runid + guarda
  v_runid_corte   bigint;
  v_faixa_inicio  timestamptz;
  v_faixa_cobre   boolean := false;
  v_sql           text;
BEGIN
  CREATE TEMP TABLE IF NOT EXISTS _alert_seen (kind text, key text) ON COMMIT DROP;
  -- O `WHERE true` não é decorativo: o papel `service_role` roda com `safeupdate`, que RECUSA
  -- DELETE sem WHERE. Sem ele a varredura funciona pelo pg_cron (que roda como `postgres`) e
  -- falha por PostgREST — a assimetria que o teste de contrato pegou.
  DELETE FROM _alert_seen WHERE true;

  -- #1649 — corte da faixa e GUARDA. Custo medido: 0,289 ms, 9 buffers.
  -- A guarda pergunta "a faixa começa ANTES do início da janela?". Se não começar, o pré-filtro
  -- excluiria falhas reais, então ele é desligado (v_faixa_cobre = false) e a varredura corre
  -- completa, mais lenta e correta, com a degradação registrada.
  SELECT max(runid) - 20000 INTO v_runid_corte FROM cron.job_run_details;

  IF v_runid_corte IS NOT NULL THEN
    SELECT d.start_time INTO v_faixa_inicio
    FROM cron.job_run_details d
    WHERE d.runid > v_runid_corte
    ORDER BY d.runid
    LIMIT 1;

    v_faixa_cobre := (v_faixa_inicio IS NOT NULL
                      AND v_faixa_inicio <= v_now - interval '48 hours');
  END IF;

  IF NOT v_faixa_cobre THEN
    RAISE WARNING '_alert_sweep_cron: faixa de runid nao cobre 48h (inicio=%); varrendo tabela inteira. Aumentar a constante em #1649.', v_faixa_inicio;
  END IF;

  -- Fonte A — falhas registradas de cron. Agrupa por (job, dia): as 71 falhas medidas foram 3
  -- tempestades de `job startup timeout`, e alertar por execução daria 71 linhas para 3 fatos.
  -- A janela é de 48h de propósito. Um cron falhando AGORA é acionável; uma tempestade de infra
  -- que se resolveu sozinha há seis dias é arqueologia, e entregá-la no primeiro disparo
  -- ensinaria o GP a arquivar o canal sem ler. A prova de que a entrega funciona vem do teste
  -- por MUTAÇÃO, que é o que o aceite pede — não de um lote histórico.
  --
  -- ⚠️ O filtro é POSITIVO (`= 'failed'`), e isso não é estilo. `<> 'succeeded'` também casa o
  -- estado EM VOO: enquanto a própria varredura roda, a linha dela em `cron.job_run_details` está
  -- `running`, e o filtro negativo a lia como falha — a varredura acusava a si mesma, e mandou
  -- e-mail sobre isso em 2026-08-06 02:07 UTC. "Não teve sucesso" e "falhou" são conjuntos
  -- diferentes quando o em-progresso divide a mesma coluna.
  v_sql := format(
    'SELECT j.jobname, d.start_time::date AS dia, count(*) AS n, '
    || 'max(d.start_time) AS ultima, '
    || 'left(coalesce(max(d.return_message), %L), 200) AS msg '
    || 'FROM cron.job_run_details d '
    || 'JOIN cron.job j ON j.jobid = d.jobid '
    || 'WHERE %s d.status = %L AND d.start_time > %L::timestamptz - interval ''48 hours'' '
    || 'GROUP BY 1, 2',
    '',
    CASE WHEN v_faixa_cobre THEN format('d.runid > %s AND ', v_runid_corte) ELSE '' END,
    'failed',
    v_now
  );

  FOR v_rec IN EXECUTE v_sql
  LOOP
    INSERT INTO _alert_seen VALUES ('cron_run_failed', v_rec.jobname || '|' || v_rec.dia);
    IF public._alert_upsert(
         'cron_run_failed',
         v_rec.jobname || '|' || v_rec.dia,
         'warning',
         format('Cron %s falhou %s vez(es) em %s', v_rec.jobname, v_rec.n, v_rec.dia),
         jsonb_build_object('job', v_rec.jobname, 'dia', v_rec.dia, 'falhas', v_rec.n,
                            'ultima', v_rec.ultima, 'mensagem', v_rec.msg)
       ) THEN
      v_novo := v_novo + 1;
    END IF;
  END LOOP;

  -- Fonte B — anomalia REAL. Gate por severity, e não por `fixed_at IS NULL`. Ver o cabeçalho:
  -- a tabela tem 151 linhas abertas e todas são `info` administrativo.
  FOR v_rec IN
    SELECT id, anomaly_type, severity, description, detected_at
    FROM public.data_anomaly_log
    WHERE fixed_at IS NULL
      AND severity IN ('warning', 'critical')
  LOOP
    INSERT INTO _alert_seen VALUES ('data_anomaly_open', v_rec.id::text);
    IF public._alert_upsert(
         'data_anomaly_open',
         v_rec.id::text,
         v_rec.severity,
         format('Anomalia %s: %s', v_rec.anomaly_type, left(coalesce(v_rec.description, ''), 160)),
         jsonb_build_object('anomaly_id', v_rec.id, 'tipo', v_rec.anomaly_type,
                            'severity', v_rec.severity, 'detectada_em', v_rec.detected_at)
       ) THEN
      v_novo := v_novo + 1;
    END IF;
  END LOOP;

  -- Fonte C — vitalidade
  FOR v_w IN SELECT * FROM public.cron_vitality_watch WHERE enabled LOOP
    SELECT max(created_at) INTO v_ultima_run
    FROM public.admin_audit_log WHERE action = v_w.effect_action;

    -- (C1) não rodou. Cobre cron desabilitado, renomeado ou que nunca chegou a existir.
    --
    -- ⚠️ A carência é obrigatória, não cosmética: uma vigília recém-registrada NÃO PODE ter
    -- histórico, e sem a carência a primeira varredura acusaria a si mesma de estar parada — um
    -- `critical` falso que fura o teto de e-mail e estreia o canal com um alerta errado. É a
    -- forma "valor ausente tratado como valor medido".
    IF v_ultima_run IS NULL AND v_w.created_at >= v_now - v_w.expected_max_gap THEN
      CONTINUE;
    END IF;

    IF v_ultima_run IS NULL OR (v_now - v_ultima_run) > v_w.expected_max_gap THEN
      INSERT INTO _alert_seen VALUES ('cron_not_running', v_w.job_name);
      IF public._alert_upsert(
           'cron_not_running', v_w.job_name, 'critical',
           format('Cron %s não registra execução desde %s',
                  v_w.job_name, coalesce(v_ultima_run::text, 'NUNCA')),
           jsonb_build_object('job', v_w.job_name, 'ultima_execucao', v_ultima_run,
                              'gap_tolerado', v_w.expected_max_gap::text,
                              'acao_auditada', v_w.effect_action)
         ) THEN
        v_novo := v_novo + 1;
      END IF;
      CONTINUE;
    END IF;

    -- (C2) sonda ausente. Uma chave que não existe no payload NÃO pode dividir balde com
    -- "efeito zero": falha de sonda e violação são fatos diferentes (#1532).
    SELECT count(*) FILTER (WHERE (changes ->> v_w.effect_key) IS NULL)
      INTO v_silenciosas
    FROM ( SELECT changes FROM public.admin_audit_log
            WHERE action = v_w.effect_action
            ORDER BY created_at DESC LIMIT v_w.max_silent_runs ) r;

    IF v_silenciosas > 0 THEN
      INSERT INTO _alert_seen VALUES ('vitality_probe_missing', v_w.job_name);
      IF public._alert_upsert(
           'vitality_probe_missing', v_w.job_name, 'warning',
           format('Sonda de vitalidade quebrada: %s não traz a chave "%s"',
                  v_w.effect_action, v_w.effect_key),
           jsonb_build_object('job', v_w.job_name, 'acao', v_w.effect_action,
                              'chave_ausente', v_w.effect_key, 'execucoes_sem_a_chave', v_silenciosas)
         ) THEN
        v_novo := v_novo + 1;
      END IF;
      CONTINUE;
    END IF;

    SELECT coalesce(sum((changes ->> v_w.effect_key)::numeric), 0),
           CASE WHEN v_w.error_key IS NULL THEN 0
                ELSE coalesce(sum(coalesce((changes ->> v_w.error_key)::numeric, 0)), 0) END
      INTO v_efeito, v_erros
    FROM ( SELECT changes FROM public.admin_audit_log
            WHERE action = v_w.effect_action
            ORDER BY created_at DESC LIMIT v_w.max_silent_runs ) r;

    -- (C3) efeito ZERO com ERRO. É a assinatura exata dos 6 dias do #1598: o cron roda, marca
    -- verde, não resgata ninguém, e engole a causa.
    IF v_efeito = 0 AND v_erros > 0 THEN
      INSERT INTO _alert_seen VALUES ('cron_effect_zero_with_errors', v_w.job_name);
      IF public._alert_upsert(
           'cron_effect_zero_with_errors', v_w.job_name, 'critical',
           format('Cron %s roda VERDE e não produz efeito: %s em %s execuções, com %s erro(s)',
                  v_w.job_name, v_w.effect_key, v_w.max_silent_runs, v_erros),
           jsonb_build_object('job', v_w.job_name, 'efeito', v_efeito, 'erros', v_erros,
                              'janela_execucoes', v_w.max_silent_runs,
                              'acao_auditada', v_w.effect_action)
         ) THEN
        v_novo := v_novo + 1;
      END IF;

    -- (C4) silêncio PURO. Ambíguo por natureza — só alerta se o cron declarar que é anormal.
    ELSIF v_efeito = 0 AND v_w.alert_on_pure_silence THEN
      INSERT INTO _alert_seen VALUES ('cron_silent', v_w.job_name);
      IF public._alert_upsert(
           'cron_silent', v_w.job_name, 'warning',
           format('Cron %s sem efeito em %s execuções seguidas', v_w.job_name, v_w.max_silent_runs),
           jsonb_build_object('job', v_w.job_name, 'efeito', v_efeito,
                              'janela_execucoes', v_w.max_silent_runs)
         ) THEN
        v_novo := v_novo + 1;
      END IF;
    END IF;
  END LOOP;

  -- Fonte D — IA da seleção (#3123): triagem e análise falhando, parada, esgotada ou pausa esquecida.
  -- A regra mora em _ia_selecao_alertas(), que o teste exerce sem disparar notificação.
  FOR v_rec IN SELECT * FROM public._ia_selecao_alertas() LOOP
    INSERT INTO _alert_seen VALUES (v_rec.kind, v_rec.key);
    IF public._alert_upsert(v_rec.kind, v_rec.key, v_rec.severity, v_rec.title, v_rec.detail) THEN
      v_novo := v_novo + 1;
    END IF;
  END LOOP;

  -- Fonte E — envio de vídeo do portal iniciado e não concluído (#3342). A regra mora em
  -- _video_envio_alertas(), que o teste exerce sem disparar notificação.
  FOR v_rec IN SELECT * FROM public._video_envio_alertas() LOOP
    INSERT INTO _alert_seen VALUES (v_rec.kind, v_rec.key);
    IF public._alert_upsert(v_rec.kind, v_rec.key, v_rec.severity, v_rec.title, v_rec.detail) THEN
      v_novo := v_novo + 1;
    END IF;
  END LOOP;

  -- Resolução: o que estava aberto e não foi revisto nesta varredura deixou de valer.
  WITH fechados AS (
    UPDATE public.alert_deliveries a
       SET resolved_at = v_now
     WHERE a.resolved_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM _alert_seen s WHERE s.kind = a.alert_kind AND s.key = a.alert_key)
    RETURNING 1
  )
  SELECT count(*) INTO v_resolvidos FROM fechados;

  SELECT count(*) INTO v_abertos FROM public.alert_deliveries WHERE resolved_at IS NULL;

  -- Entrega 1: notificação in-app (sem cota, sempre que há alerta novo).
  IF EXISTS (SELECT 1 FROM public.alert_deliveries WHERE resolved_at IS NULL AND notified_at IS NULL) THEN
    FOR v_gp IN
      SELECT m.id, m.email, m.name FROM public.members m
      WHERE m.is_active AND public.can_by_member(m.id, 'manage_platform')
    LOOP
      FOR v_rec IN
        SELECT title, severity FROM public.alert_deliveries
        WHERE resolved_at IS NULL AND notified_at IS NULL ORDER BY severity, first_seen_at
      LOOP
        -- overload de 7 argumentos (recipient, type, title, body, link, source_type, source_id).
        -- Explícito porque `create_notification` tem TRÊS overloads e a ambiguidade já derrubou
        -- uma RPC antes.
        PERFORM public.create_notification(
          v_gp.id,
          'platform_alert',
          CASE WHEN v_rec.severity = 'critical' THEN '[CRÍTICO] ' ELSE '[ALERTA] ' END || v_rec.title,
          'Detectado pela varredura de alertas da plataforma (#1621).',
          '/admin',
          'system',
          NULL::uuid
        );
      END LOOP;
    END LOOP;

    UPDATE public.alert_deliveries SET notified_at = v_now
     WHERE resolved_at IS NULL AND notified_at IS NULL;
  END IF;

  -- Entrega 2: e-mail na hora SO quando ha alerta `critical` (#2580 C2). O resto sai no resumo
  -- diario da gestao das 08h de Brasilia (_management_daily_digest_cron), que carimba emailed_at.
  SELECT bool_or(severity = 'critical') INTO v_tem_critico
    FROM public.alert_deliveries WHERE resolved_at IS NULL AND emailed_at IS NULL;

  IF p_deliver_email
     AND EXISTS (SELECT 1 FROM public.alert_deliveries WHERE resolved_at IS NULL AND emailed_at IS NULL)
     AND coalesce(v_tem_critico, false)
  THEN
    FOR v_rec IN
      SELECT severity, title, detail FROM public.alert_deliveries
      WHERE resolved_at IS NULL AND emailed_at IS NULL
      ORDER BY (severity = 'critical') DESC, first_seen_at
    LOOP
      v_txt := v_txt || '- [' || upper(v_rec.severity) || '] ' || v_rec.title || E'\n';
      v_html := v_html || '<li><strong>[' || upper(v_rec.severity) || ']</strong> '
             || replace(replace(replace(v_rec.title, '&', '&amp;'), '<', '&lt;'), '>', '&gt;')
             || '</li>';
    END LOOP;
    v_html := '<ul>' || v_html || '</ul>';

    FOR v_gp IN
      SELECT m.id, m.email, m.name FROM public.members m
      WHERE m.is_active AND m.email IS NOT NULL
        AND public.can_by_member(m.id, 'manage_platform')
    LOOP
      BEGIN
        v_send := public.campaign_send_one_off(
          'platform_alert_digest',
          v_gp.email,
          jsonb_build_object(
            'alerts_text',    v_txt,
            'alerts_html',    v_html,
            'open_count',     v_abertos,
            'resolved_count', v_resolvidos,
            'generated_at',   to_char(v_now AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY HH24:MI') || ' BRT'
          ),
          jsonb_build_object('language', 'pt', 'recipient_name', v_gp.name,
                             'source', '_alert_sweep_cron')
        );
        v_emails := v_emails + 1;
      EXCEPTION WHEN OTHERS THEN
        -- Uma falha de envio não pode abortar a varredura nem apagar o alerta: os alertas ficam
        -- SEM `emailed_at` e saem na próxima rodada. Falhar aqui e perder o registro seria
        -- repetir o defeito que esta issue existe para fechar.
        RAISE WARNING '_alert_sweep_cron: envio para % falhou: %', v_gp.email, SQLERRM;
      END;
    END LOOP;

    IF v_emails > 0 THEN
      UPDATE public.alert_deliveries SET emailed_at = v_now
       WHERE resolved_at IS NULL AND emailed_at IS NULL;
    END IF;
  END IF;

  -- #1649 — o custo da própria varredura vira dado. Sem isto, o pré-filtro acima seria uma
  -- otimização sem termômetro: a degradação voltaria calada e só apareceria quando o cron
  -- horário estourasse em produção.
  v_duracao_ms := round(EXTRACT(EPOCH FROM (clock_timestamp() - v_t0)) * 1000)::int;

  -- O registro da própria varredura (é o que a watch `platform-alert-sweep-hourly` lê).
  -- `janela_degradada` = a guarda reprovou e esta corrida varreu a tabela inteira.
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    NULL, 'platform.alert_sweep_run', 'system', NULL,
    jsonb_build_object('new_count', v_novo, 'resolved_count', v_resolvidos,
                       'open_count', v_abertos, 'emails_sent', v_emails,
                       'duration_ms', v_duracao_ms,
                       'janela_degradada', (NOT v_faixa_cobre)),
    jsonb_build_object('issue', 1621, 'run_at', v_now)
  );

  RETURN jsonb_build_object(
    'success',        true,
    'new_count',      v_novo,
    'resolved_count', v_resolvidos,
    'open_count',     v_abertos,
    'emails_sent',    v_emails,
    'duration_ms',    v_duracao_ms,
    'janela_degradada', (NOT v_faixa_cobre),
    'run_at',         v_now
  );
END;
$function$;


NOTIFY pgrst, 'reload schema';
