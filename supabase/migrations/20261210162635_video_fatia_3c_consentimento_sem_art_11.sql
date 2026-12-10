-- Fatia 3c do vídeo: o consentimento do vídeo deixa de ser chamado de dado sensível do art. 11 da LGPD
-- (ADR-0134, emenda de 03/10/2026). Muda SÓ o texto das duas mensagens de erro (e o HINT) do gatilho
-- que barra transcrição sem consentimento; condições, ERRCODE e ordem ficam iguais.
-- ROLLBACK: reaplicar o corpo da captura 20260802000005_p209_postmerge_drift_capture_3_fns.sql.

CREATE OR REPLACE FUNCTION public._trg_pmi_video_screening_voice_consent_check()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_consent_at timestamptz;
  v_revoked_at timestamptz;
  v_transcription_being_set boolean;
BEGIN
  v_transcription_being_set := (
    TG_OP = 'INSERT' AND NEW.transcription IS NOT NULL
  ) OR (
    TG_OP = 'UPDATE' AND NEW.transcription IS NOT NULL
    AND (OLD.transcription IS DISTINCT FROM NEW.transcription)
  );

  IF NOT v_transcription_being_set THEN
    RETURN NEW;
  END IF;

  SELECT consent_voice_biometric_at, consent_voice_biometric_revoked_at
  INTO v_consent_at, v_revoked_at
  FROM public.selection_applications
  WHERE id = NEW.application_id;

  IF v_consent_at IS NULL THEN
    RAISE EXCEPTION 'Video consent required before transcription: selection_applications.consent_voice_biometric_at IS NULL for application_id = %. Specific and highlighted consent by choice of caution (ADR-0134, amendment of 2026-10-03).', NEW.application_id
      USING ERRCODE = 'check_violation', HINT = 'Capture the specific, highlighted video consent via /portal-aplicacao or admin override before allowing Whisper transcription.';
  END IF;

  IF v_revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Video consent revoked at % for application_id = %. Transcription blocked; deletion of transcriptions and audio due within 30 days (LGPD Art. 18, IV).', v_revoked_at, NEW.application_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$function$;

NOTIFY pgrst, 'reload schema';
