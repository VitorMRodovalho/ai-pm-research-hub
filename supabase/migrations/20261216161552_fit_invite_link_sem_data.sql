-- Convite do fit por vídeo (selection_fit_video_invite): a frase do link dizia "vale até {{due_date}}", a mesma data
-- do prazo do vídeo. O prazo do vídeo é due_date; o link do portal vale por mais tempo. Decisão do GP (16/12/2026):
-- a frase do link fica sem data. O prazo do vídeo continua no e-mail ("Prazo: até {{due_date}}").
-- Só o body_html cita a validade do link; o body_text não muda.

UPDATE public.campaign_templates
   SET body_html = jsonb_build_object(
         'pt', replace(body_html ->> 'pt', 'O link é pessoal e vale até {{due_date}}. Se ele não abrir',
                                           'O link é pessoal. Se ele não abrir'),
         'en', replace(body_html ->> 'en', 'The link is personal and valid until {{due_date}}. If it does not open',
                                           'The link is personal. If it does not open'),
         'es', replace(body_html ->> 'es', 'El enlace es personal y vale hasta el {{due_date}}. Si no abre',
                                           'El enlace es personal. Si no abre')),
       updated_at = now()
 WHERE slug = 'selection_fit_video_invite';

-- Pós-condição: em cada idioma, a data aparece uma vez só (a do prazo), e a frase nova está lá.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT e.k, e.v FROM public.campaign_templates t, jsonb_each_text(t.body_html) AS e(k, v)
     WHERE t.slug = 'selection_fit_video_invite'
  LOOP
    IF (length(r.v) - length(replace(r.v, '{{due_date}}', ''))) / length('{{due_date}}') <> 1 THEN
      RAISE EXCEPTION 'selection_fit_video_invite/%: {{due_date}} deveria aparecer só no prazo', r.k;
    END IF;
    IF position(CASE r.k WHEN 'pt' THEN 'O link é pessoal. Se ele não abrir'
                         WHEN 'en' THEN 'The link is personal. If it does not open'
                         WHEN 'es' THEN 'El enlace es personal. Si no abre' END IN r.v) = 0 THEN
      RAISE EXCEPTION 'selection_fit_video_invite/%: a frase nova do link não está no corpo', r.k;
    END IF;
  END LOOP;
END $$;
