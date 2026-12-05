-- #3250, decisão 2 do framework (GP, 04/12/2026): a vaga piloto 76080 segue SEM vídeo neste ciclo.
-- A seleção fica com a objetiva (líder da linha e uma pessoa de fora) e a conversa de fit com o líder; o vídeo volta
-- no próximo ciclo, já com rubrica. Nada prometia vídeo com mecanismo pronto: o convite prometido até 20/11 nunca saiu.
--
-- O dado que decide é vep_opportunities.video_invite_by: NULL quer dizer "esta vaga não tem etapa de vídeo".
--   * o worker pmi-vep-sync já manda as boas-vindas genéricas, sem vídeo, quando a data é NULL (welcome.ts:44);
--   * o portal deixa de mostrar o passo do vídeo quando a data é NULL (PMIOnboardingPortal.tsx, mesma PR);
--   * o lembrete do cadastro deixa de exigir a data e de falar do vídeo (abaixo).

-- 1. A vaga deixa de declarar a data do convite.
UPDATE public.vep_opportunities
   SET video_invite_by = NULL
 WHERE opportunity_id = '76080' AND evaluation_track = 'line_pilot';

-- 2. O lembrete vale para toda vaga piloto, com ou sem vídeo, e não passa mais a data.
CREATE OR REPLACE FUNCTION public._lembrete_do_portal_do_piloto_cron()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  r record;
  v_enviados int := 0;
  v_falhas int := 0;
BEGIN
  -- Uma vez por candidatura: o token do portal tem de 4 a 6 dias, nenhum token da candidatura foi aberto, ela segue
  -- inscrita e o lembrete ainda não saiu. A janela curta deixa de fora quem já recebeu aviso manual.
  -- #3250: vale com ou sem etapa de vídeo; o texto não promete data de etapa nenhuma.
  FOR r IN
    SELECT DISTINCT ON (sa.id) sa.id AS application_id, sa.email, sa.applicant_name, t.token, vo.title
      FROM public.selection_applications sa
      JOIN public.vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
       AND vo.evaluation_track = 'line_pilot'
      JOIN public.onboarding_tokens t ON t.source_type = 'pmi_application' AND t.source_id = sa.id
       AND t.scopes && ARRAY['profile_completion', 'consent_giving']::text[] AND t.expires_at > now()
     WHERE sa.status = 'submitted'
       AND sa.pilot_portal_reminder_at IS NULL
       AND sa.email IS NOT NULL
       AND t.issued_at <= now() - interval '4 days'
       AND t.issued_at > now() - interval '6 days'
       AND NOT EXISTS (SELECT 1 FROM public.onboarding_tokens t2
                        WHERE t2.source_type = 'pmi_application' AND t2.source_id = sa.id AND t2.access_count > 0)
     ORDER BY sa.id, t.issued_at DESC
  LOOP
    BEGIN
      PERFORM public.campaign_send_one_off(
        'pmi_pilot_portal_reminder', r.email,
        jsonb_build_object(
          'first_name', split_part(btrim(r.applicant_name), ' ', 1),
          'role_label', btrim(regexp_replace(r.title, '\s+-\s+Núcleo\y.*$', '')),
          'onboarding_url', public._portal_origin() || '/pmi-onboarding/' || r.token),
        jsonb_build_object('source', 'pilot_portal_reminder', 'application_id', r.application_id));
      UPDATE public.selection_applications SET pilot_portal_reminder_at = now() WHERE id = r.application_id;
      v_enviados := v_enviados + 1;
    EXCEPTION WHEN OTHERS THEN
      v_falhas := v_falhas + 1;
      RAISE WARNING '_lembrete_do_portal_do_piloto_cron: % falhou: %', left(r.application_id::text, 8), SQLERRM;
    END;
  END LOOP;
  RETURN jsonb_build_object('sent', v_enviados, 'failed', v_falhas);
END;
$function$;

REVOKE ALL ON FUNCTION public._lembrete_do_portal_do_piloto_cron() FROM PUBLIC, anon, authenticated;

-- 3. O texto do lembrete troca a promessa do vídeo por "os próximos passos chegam por e-mail", nas 3 línguas.
UPDATE public.campaign_templates
   SET body_html = replace(replace(replace(body_html::text,
         'O próximo passo desta vaga é o convite para um vídeo curto, por e-mail, até {{video_invite_by}}.',
         'Os próximos passos desta vaga chegam por e-mail.'),
         'The next step for this opening is the invitation to a short video, by email, by {{video_invite_by}}.',
         'The next steps for this opening will reach you by email.'),
         'El próximo paso de esta vacante es la invitación a un video corto, por correo electrónico, hasta el {{video_invite_by}}.',
         'Los próximos pasos de esta vacante le llegarán por correo electrónico.')::jsonb,
       body_text = replace(replace(replace(body_text::text,
         'O próximo passo desta vaga é o convite para um vídeo curto, por e-mail, até {{video_invite_by}}.',
         'Os próximos passos desta vaga chegam por e-mail.'),
         'The next step for this opening is the invitation to a short video, by email, by {{video_invite_by}}.',
         'The next steps for this opening will reach you by email.'),
         'El próximo paso de esta vacante es la invitación a un video corto, por correo electrónico, hasta el {{video_invite_by}}.',
         'Los próximos pasos de esta vacante le llegarán por correo electrónico.')::jsonb,
       variables = variables - 'video_invite_by',
       updated_at = now()
 WHERE slug = 'pmi_pilot_portal_reminder';

-- 4. O aviso aos candidatos do piloto que já receberam a promessa do vídeo (decisão 1 do framework: pela campanha da
--    jornada, um envio por candidatura; só sai com o "pode enviar" do GP).
INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, theme, variables)
SELECT 'Piloto sem vídeo neste ciclo (aviso aos candidatos, 12/2026)', 'pmi_pilot_sem_video_2026_12',
       jsonb_build_object(
         'pt', 'Sua candidatura à vaga {{role_label}}: o vídeo saiu da seleção',
         'en', 'Your application for {{role_label}}: the video step has been removed',
         'es', 'Su candidatura a la vacante {{role_label}}: el video salió de la selección'),
       jsonb_build_object(
         'pt', '<p>Olá, <b>{{first_name}}</b>!</p><p>Quando você se candidatou, informamos que receberia até 20/11 o convite para um vídeo curto, com perguntas da linha de pesquisa. O convite não chegou. A falha foi nossa, e pedimos desculpas.</p><p>Decidimos tirar o vídeo da seleção desta vaga neste ciclo. Ficam dois passos:</p><ol><li><b>Avaliação das suas respostas no VEP</b>, já em andamento, até 11/12. Você não precisa fazer nada.</li><li><b>Uma conversa com quem lidera a linha de pesquisa</b>, que vai escrever para você para combinar o horário.</li></ol><p><b>O resultado chega por e-mail até {{result_by}}</b>, a data que já tínhamos informado.</p><p>Se você ainda não completou o cadastro, o link continua valendo:</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Ver minha candidatura</a></p><p>Equipe do Núcleo IA & GP</p>',
         'en', '<p>Hi, <b>{{first_name}}</b>!</p><p>When you applied, we told you that you would receive, by 20/11, the invitation to a short video with questions from the research line. The invitation did not arrive. That was our failure, and we apologize.</p><p>We decided to remove the video from this opening''s selection in this cycle. Two steps remain:</p><ol><li><b>Evaluation of your VEP answers</b>, already under way, until 11/12. You do not need to do anything.</li><li><b>A conversation with the research line leader</b>, who will write to you to schedule it.</li></ol><p><b>The result reaches you by email by {{result_by}}</b>, the date we had already given you.</p><p>If you have not completed your registration yet, the link is still valid:</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">View my application</a></p><p>Núcleo IA & GP team</p>',
         'es', '<p>¡Hola, <b>{{first_name}}</b>!</p><p>Cuando usted se postuló, le informamos que recibiría hasta el 20/11 la invitación a un video corto, con preguntas de la línea de investigación. La invitación no llegó. La falla fue nuestra, y le pedimos disculpas.</p><p>Decidimos retirar el video de la selección de esta vacante en este ciclo. Quedan dos pasos:</p><ol><li><b>Evaluación de sus respuestas en el VEP</b>, ya en curso, hasta el 11/12. Usted no necesita hacer nada.</li><li><b>Una conversación con quien lidera la línea de investigación</b>, que le escribirá para acordar el horario.</li></ol><p><b>El resultado llega por correo electrónico hasta el {{result_by}}</b>, la fecha que ya le habíamos informado.</p><p>Si todavía no completó su registro, el enlace sigue vigente:</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Ver mi candidatura</a></p><p>Equipo del Núcleo IA & GP</p>'),
       jsonb_build_object(
         'pt', E'Olá, {{first_name}}!\n\nQuando você se candidatou, informamos que receberia até 20/11 o convite para um vídeo curto, com perguntas da linha de pesquisa. O convite não chegou. A falha foi nossa, e pedimos desculpas.\n\nDecidimos tirar o vídeo da seleção desta vaga neste ciclo. Ficam dois passos:\n\n1. Avaliação das suas respostas no VEP, já em andamento, até 11/12. Você não precisa fazer nada.\n2. Uma conversa com quem lidera a linha de pesquisa, que vai escrever para você para combinar o horário.\n\nO resultado chega por e-mail até {{result_by}}, a data que já tínhamos informado.\n\nSe você ainda não completou o cadastro, o link continua valendo: {{onboarding_url}}\n\nEquipe do Núcleo IA & GP',
         'en', E'Hi, {{first_name}}!\n\nWhen you applied, we told you that you would receive, by 20/11, the invitation to a short video with questions from the research line. The invitation did not arrive. That was our failure, and we apologize.\n\nWe decided to remove the video from this opening''s selection in this cycle. Two steps remain:\n\n1. Evaluation of your VEP answers, already under way, until 11/12. You do not need to do anything.\n2. A conversation with the research line leader, who will write to you to schedule it.\n\nThe result reaches you by email by {{result_by}}, the date we had already given you.\n\nIf you have not completed your registration yet, the link is still valid: {{onboarding_url}}\n\nNúcleo IA & GP team',
         'es', E'¡Hola, {{first_name}}!\n\nCuando usted se postuló, le informamos que recibiría hasta el 20/11 la invitación a un video corto, con preguntas de la línea de investigación. La invitación no llegó. La falla fue nuestra, y le pedimos disculpas.\n\nDecidimos retirar el video de la selección de esta vacante en este ciclo. Quedan dos pasos:\n\n1. Evaluación de sus respuestas en el VEP, ya en curso, hasta el 11/12. Usted no necesita hacer nada.\n2. Una conversación con quien lidera la línea de investigación, que le escribirá para acordar el horario.\n\nEl resultado llega por correo electrónico hasta el {{result_by}}, la fecha que ya le habíamos informado.\n\nSi todavía no completó su registro, el enlace sigue vigente: {{onboarding_url}}\n\nEquipo del Núcleo IA & GP'),
       '{"type":"external"}'::jsonb, 'operational', 'onboarding',
       '{"first_name":{"type":"text","required":true},"role_label":{"type":"text","required":true},"onboarding_url":{"type":"text","required":true},"result_by":{"type":"text","required":true}}'::jsonb
 WHERE NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'pmi_pilot_sem_video_2026_12');
