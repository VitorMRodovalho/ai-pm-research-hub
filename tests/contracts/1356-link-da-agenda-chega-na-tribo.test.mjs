/**
 * #1356: o link trocado na agenda recorrente chega à tribo e à iniciativa.
 *
 * A regra é a fonte do link; public.tribes e initiatives.metadata guardam cópia. Sem este gatilho a tribo 7 ficou com o
 * link anterior. O guard lê a versão vigente da função e amarra cada condição ao que ela decide. Que os dois lugares
 * dizem o mesmo no banco é o que 1356-editar-iniciativa-atualiza-a-tribo já confere.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const NOME = '_trg_regra_leva_link_a_tribo';
const captura = latestFunctionCapture(ROOT, NOME);
const umaLinha = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const corpo = umaLinha(captura.body);
const arquivo = umaLinha(readFileSync(join(ROOT, 'supabase/migrations', captura.file), 'utf8'));

test('#1356: o gatilho roda ao criar a regra e ao mudar o link ou o status', () => {
  assert.ok(arquivo.includes(
    `CREATE TRIGGER trg_regra_leva_link_a_tribo AFTER INSERT OR UPDATE OF meeting_link, status ON public.recurring_meeting_rules FOR EACH ROW EXECUTE FUNCTION public.${NOME}();`));
  assert.ok(arquivo.includes(`REVOKE ALL ON FUNCTION public.${NOME}() FROM PUBLIC, anon, authenticated;`));
});

test('#1356: só regra ativa, de iniciativa ativa com tribo, leva o link', () => {
  assert.ok(corpo.includes("IF NEW.status <> 'active' THEN RETURN NULL; END IF;"));
  assert.ok(corpo.includes(
    "JOIN public.tribes t ON t.id = i.legacy_tribe_id WHERE i.id = NEW.initiative_id AND i.status = 'active'; IF v_tribo IS NULL OR v_atual IS NOT DISTINCT FROM v_novo THEN RETURN NULL; END IF;"));
});

test('#1356: com outra regra ativa, só troca link vazio ou o antigo desta regra', () => {
  assert.ok(corpo.includes(
    "IF NOT ( v_atual IS NULL OR v_atual IS NOT DISTINCT FROM v_antigo OR (v_novo IS NOT NULL AND NOT EXISTS ( SELECT 1 FROM public.recurring_meeting_rules o WHERE o.initiative_id = NEW.initiative_id AND o.status = 'active' AND o.id <> NEW.id )) ) THEN RETURN NULL; END IF;"));
});

test('#1356: os dois lugares recebem o link novo, e vazio limpa os dois', () => {
  assert.ok(corpo.includes('UPDATE public.tribes SET meeting_link = v_novo,'));
  assert.match(corpo, /UPDATE public\.tribes SET [^;]* WHERE id = v_tribo;/);
  assert.match(corpo, /UPDATE public\.initiatives SET metadata = CASE WHEN v_novo IS NULL THEN COALESCE\(metadata, '\{\}'::jsonb\) - 'meeting_link' ELSE COALESCE\(metadata, '\{\}'::jsonb\) \|\| jsonb_build_object\('meeting_link', v_novo\) END, updated_at = now\(\) WHERE id = NEW\.initiative_id;/);
});

test('#1356: link novo sem http(s) é recusado', () => {
  assert.match(corpo, /IF v_novo IS DISTINCT FROM v_antigo AND v_novo !~\* '\^https\?:\/\/' THEN RAISE EXCEPTION/);
});
