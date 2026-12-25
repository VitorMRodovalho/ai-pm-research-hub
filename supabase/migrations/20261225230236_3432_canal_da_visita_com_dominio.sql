-- #3432 (#1822): o canal da visita tem dominio declarado, o mesmo que record_campaign_visit grava.
ALTER TABLE public.campaign_visit_daily
  ADD CONSTRAINT campaign_visit_daily_source_check
  CHECK (source = ANY (ARRAY['email'::text, 'linkedin'::text, 'instagram'::text, 'whatsapp'::text, 'youtube'::text, 'outro'::text]));
