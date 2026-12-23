/**
 * Contract: #3407 — conceder de novo depois de revogar é um aceite novo, com a data e a prova dele.
 * O segundo clique, sem revogação vigente, continua preservando o aceite original.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const G = maskLineComments(latestFunctionCapture(process.cwd(), 'give_consent_via_token').block).replace(/\s+/g, ' ');

for (const t of ['ai_analysis', 'voice_biometric']) {
  test(`#3407 ${t}: a data depende de haver revogação vigente`, () => {
    assert.match(G, new RegExp(`SET consent_${t}_at = CASE WHEN consent_${t}_revoked_at IS NULL THEN COALESCE\\(consent_${t}_at, now\\(\\)\\) ELSE now\\(\\) END, consent_${t}_revoked_at = NULL,`));
  });
}

test('#3407 voz: a prova acompanha a data', () => {
  assert.match(G, /consent_voice_biometric_evidence = CASE WHEN consent_voice_biometric_revoked_at IS NULL THEN COALESCE\(consent_voice_biometric_evidence, v_evidence_text\) ELSE v_evidence_text END,/);
});

test('#3407 livro: a linha nova usa a data gravada na candidatura', () => {
  assert.match(G, /v_consent_at := v_app\.consent_ai_analysis_at;/);
  assert.match(G, /INSERT INTO public\.consent_records \([^)]*accepted_at[^)]*\) VALUES \( v_member_id, v_application_id, 'ai_analysis', v_policy_version, v_consent_at,/);
});
