-- Acha função PL/pgSQL que cita coluna, tabela ou tipo inexistente: erro que só aparece quando ela é chamada (#3428).
-- Rode inteiro, de uma vez. O RAISE final desfaz tudo, inclusive a extensão, e é ele que traz o relatório.
-- Falso positivo conhecido: tabela temporária criada pela própria função (_alert_sweep_cron, _purge_cron_job_run_details).
DO $x$
DECLARE r record; c record; saida text := ''; erros int := 0; vistas int := 0;
BEGIN
  SET LOCAL statement_timeout = '90s'; SET LOCAL lock_timeout = '3s';
  CREATE SCHEMA _chk; CREATE EXTENSION plpgsql_check SCHEMA _chk;
  FOR r IN SELECT p.oid, p.proname FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
    WHERE l.lanname = 'plpgsql' AND p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
      AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype) ORDER BY 2
  LOOP
    vistas := vistas + 1;
    BEGIN
      FOR c IN SELECT * FROM _chk.plpgsql_check_function_tb(r.oid::regprocedure, fatal_errors := false,
        other_warnings := false, extra_warnings := false, performance_warnings := false) t WHERE t.level = 'error'
      LOOP
        erros := erros + 1; saida := saida || concat(r.proname, ' L', c.lineno, ': ', left(c.message, 140), E'\n');
      END LOOP;
    EXCEPTION WHEN OTHERS THEN saida := saida || concat(r.proname, ' NAO MEDIDA: ', left(sqlerrm, 120), E'\n');
    END;
  END LOOP;
  RAISE EXCEPTION E'RELATORIO vistas=% erros=%\n%', vistas, erros, saida;
END $x$;
