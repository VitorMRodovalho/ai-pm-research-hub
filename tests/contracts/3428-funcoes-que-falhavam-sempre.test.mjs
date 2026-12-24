/**
 * Seis funções falhavam sempre que chamadas (#3428): citavam coluna, campo ou tipo que não existe, e o Postgres só
 * reclama na hora da chamada. Cada asserção olha a ÚLTIMA definição nas migrations, no trecho que falhava.
 * Para varrer o banco inteiro: select public._audit_plpgsql_errors() (rotina diaria em 3428-plpgsql-check-diario).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const DIR = new URL('../../supabase/migrations/', import.meta.url);
const MIGRATIONS = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(new URL(f, DIR), 'utf8'));

function corpo(nome) {
  let ultimo = null;
  for (const s of MIGRATIONS) {
    for (const m of s.matchAll(new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:public\\.)?"?${nome}"?\\s*\\(`, 'gi'))) {
      const resto = s.slice(m.index);
      const abre = resto.match(/\bAS\s+(\$\w*\$)/i);
      const ini = abre.index + abre[0].length;
      ultimo = resto.slice(ini, resto.indexOf(abre[1], ini));
    }
  }
  assert.ok(ultimo, `${nome}: definição não encontrada nas migrations`);
  return maskLineComments(ultimo);
}

test('curate_item: o retorno lê o nome em members, não no registro de get_my_member_record', () => {
  const b = corpo('curate_item');
  const retorno = b.slice(b.lastIndexOf('return jsonb_build_object('));
  assert.match(retorno, /'by',\s*\(select m\.name from public\.members m where m\.id = v_caller\.id\)/);
  assert.doesNotMatch(b, /v_caller\.name/);
});

test('get_dual_track_merged_payload: as etiquetas de foco são juntadas como text[]', () => {
  const b = corpo('get_dual_track_merged_payload');
  assert.match(b, /'ai_pm_focus_tags',\s*\(\s*SELECT to_jsonb\(array_agg\(DISTINCT u\.t\)\)\s*FROM unnest\(COALESCE\(v_leader\.ai_pm_focus_tags, '\{\}'::text\[\]\) \|\| COALESCE\(v_researcher\.ai_pm_focus_tags, '\{\}'::text\[\]\)\)/);
});

test('send_notification_to_tribe: a tribo de quem chama é integer, como members.tribe_id', () => {
  assert.match(corpo('send_notification_to_tribe'), /v_caller_tribe\s+integer;/);
});

test('member_list_emails: a leitura do capítulo usa alias, porque id também é coluna de saída', () => {
  assert.match(corpo('member_list_emails'), /SELECT m\.chapter INTO v_target_chapter FROM public\.members m WHERE m\.id = p_member_id;\s*IF v_target_chapter IS DISTINCT FROM v_scope THEN\s*RAISE EXCEPTION/);
});

test('import_vep_applications: quem saiu no ciclo corrente vira aviso e a importação segue', () => {
  const b = corpo('import_vep_applications');
  const ini = b.indexOf('INSERT INTO data_anomaly_log');
  const aviso = b.slice(ini, b.indexOf('CONTINUE;', ini) + 9);
  assert.match(aviso, /^INSERT INTO data_anomaly_log \(anomaly_type, severity, member_id, description, context\)\s*VALUES \('selection_import_flagged_current_cycle', 'warning', v_existing_member\.id,/);
  assert.match(aviso, /v_flagged_review := v_flagged_review \+ 1; CONTINUE;$/);
  assert.doesNotMatch(aviso, /v_email/, 'o e-mail não vai para o registro: member_id já identifica');
});

test('notify_privacy_policy_change: cria modelo nas três línguas e deixa o envio em rascunho', () => {
  const b = corpo('notify_privacy_policy_change');
  for (const l of ['pt', 'en', 'es']) assert.match(b, new RegExp(`\\(\\s*'${l}', '`), `falta a língua ${l}`);
  assert.match(b, /INSERT INTO public\.campaign_sends \(template_id, sent_by, audience_filter, status\)\s*VALUES \(v_template_id, v_caller_id, '[^']+'::jsonb, 'draft'\)/);
  assert.doesNotMatch(b, /admin_send_campaign\s*\(|campaign_send_one_off\s*\(|INSERT INTO public\.campaign_recipients/, 'não pode enviar nada');
});
