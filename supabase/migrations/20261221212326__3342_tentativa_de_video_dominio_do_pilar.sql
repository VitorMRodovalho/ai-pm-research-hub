-- #3342: a coluna pillar de selection_video_upload_attempts ganha dominio declarado, o mesmo de
-- pmi_video_screenings_pillar_check. O guard #1822 (ratchet de coluna de estado sem dominio) acusou a
-- base subir de 64 para 65 com esta coluna. Tabela vazia no apply (a EF que grava ainda nao foi publicada).
ALTER TABLE public.selection_video_upload_attempts
  ADD CONSTRAINT selection_video_upload_attempts_pillar_check
  CHECK (pillar = ANY (ARRAY['background'::text, 'communication'::text, 'proactivity'::text,
                             'teamwork'::text, 'culture_alignment'::text, 'fit'::text]));
