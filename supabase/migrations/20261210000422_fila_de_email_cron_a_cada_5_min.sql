-- Fila de e-mail, onda 1a (#2755), migration 2 de 2. Com o EF processando a lista em sequência (um envio por vez,
-- orçamento de 120 s por chamada), o cron a cada 5 min esvazia uma fila de ~150 avulsos em 2 a 3 execuções; a cada
-- 30 min levaria até ~1h30. O orçamento do EF (120 s) é menor que o intervalo, e a trava de envio
-- (campaign_send_lease, 10 min) impede duas execuções de enviar ao mesmo tempo. A execução vazia é uma consulta.
DO $$
DECLARE v_jobid bigint;
BEGIN
  SELECT jobid INTO v_jobid FROM cron.job WHERE jobname = 'dispatch-pending-emails';
  IF v_jobid IS NULL THEN
    RAISE EXCEPTION 'cron dispatch-pending-emails ausente';
  END IF;
  PERFORM cron.alter_job(v_jobid, schedule := '*/5 * * * *');
  IF (SELECT schedule FROM cron.job WHERE jobid = v_jobid) IS DISTINCT FROM '*/5 * * * *' THEN
    RAISE EXCEPTION 'schedule não mudou';
  END IF;
END
$$;
