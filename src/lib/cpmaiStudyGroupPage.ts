// Página pública /grupo-de-estudos-cpmai (1ª turma do Grupo de Estudos PMI-CPMAI).
// Só conteúdo estático: nada aqui é lido do banco. Os textos moram nos 3 dicionários, sob `cpmaiGroupPage.*`.
//
// SYMPLA_URL é a ÚNICA chave de abertura das inscrições: enquanto for null, a página mostra a data de abertura
// e nenhum botão; quando receber o endereço do evento no Sympla, a página passa a mostrar o botão. Preço e lote
// nunca entram no site: eles ficam no Sympla. O guard tests/contracts/grupo-de-estudos-cpmai-pagina-publica.test.mjs
// acompanha os dois ramos.
export const SYMPLA_URL: string | null = 'https://www.sympla.com.br/evento-online/grupo-de-estudos-pmi-cpmai--1-turma/3661455';

// AIRMEET_URL é a ÚNICA chave do bloco do webinar de apresentação (09/12/2026, 19h30 em Brasília, 40 min):
// enquanto for null, a página não mostra o bloco; com o endereço do evento no Airmeet, mostra até o fim do
// webinar (WEBINAR_ENDS_AT) e some sozinho depois. O guard acompanha os dois lados.
export const AIRMEET_URL: string | null = 'https://pmilatam.airmeet.com/e/91106950-edc8-11f1-a916-2d24bd3f9774';
export const WEBINAR_ENDS_AT = new Date('2026-12-09T20:10:00-03:00');

export function isWebinarBlockVisible(now: Date = new Date()): boolean {
  return AIRMEET_URL !== null && now.getTime() < WEBINAR_ENDS_AT.getTime();
}

/** Perguntas frequentes: cada par (pergunta, resposta) é uma chave faq.qN / faq.aN nos 3 dicionários. */
export const FAQ_ITEMS = ['1', '2', '3', '4', '5', '6'] as const;

/** Etapas oficiais da certificação, na página do PMI. */
export const PMI_CPMAI_STEPS_URL = 'https://www.pmi.org/certifications/ai-project-management-cpmai';

/** Vagas de voluntariado da equipe do grupo, no portal de voluntários do PMI. */
export const VOLUNTEER_OPENINGS: ReadonlyArray<{ labelKey: string; href: string }> = [
  { labelKey: 'cpmaiGroupPage.team.facilitator', href: 'https://volunteer.pmi.org/opportunities/76631' },
  { labelKey: 'cpmaiGroupPage.team.curation', href: 'https://volunteer.pmi.org/opportunities/76663' },
  { labelKey: 'cpmaiGroupPage.team.reviewer', href: 'https://volunteer.pmi.org/opportunities/76662' },
  { labelKey: 'cpmaiGroupPage.team.support', href: 'https://volunteer.pmi.org/opportunities/76664' },
];
