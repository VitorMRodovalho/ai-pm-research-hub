// #1729: tribo encerrada seguia ganhando uma reunião por semana, porque a regra de repetição ficava ativa.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const DIR = 'supabase/migrations';
const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
const noComments = (s) => s.replace(/^\s*--.*$/gm, '');
// captura vigente: a última migration que define o objeto
const vigente = (re, what) => {
  const f = files.findLast((x) => re.test(noComments(readFileSync(`${DIR}/${x}`, 'utf8'))));
  assert.ok(f, `sem migration para ${what}`);
  return noComments(readFileSync(`${DIR}/${f}`, 'utf8')).match(re)[0];
};
const fn = (n) => vigente(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${n}\\([\\s\\S]*?\\$function\\$;`), n);
const trg = (n) => vigente(new RegExp(`CREATE TRIGGER ${n}\\s[\\s\\S]*?;`), n);

test('encerrar por qualquer caminho dispara o desligamento da agenda', () => {
  assert.match(trg('trg_iniciativa_encerrada_desliga_agenda'),
    /AFTER UPDATE OF status ON public\.initiatives\s+FOR EACH ROW\s+WHEN \(NEW\.status IN \('archived', 'concluded'\) AND OLD\.status IS DISTINCT FROM NEW\.status\)\s+EXECUTE FUNCTION public\._trg_iniciativa_encerrada_desliga_agenda\(\);/);
  assert.match(fn('_trg_iniciativa_encerrada_desliga_agenda'), /BEGIN\s+PERFORM public\._encerrar_agenda_da_iniciativa\(NEW\.id\);/);
});

test('o desligamento arquiva a regra e cancela só reunião de rotina futura da própria iniciativa', () => {
  const f = fn('_encerrar_agenda_da_iniciativa');
  assert.match(f, /UPDATE public\.recurring_meeting_rules\s+SET status = 'archived'\s+WHERE initiative_id = p_initiative_id AND status <> 'archived';/);
  assert.match(f, /UPDATE public\.events\s+SET status = 'cancelled',[^;]*WHERE initiative_id = p_initiative_id\s+AND \(date \+ COALESCE\(time_start, time '23:59'\)\) AT TIME ZONE COALESCE\(timezone, 'America\/Sao_Paulo'\) > now\(\)\s+AND status IS DISTINCT FROM 'cancelled'\s+AND \(recurrence_group IS NOT NULL OR type = 'tribo'\)\s+AND type NOT IN \('webinar', 'entrevista', 'evento_externo'\);/);
  assert.doesNotMatch(f, /DELETE FROM/, 'cancela, nunca apaga');
});

test('regra ativa em iniciativa encerrada é recusada', () => {
  assert.match(trg('trg_regra_ativa_exige_iniciativa_aberta'),
    /BEFORE INSERT OR UPDATE ON public\.recurring_meeting_rules\s+FOR EACH ROW\s+EXECUTE FUNCTION public\._trg_regra_ativa_exige_iniciativa_aberta\(\);/);
  assert.match(fn('_trg_regra_ativa_exige_iniciativa_aberta'),
    /IF NEW\.status = 'active' AND EXISTS \(\s*SELECT 1 FROM public\.initiatives i\s+WHERE i\.id = NEW\.initiative_id AND i\.status IN \('archived', 'concluded'\)\s*\) THEN\s+RAISE EXCEPTION/);
});

const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const get = async (path) => {
  const r = await fetch(`${URL_}/rest/v1/${path}`, { headers: { apikey: KEY, authorization: `Bearer ${KEY}` } });
  assert.equal(r.status, 200, `${path.split('?')[0]}: HTTP ${r.status}`);
  return r.json();
};

test('vivo: nenhuma iniciativa encerrada tem regra ativa ou reunião de rotina futura', { skip: !(URL_ && KEY) && 'sem credencial do banco' }, async () => {
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const regras = (st) => get(`recurring_meeting_rules?select=id,initiatives!inner(status)&status=eq.active&initiatives.status=${st}`);
  const futuras = (st) => get(`events?select=id,initiatives!inner(status)&date=gt.${hoje}&or=(status.is.null,status.neq.cancelled)&and=(or(recurrence_group.not.is.null,type.eq.tribo),type.not.in.(webinar,entrevista,evento_externo))&initiatives.status=${st}`);
  // controle: a mesma leitura enxerga regra em iniciativa ativa
  assert.ok((await regras('eq.active')).length > 0, 'a leitura não enxerga regra nenhuma');
  await futuras('eq.active');
  assert.equal((await regras('in.(archived,concluded)')).length, 0, 'regra de repetição ativa em iniciativa encerrada');
  assert.equal((await futuras('in.(archived,concluded)')).length, 0, 'reunião futura em iniciativa encerrada');
});
