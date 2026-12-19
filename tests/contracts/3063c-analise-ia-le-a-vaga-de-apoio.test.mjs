/**
 * Contract: #3063 (part 3). The qualitative AI analysis (pmi-ai-analyze) reads the posting, as the triage already did.
 *
 * The defect, measured on 2026-12-19: pmi-ai-triage picks the support rubric from vep_opportunities.triage_profile
 * (#3063b), but pmi-ai-analyze never read the posting. role_applied is 'researcher' on every posting, so the
 * analysis that the posting owner sees in the interview panel (fit_for_role, raises_the_bar, areas_to_probe) judged
 * communication, onboarding and curation candidates as researchers. 18 analyses on support postings in cycle 4.
 *
 * Layers (all S, over the EF source with comments masked):
 *   - the research system prompt is byte for byte the one before (sha256), so research analyses stay comparable;
 *   - the application SELECT reads vep_opportunity_id;
 *   - ehApoio comes from the posting profile and decides both the system prompt and the user prompt;
 *   - in a support posting the posting block replaces the role line; elsewhere the role line stays;
 *   - an unreadable posting fails the run instead of falling back to the research frame;
 *   - the support system prompt extends the research one and redefines fit_for_role around THIS posting;
 *   - ai_analysis records which frame produced it;
 *   - the posting is read only after the consent gate.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const EF = resolve(process.cwd(), 'supabase/functions/pmi-ai-analyze/index.ts');
const fonte = readFileSync(EF, 'utf8');
const ef = maskJsComments(fonte).replace(/\s+/g, ' ');

// sha256 of the SYSTEM_PROMPT text in origin/main before this change (be31c5b3).
const SHA_PROMPT_PESQUISA = '674103b2cbabf44816497c7d9c134e239b0209a314259f8e02da56791f10d905';

test('#3063c P: the research system prompt did not change', () => {
  const m = fonte.match(/const SYSTEM_PROMPT = `([\s\S]*?)`;/);
  assert.ok(m, 'SYSTEM_PROMPT not found');
  assert.equal(createHash('sha256').update(m[1]).digest('hex'), SHA_PROMPT_PESQUISA,
    'the research system prompt changed; research analyses would stop being comparable');
});

test('#3063c S: the application SELECT reads the posting id', () => {
  assert.match(ef, /\.select\("id, [^"]*, vep_opportunity_id"\) \.eq\("id", application_id\)/,
    'the application no longer reads vep_opportunity_id');
});

test('#3063c S: the posting profile decides the frame sent to the model', () => {
  assert.match(ef,
    /const vaga = await lerVaga\(sb, app\.vep_opportunity_id\); const ehApoio = vaga\?\.triage_profile === "apoio"; const llm = await callAnalyze\(app, ehApoio \? vaga : null\);/,
    'ehApoio does not come from the posting, or does not reach the call');
  assert.match(ef,
    /tarefa: TAREFA, system: vagaApoio \? SYSTEM_PROMPT_APOIO : SYSTEM_PROMPT, user: buildUserPrompt\(app, vagaApoio\),/,
    'the support posting does not switch the system prompt and the user prompt together');
});

test('#3063c S: in a support posting the posting replaces the role; elsewhere the role stays', () => {
  assert.match(ef,
    /if \(vagaApoio\) parts\.push\(blocoDaVaga\(vagaApoio\)\); else parts\.push\(`# Função aplicada: \$\{app\.role_applied\}`\);/,
    'the user prompt does not swap the role for the posting only in a support posting');
});

test('#3063c S: lerVaga reads the posting by opportunity_id and an unreadable posting fails the run', () => {
  assert.match(ef,
    /\.from\("vep_opportunities"\) \.select\("title, time_commitment, essay_mapping, triage_profile"\) \.eq\("opportunity_id", opportunityId\) \.maybeSingle\(\); if \(error\) throw new Error\(/,
    'lerVaga does not read by opportunity_id, or swallows the read error (silent fallback to research)');
});

test('#3063c S: the support system prompt extends the research one and centres fit_for_role on THIS posting', () => {
  const m = fonte.match(/const SYSTEM_PROMPT_APOIO = `([\s\S]*?)`;/);
  assert.ok(m, 'SYSTEM_PROMPT_APOIO not found');
  assert.ok(m[1].startsWith('${SYSTEM_PROMPT}'), 'the support prompt does not extend the research prompt');
  assert.match(m[1], /- fit_for_role mede a aderência da pessoa a ESTA vaga:[^\n]*Não desconte por falta de pesquisa/,
    'the support prompt does not redefine fit_for_role around the posting');
  assert.match(m[1], /- Red flag por "ausência de experiência relevante" refere-se à função da vaga, nunca à pesquisa\./,
    'the support prompt does not move red flags off research');
});

test('#3063c S: ai_analysis records which frame produced it', () => {
  assert.match(ef, /output_token_estimate: outputTokens, analysis_profile: ehApoio \? "apoio" : "research", \};/,
    'ai_analysis does not record the frame');
});

test('#3063c S: the posting is read only after the consent gate', () => {
  const iGate = ef.indexOf('if (!app.consent_ai_analysis_at || app.consent_ai_analysis_revoked_at)');
  const iVaga = ef.indexOf('const vaga = await lerVaga(');
  assert.ok(iGate > 0 && iVaga > 0, 'gate or posting read not found');
  assert.ok(iGate < iVaga, 'the posting is read before the consent gate');
});
