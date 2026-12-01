// Aviso do Grupo de Estudos PMI-CPMAI na home, perto da escada (#trail).
// #2738 (GP, 19/10/2026): nasceu como "Em breve" e saiu do ar em 06/11/2026.
// #3091 (GP, 01/12/2026, opção A): volta como "Inscrições abertas", leva à página /grupo-de-estudos-cpmai e some
// no início da 1ª turma, 20/02/2027, à meia-noite de Brasília (UTC−3; o Brasil não tem horário de verão desde
// 2019). Esta é a ÚNICA data do aviso: quem a mudar muda aqui.
// O aviso diz que a inscrição está aberta, então ele só aparece enquanto a página tiver o endereço do Sympla
// (SYMPLA_URL, a única chave de abertura das inscrições). O guard tests/contracts/2738-aviso-grupo-cpmai.test.mjs
// acompanha as duas condições. Só texto: nada do grupo é lido do banco.
import { SYMPLA_URL } from './cpmaiStudyGroupPage.ts';

export const CPMAI_STUDY_GROUP_NOTICE_UNTIL = new Date('2027-02-20T00:00:00-03:00');

export function isCpmaiStudyGroupNoticeVisible(
  now: Date = new Date(),
  enrollmentUrl: string | null = SYMPLA_URL,
): boolean {
  return enrollmentUrl !== null && now.getTime() < CPMAI_STUDY_GROUP_NOTICE_UNTIL.getTime();
}
