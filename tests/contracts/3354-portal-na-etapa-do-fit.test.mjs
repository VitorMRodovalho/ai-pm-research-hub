/**
 * #3354: o portal do candidato, no fit em vídeo do piloto da linha (#3301), fala da etapa em que a pessoa está.
 *   - status e jornada: na etapa do fit, "em avaliação: conversa de fit", objetiva concluída e o "agora" do fit
 *     (gravar até o prazo, já enviado, ou ao vivo escolhido), no lugar do começo do processo;
 *   - o número de vídeos vem das perguntas da linha, nunca do 5 dos pilares gerais;
 *   - sem agenda do dono da vaga, a escolha do ao vivo explica o que fazer, em vez de "responda a este e-mail".
 * Cada asserção casa a condição com o resultado no trecho que decide.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const PORTAL = readFileSync(resolve(ROOT, 'src/components/pmi-onboarding/PMIOnboardingPortal.tsx'), 'utf8');

test('#3354: a etapa do fit é o piloto convidado ao vídeo do fit ou que trocou o vídeo pelo ao vivo', () => {
  assert.match(PORTAL, /const isFitStage = isLinePilot && \(isFitVideo \|\| liveChosenAfterVideoInvite\);/);
  assert.match(PORTAL, /const fitN = \(k: string\) => T\(k\)\.replace\(\/\\\{total\\\}\/g, String\(videosRequired\)\);/,
    'o total sai das vagas de vídeo da lista, não de um número fixo');
});

test('#3354: na etapa do fit, o status não é o cru da candidatura', () => {
  assert.match(PORTAL, /\{T\('pmi\.onboarding\.status'\)\}: <strong>\{isFitStage \? T\('pmi\.onboarding\.statusFitStage'\) : statusHumano\}<\/strong>/);
});

test('#3354: na etapa do fit, a jornada mostra a objetiva concluída e o agora do fit', () => {
  const m = PORTAL.match(/\{isFitStage \? \(<>([\s\S]*?)<\/>\) : \(<>([\s\S]*?)<\/>\)\}/);
  assert.ok(m, 'a jornada deixou de se dividir pela etapa do fit');
  const [, fit, inicio] = m;
  assert.match(fit, /journeyObjectiveDone/, 'a objetiva concluída saiu do ramo do fit');
  assert.match(fit,
    /liveChosenAfterVideoInvite \? T\('pmi\.onboarding\.journeyNowFitLive'\)\s+: videoSubmitted \? T\('pmi\.onboarding\.journeyNowFitSubmitted'\)\s+: T\('pmi\.onboarding\.journeyNowFitVideo'\)\.replace\('\{date\}', fmtData\(app\.video_due_at\)\)/,
    'o agora do fit perdeu um dos três estados ou o prazo do vídeo');
  assert.doesNotMatch(fit, /journeyNow'\)|journeyFitNoVideo/, 'o ramo do fit voltou a mostrar o começo do processo');
  assert.match(inicio, /T\('pmi\.onboarding\.journeyNow'\)/, 'fora do fit, a jornada do começo continua');
});

test('#3354: no fit, os textos de entrega e do ao vivo usam o total da lista', () => {
  assert.match(PORTAL, /\{isFitVideo \? fitN\('pmi\.onboarding\.fitInterviewCtaBody'\) : T\('pmi\.onboarding\.interviewCtaBody'\)\}/);
  assert.match(PORTAL, /\{isFitVideo \? fitN\('pmi\.onboarding\.fitVideoSubmitConfirmTitle'\) : T\('pmi\.onboarding\.videoSubmitConfirmTitle'\)\}/);
  assert.match(PORTAL, /\{isFitVideo \? fitN\('pmi\.onboarding\.fitVideoSubmitConfirmBody'\) : T\('pmi\.onboarding\.videoSubmitConfirmBody'\)\}/);
  assert.match(PORTAL, /: isFitVideo \? fitN\('pmi\.onboarding\.fitVideoSubmitFailed'\) : T\('pmi\.onboarding\.videoSubmitFailed'\)\);/);
});

test('#3354: no fit sem agenda do dono, a escolha do ao vivo diz o que fazer', () => {
  assert.match(PORTAL, /: code === 'NO_BOOKING_URL' && isFitVideo \? 'pmi\.onboarding\.fitLiveNoAgenda'\s+: 'pmi\.onboarding\.interviewScheduleUnavailable'/);
});

test('#3354: os textos existem nos três idiomas, com o total onde ele é contado', () => {
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const src = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    for (const k of ['statusFitStage', 'journeyObjectiveDone', 'journeyNowFitSubmitted', 'journeyNowFitLive', 'fitLiveNoAgenda']) {
      assert.match(src, new RegExp(`'pmi\\.onboarding\\.${k}': '[^']+'`), `${lang}: ${k}`);
    }
    assert.match(src, /'pmi\.onboarding\.journeyNowFitVideo': '[^']*\{date\}[^']*'/, `${lang}: journeyNowFitVideo sem prazo`);
    for (const k of ['fitInterviewCtaBody', 'fitVideoSubmitConfirmTitle', 'fitVideoSubmitConfirmBody', 'fitVideoSubmitFailed']) {
      assert.match(src, new RegExp(`'pmi\\.onboarding\\.${k}': '[^'5]*\\{total\\}[^'5]*'`), `${lang}: ${k} sem o total, ou com 5 fixo`);
    }
  }
});
