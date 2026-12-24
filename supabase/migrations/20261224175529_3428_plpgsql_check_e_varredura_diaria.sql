-- #3428: funcao PL/pgSQL que cita coluna, tabela ou assinatura inexistente so falha quando alguem a chama. O
-- plpgsql_check analisa o corpo sem executar. A extensao fica no schema extensions, fora da API de dados, e a varredura
-- so roda pelo service_role, uma vez por dia e em cada PR (invariants-check, tests/contracts/3428-plpgsql-check-diario).
-- Somente leitura. Gatilho e analisado com cada tabela em que esta ligado.
CREATE EXTENSION IF NOT EXISTS plpgsql_check WITH SCHEMA extensions;

CREATE OR REPLACE FUNCTION public._audit_plpgsql_errors()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  f record;
  e record;
  v_vistas int := 0;
  v_achados jsonb := '[]'::jsonb;
BEGIN
  FOR f IN
    SELECT p.oid, p.proname, COALESCE(t.tgrelid, 0::oid) AS relid
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang AND l.lanname = 'plpgsql'
    LEFT JOIN (SELECT DISTINCT tgfoid, tgrelid FROM pg_catalog.pg_trigger WHERE NOT tgisinternal) t ON t.tgfoid = p.oid
    WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f', 'p')
      AND p.prorettype <> 'event_trigger'::regtype
      AND (p.prorettype <> 'trigger'::regtype OR t.tgrelid IS NOT NULL)
    ORDER BY p.proname, p.oid, t.tgrelid
  LOOP
    v_vistas := v_vistas + 1;
    BEGIN
      FOR e IN
        SELECT c.lineno, c.message
        FROM extensions.plpgsql_check_function_tb(f.oid::regprocedure, f.relid::regclass, fatal_errors := false,
          other_warnings := false, extra_warnings := false, performance_warnings := false) c
        WHERE c.level = 'error'
      LOOP
        v_achados := v_achados || jsonb_build_object('funcao', f.proname, 'tabela', NULLIF(f.relid, 0)::regclass::text,
          'linha', e.lineno, 'erro', left(e.message, 200));
      END LOOP;
    EXCEPTION WHEN OTHERS THEN
      v_achados := v_achados || jsonb_build_object('funcao', f.proname, 'tabela', NULLIF(f.relid, 0)::regclass::text,
        'linha', NULL, 'erro', 'NAO MEDIDA: ' || left(sqlerrm, 200));
    END;
  END LOOP;
  RETURN jsonb_build_object('vistas', v_vistas, 'achados', v_achados);
END;
$function$;

REVOKE ALL ON FUNCTION public._audit_plpgsql_errors() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._audit_plpgsql_errors() TO service_role;
