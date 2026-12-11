-- #1809, auditor da metade compartilhada: uma funcao que devolve conjunto, chamada no corpo (FROM/LATERAL fn(...) h),
-- passa a contar como mais uma fonte possivel da coluna. Antes o alias dela herdava a coluna da UNICA tabela citada
-- no texto. Disparo: a jornadas fatia F1 tirou de get_application_onboarding_pct a citacao a onboarding_progress, e o
-- h.status do LATERAL _onboarding_member_steps(...) foi lido como selection_applications.status, com 'completed' e
-- 'skipped' acusados fora do dominio (falso positivo; o ratchet de base ZERO ficou vermelho).
-- O preco segue o do cabecalho do #1809, ser conservador: medido em 09/12/2026, sairam da cobertura 6 pares em 3
-- funcoes, todos por _onboarding_member_steps (os 2 falsos e 4 que estavam no dominio). Cobertura depois: 689 pares,
-- 27 colunas, 337 funcoes (pisos do guard: 15 e 200). So o corpo do auditor muda; assinatura, dono e grants iguais.

CREATE OR REPLACE FUNCTION public._audit_shared_state_literal_domain()
RETURNS TABLE(funcao text, args text, coluna text, literal text, tabela_resolvida text, fora_do_dominio boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH shared AS MATERIALIZED (
    SELECT a.attname::text AS col
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    GROUP BY a.attname
    HAVING count(*) > 1
  ),
  rels AS MATERIALIZED (
    SELECT c.oid AS reloid, n.nspname::text AS sch, c.relname::text AS tbl, s.col, a.attnum
    FROM shared s
    JOIN pg_attribute a ON a.attname = s.col AND a.attnum > 0 AND NOT a.attisdropped
    JOIN pg_class c ON c.oid = a.attrelid AND c.relkind IN ('r', 'p', 'v', 'm')
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
  ),
  dom AS MATERIALIZED (
    SELECT r.reloid, r.col,
           (regexp_matches(pg_get_constraintdef(ct.oid), '''([a-zA-Z_0-9 -]+)''::text', 'g'))[1] AS allowed
    FROM rels r
    JOIN pg_constraint ct ON ct.conrelid = r.reloid AND ct.contype = 'c' AND ct.conkey = ARRAY[r.attnum]::int2[]
    WHERE pg_get_constraintdef(ct.oid) ~ '= ANY \(ARRAY\['
      AND pg_get_constraintdef(ct.oid) !~ '(jsonb|numeric|integer|->>|~)'
  ),
  colcheck AS MATERIALIZED (SELECT DISTINCT col FROM dom),
  fn AS MATERIALIZED (
    SELECT p.oid, p.proname::text AS nm,
           pg_get_function_identity_arguments(p.oid) AS fargs,
           regexp_replace(p.prosrc, '--[^\n]*', ' ', 'g') AS src
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prokind = 'f'
      AND p.proname NOT IN ('_audit_state_literal_domain', '_audit_shared_state_literal_domain')
  ),
  cand AS MATERIALIZED (
    SELECT f.oid, f.nm, f.fargs, f.src, k.col
    FROM fn f
    JOIN colcheck k ON f.src ~ ('\y' || k.col || '\s*(=|<>|!=|IN\y)')
  ),
  trg AS MATERIALIZED (
    SELECT DISTINCT f.oid, c.relname::text AS tbl
    FROM fn f
    JOIN pg_trigger t ON t.tgfoid = f.oid
    JOIN pg_class c ON c.oid = t.tgrelid
  ),
  -- #1809 (jornadas F1): uma funcao que devolve conjunto e chamada no corpo (FROM/LATERAL fn(...) h) e mais uma
  -- fonte possivel da coluna. Sem isso, o alias dela herdava a coluna da UNICA tabela citada no texto.
  srf AS MATERIALIZED (
    SELECT p.oid, p.proname::text AS nm, a.n::text AS col
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL unnest(p.proargnames, p.proargmodes) AS a(n, m)
    WHERE n.nspname = 'public' AND p.proretset AND a.m IN ('t', 'o')
    UNION
    SELECT p.oid, p.proname::text, at.attname::text
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_type t ON t.oid = p.prorettype AND t.typrelid <> 0
    JOIN pg_attribute at ON at.attrelid = t.typrelid AND at.attnum > 0 AND NOT at.attisdropped
    WHERE n.nspname = 'public' AND p.proretset
  ),
  refs AS MATERIALIZED (
    SELECT c.oid, c.col, r.reloid FROM cand c JOIN rels r ON r.col = c.col AND c.src ~ ('\y' || r.tbl || '\y')
    UNION
    SELECT c.oid, c.col, r.reloid FROM cand c JOIN trg g ON g.oid = c.oid JOIN rels r ON r.col = c.col AND r.tbl = g.tbl
    UNION
    SELECT c.oid, c.col, s.oid FROM cand c JOIN srf s ON s.col = c.col AND c.src ~ ('\y' || s.nm || '\s*\(')
  ),
  solo AS MATERIALIZED (
    SELECT oid, col, min(reloid) AS reloid
    FROM refs GROUP BY oid, col HAVING count(DISTINCT reloid) = 1
  ),
  pairs AS MATERIALIZED (
    SELECT s.oid, s.col, s.reloid, (m)[1] AS lit
    FROM solo s JOIN cand c ON c.oid = s.oid AND c.col = s.col,
         regexp_matches(c.src, '\y' || s.col || '\s*(?:=|<>|!=)\s*''([a-zA-Z_0-9 -]{0,60})''', 'g') AS m
    UNION
    SELECT s.oid, s.col, s.reloid, (regexp_matches((m)[1], '''([a-zA-Z_0-9 -]*)''', 'g'))[1]
    FROM solo s JOIN cand c ON c.oid = s.oid AND c.col = s.col,
         regexp_matches(c.src, '\y' || s.col || '\s+(?:NOT\s+)?IN\s*\(([^)]{0,250})\)', 'g') AS m
  )
  SELECT (SELECT p.proname::text FROM pg_proc p WHERE p.oid = pr.oid),
         (SELECT pg_get_function_identity_arguments(p.oid) FROM pg_proc p WHERE p.oid = pr.oid),
         pr.col,
         pr.lit,
         (SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = pr.reloid),
         NOT EXISTS (SELECT 1 FROM dom d WHERE d.reloid = pr.reloid AND d.col = pr.col AND d.allowed = pr.lit)
  FROM pairs pr
  WHERE pr.lit <> ''
    AND EXISTS (SELECT 1 FROM dom d WHERE d.reloid = pr.reloid AND d.col = pr.col)
  ORDER BY 6 DESC, 1, 3, 4;
$function$;

REVOKE ALL ON FUNCTION public._audit_shared_state_literal_domain() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._audit_shared_state_literal_domain() TO service_role;
