/**
 * Contract: #3389. The interview briefing (pmi-ai-briefing) reads the posting, as the analysis does since #3387.
 *
 * The defect, measured on 2026-12-19: the briefing prompt carried `# Função aplicada: ${role_applied}` and never read
 * the posting. role_applied is 'researcher' on every general posting (#3343), so a support-posting briefing would ask
 * research questions. The model was also hard-coded (claude-haiku-4-5, 4 places) outside TAREFAS_LLM, and the row
 * recorded the model asked for, not the one that answered.
 *
 * Layers (all S, over the EF source with comments masked):
 *   - the research system prompt is byte for byte the one before (sha256);
 *   - the application SELECT reads vep_opportunity_id;
 *   - ehApoio comes from the posting profile and switches system prompt and user prompt together;
 *   - in a support posting the posting block replaces the role line; elsewhere the role line stays;
 *   - an unreadable posting fails the run instead of falling back to the research frame;
 *   - the support prompt extends the research one and moves the questions off research;
 *   - the model comes from TAREFAS_LLM.briefing_entrevista, no model id in the EF, and the served model is recorded;
 *   - the posting is read only after the consent gate.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const EF = resolve(process.cwd(), 'supabase/functions/pmi-ai-briefing/index.ts');
const fonte = readFileSync(EF, 'utf8');
const ef = maskJsComments(fonte).replace(/\s+/g, ' ');
const helper = maskJsComments(readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/anthropic.ts'), 'utf8')).replace(/\s+/g, ' ');

// sha256 of the SYSTEM_PROMPT text in origin/main before this change (b11f79b1).
const SHA_PROMPT_PESQUISA = '9557f44fbd3cdfd8cb7fb2a7f512fc9fb3fb692adc7e5efe3ca81d22bb7bc505';

test('#3389 P: the research system prompt did not change', () => {
  const m = fonte.match(/const SYSTEM_PROMPT = `([\s\S]*?)`;/);
  assert.ok(m, 'SYSTEM_PROMPT not found');
  assert.equal(createHash('sha256').update(m[1]).digest('hex'), SHA_PROMPT_PESQUISA,
    'the research system prompt changed');
});

test('#3389 S: the application SELECT reads the posting id', () => {
  assert.match(ef, /\.select\( "id, [^"]*, vep_opportunity_id", \) \.eq\("id", application_id\)/,
    'the application no longer reads vep_opportunity_id');
});

test('#3389 S: the posting profile switches the system prompt and the user prompt together', () => {
  assert.match(ef,
    /const vaga = await lerVaga\(sb, app\.vep_opportunity_id\); const ehApoio = vaga\?\.triage_profile === "apoio"; const system = ehApoio \? SYSTEM_PROMPT_APOIO : SYSTEM_PROMPT; const userPrompt = buildUserPrompt\(app, ehApoio \? vaga : null\);/,
    'ehApoio does not come from the posting, or does not drive both prompts');
  assert.match(ef,
    /chamarAnthropicJson\(\{ apiKey: ANTHROPIC_API_KEY, tarefa: TAREFA, system, user: userPrompt, schema: BRIEFING_SCHEMA \}\)/,
    'the call does not send the chosen system prompt and user prompt');
});

test('#3389 S: in a support posting the posting replaces the role; elsewhere the role stays', () => {
  assert.match(ef,
    /if \(vagaApoio\) parts\.push\(blocoDaVaga\(vagaApoio\)\); else parts\.push\(`# Função aplicada: \$\{app\.role_applied\}`\);/,
    'the user prompt does not swap the role for the posting only in a support posting');
});

test('#3389 S: lerVaga reads by opportunity_id and an unreadable posting fails the run', () => {
  assert.match(ef,
    /\.from\("vep_opportunities"\) \.select\("title, time_commitment, essay_mapping, triage_profile"\) \.eq\("opportunity_id", opportunityId\) \.maybeSingle\(\); if \(error\) throw new Error\(/,
    'lerVaga does not read by opportunity_id, or swallows the read error');
});

test('#3389 S: the support prompt extends the research one and keeps the questions on THIS posting', () => {
  const m = fonte.match(/const SYSTEM_PROMPT_APOIO = `([\s\S]*?)`;/);
  assert.ok(m, 'SYSTEM_PROMPT_APOIO not found');
  assert.ok(m[1].startsWith('${SYSTEM_PROMPT}'), 'the support prompt does not extend the research prompt');
  assert.match(m[1], /- As 3 perguntas são sobre ESTA função:/, 'the support prompt does not move the questions to the posting');
  assert.match(m[1], /Não pergunte sobre pesquisa, artigos ou publicações\./, 'the support prompt does not keep research out');
});

test('#3389 S: the model comes from TAREFAS_LLM.briefing_entrevista and the served model is recorded', () => {
  assert.match(helper, /briefing_entrevista: \{ model: "claude-[a-z0-9-]+", effort: "[a-z]+", maxTokens: \d+, \}/,
    'the helper does not declare the briefing task');
  assert.match(ef, /const TAREFA = TAREFAS_LLM\.briefing_entrevista;/, 'the EF does not read the task');
  assert.doesNotMatch(ef, /["'`](?:claude|gemini)-[a-z0-9.-]+["'`]/, 'model id hard-coded in the EF');
  assert.doesNotMatch(ef, /api\.anthropic\.com/, 'the EF still calls the API directly instead of the shared helper');
  assert.match(ef, /last_briefing_model: llm\.modeloServido,/, 'the application records the model asked for, not the served one');
  assert.match(ef, /\.update\(\{ model_id: llm\.modeloServido, response_hash: responseHash,/, 'the log does not record the served model');
});

test('#3389 S: the posting is read only after the consent gate', () => {
  const iGate = ef.indexOf('if (!app.consent_ai_analysis_at || app.consent_ai_analysis_revoked_at)');
  const iVaga = ef.indexOf('const vaga = await lerVaga(');
  assert.ok(iGate > 0 && iVaga > 0, 'gate or posting read not found');
  assert.ok(iGate < iVaga, 'the posting is read before the consent gate');
});
