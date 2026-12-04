// Aviso do concurso da nova mascote do Núcleo na home, logo depois do hero.
// O GP pediu em 04/12/2026 um aviso na home durante a campanha. O endereço do formulário foi lido do QR code
// mostrado na Reunião Geral de 03/12/2026.
// As inscrições vão até 15/01/2027, inclusive, em Brasília: o aviso some sozinho à meia-noite de 16/01/2027
// (UTC−3; o Brasil não tem horário de verão desde 2019). Esta é a ÚNICA data do aviso: quem a mudar muda aqui.
// Só texto, sem leitura do banco: o AnnouncementBanner do banco não chega ao visitante anônimo.
// O guard tests/contracts/mascot-contest-notice.test.mjs acompanha a data, o endereço e onde o aviso aparece.

export const MASCOT_CONTEST_URL =
  'https://docs.google.com/forms/d/e/1FAIpQLSdlvpVi6JlBUmVh-hS_5YJ1JrL3ppqRtBXAbcMbBQexn8dFxQ/viewform';

export const MASCOT_CONTEST_NOTICE_UNTIL = new Date('2027-01-16T00:00:00-03:00');

export function isMascotContestNoticeVisible(now: Date = new Date()): boolean {
  return now.getTime() < MASCOT_CONTEST_NOTICE_UNTIL.getTime();
}
