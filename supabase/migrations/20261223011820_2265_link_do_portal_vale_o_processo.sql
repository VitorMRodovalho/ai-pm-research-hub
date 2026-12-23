-- #2265: o link do portal vale enquanto a candidatura está em andamento, nas duas trilhas.
--
-- Até aqui só a vaga piloto tinha isso (#2393 A3 e R3): o link nascia com 45 dias e vencia no encerramento. Na
-- avaliação geral ele nascia com 7 dias, bem menos que o processo, e a pessoa ficava sem o portal no meio dele.
-- As duas funções perdem a condição da trilha. Os nomes ficam: os triggers e os guards apontam para eles.
--   1. ao emitir: no mínimo o prazo do resultado (45 dias), se a candidatura não está encerrada. Token que já nasce
--      vencido continua vencido.
--   2. ao encerrar (desistência, recusa ou cancelamento): vence na hora.
--   3. os links ainda válidos ganham o mesmo prazo, contado da emissão. Link vencido não volta por aqui.
-- Link de agendamento e link só de vídeo têm outro prazo e ficam fora, pelo escopo.

CREATE OR REPLACE FUNCTION public._token_do_piloto_vale_o_processo()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF NEW.source_type = 'pmi_application'
     AND NEW.scopes && ARRAY['profile_completion', 'consent_giving']::text[]
     AND NEW.expires_at > now()
     AND EXISTS (SELECT 1 FROM public.selection_applications sa
                  WHERE sa.id = NEW.source_id AND sa.status NOT IN ('withdrawn', 'rejected', 'cancelled')) THEN
    NEW.expires_at := greatest(NEW.expires_at, now() + public._prazo_do_resultado_do_piloto());
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public._token_do_piloto_vale_o_processo() FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public._token_do_piloto_vale_o_processo() IS
  '#2393 A3, ampliada na #2265: nas duas trilhas, o link do portal de candidatura não encerrada vale no mínimo o prazo do resultado (_prazo_do_resultado_do_piloto).';

CREATE OR REPLACE FUNCTION public._token_do_piloto_vence_no_encerramento()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF NEW.status IN ('withdrawn', 'rejected', 'cancelled')
     AND OLD.status IS DISTINCT FROM NEW.status THEN
    UPDATE public.onboarding_tokens t
       SET expires_at = least(t.expires_at, now())
     WHERE t.source_type = 'pmi_application'
       AND t.source_id = NEW.id
       AND t.scopes && ARRAY['profile_completion', 'consent_giving']::text[];
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public._token_do_piloto_vence_no_encerramento() FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public._token_do_piloto_vence_no_encerramento() IS
  '#2393 R3, ampliada na #2265: nas duas trilhas, desistência, recusa ou cancelamento vencem o link do portal na hora.';

UPDATE public.onboarding_tokens t
   SET expires_at = greatest(t.expires_at, t.issued_at + public._prazo_do_resultado_do_piloto())
 WHERE t.source_type = 'pmi_application'
   AND t.scopes && ARRAY['profile_completion', 'consent_giving']::text[]
   AND t.expires_at > now()
   AND EXISTS (SELECT 1 FROM public.selection_applications sa
                WHERE sa.id = t.source_id AND sa.status NOT IN ('withdrawn', 'rejected', 'cancelled'));
