/**
 * Fatia 3c do vídeo no lugar da entrevista: o consentimento do vídeo deixa de ser chamado de dado
 * pessoal sensível biométrico do art. 11 da LGPD.
 *
 * ADR-0134, emenda de 03/10/2026: o parecer jurídico de 21/09 classifica imagem e voz como dado
 * pessoal comum quando não há tratamento técnico para identificar a pessoa, que é o caso aqui (a IA
 * só transcreve). O consentimento específico e destacado continua, como cautela, e a alternativa
 * ao vivo continua sem pedir justificativa.
 *
 * O que este guard afirma:
 *  C1. Título e corpo do consentimento e os três trechos da política de privacidade, nos 3 idiomas,
 *      não citam o art. 11 nem chamam o dado de biométrico ou sensível (o nome da coluna
 *      consent_voice_biometric_at é tirado antes da leitura, porque é identificador, não texto).
 *  C2. O corpo continua dizendo o que roda: Google Drive, OpenAI Whisper, revogação com exclusão em
 *      30 dias (art. 18) e a alternativa ao vivo. E não promete prazo de guarda que nenhum mecanismo
 *      executa (180 dias): a exclusão automática por prazo não existe para o vídeo hoje.
 *  C3. A captura vigente do gatilho que barra transcrição não cita o art. 11 e mantém as duas
 *      barreiras com o mesmo ERRCODE: sem consentimento levanta, consentimento revogado levanta.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const LANGS = ['pt-BR', 'en-US', 'es-LATAM'];
const KEYS = [
  'pmi.onboarding.voiceConsentTitle',
  'pmi.onboarding.voiceConsentBody',
  'privacy.s4.anthropicAi',
  'privacy.s4.openaiWhisper',
  'privacy.s5int.openaiWhisper',
];

function valor(lang, key) {
  const body = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = body.match(new RegExp(`^  '${esc}'\\s*:\\s*'((?:\\\\.|[^'\\\\])*)',$`, 'm'));
  assert.ok(m, `${lang} declara ${key}`);
  return m[1];
}

test('C1: consentimento e política não chamam o vídeo de dado sensível do art. 11', () => {
  for (const lang of LANGS) {
    for (const key of KEYS) {
      const v = valor(lang, key).replace(/consent_voice_biometric_at/g, '');
      assert.doesNotMatch(v, /Art\.?\s*11/i, `${lang} ${key} não cita o art. 11`);
      assert.doesNotMatch(v, /biom[eé]tric/i, `${lang} ${key} não chama o dado de biométrico`);
      assert.doesNotMatch(v, /sens[ií]ve(l|is)|sensitive|sensible/i, `${lang} ${key} não chama o dado de sensível`);
    }
  }
});

test('C2: o corpo diz o que roda hoje e não promete guarda que não roda', () => {
  for (const lang of LANGS) {
    const v = valor(lang, 'pmi.onboarding.voiceConsentBody');
    assert.match(v, /Google Drive/, `${lang}: onde o vídeo fica`);
    assert.match(v, /OpenAI Whisper/, `${lang}: quem transcreve`);
    assert.match(v, /30\b[^.]*Art\.\s*18/, `${lang}: exclusão em 30 dias após a revogação, com o art. 18`);
    assert.match(v, /Google Meet/, `${lang}: a alternativa ao vivo`);
    assert.doesNotMatch(v, /\b180\b/, `${lang}: sem prazo de guarda que nenhum mecanismo executa`);
  }
});

test('C3: o gatilho não cita o art. 11 e mantém as duas barreiras', () => {
  const cap = latestFunctionCapture(ROOT, '_trg_pmi_video_screening_voice_consent_check');
  assert.ok(cap && cap.block, 'captura do gatilho achada');
  const c = maskLineComments(cap.block);
  assert.doesNotMatch(c, /Art\.?\s*11/i, 'mensagem do gatilho sem o art. 11');
  assert.match(
    c,
    /IF\s+v_consent_at\s+IS\s+NULL\s+THEN\s+RAISE\s+EXCEPTION\s+'[^']*'\s*,\s*NEW\.application_id\s+USING\s+ERRCODE\s*=\s*'check_violation'/i,
    'sem consentimento: levanta check_violation',
  );
  assert.match(
    c,
    /IF\s+v_revoked_at\s+IS\s+NOT\s+NULL\s+THEN\s+RAISE\s+EXCEPTION\s+'[^']*'\s*,\s*v_revoked_at\s*,\s*NEW\.application_id\s+USING\s+ERRCODE\s*=\s*'check_violation'/i,
    'consentimento revogado: levanta check_violation',
  );
  assert.match(
    c,
    /IF\s+NOT\s+v_transcription_being_set\s+THEN\s+RETURN\s+NEW;\s+END\s+IF;/i,
    'só barra quando a transcrição está sendo gravada',
  );
});
