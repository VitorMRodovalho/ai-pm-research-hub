/**
 * #3474: o que a IA recebe sobre as perguntas de uma vaga de APOIO.
 *
 * O bloco da vaga lista as perguntas do essay_mapping, e o prompt envia uma lista fixa de campos. Quando a pergunta
 * vai e a resposta não, o modelo conclui que a pessoa deixou de responder. Aqui cada pergunta sai com o campo da
 * resposta, ou com o aviso de que a plataforma não importou essa resposta (#2900).
 */

/** Campos que buildUserPrompt envia quando preenchidos (pmi-ai-analyze, pmi-ai-triage e pmi-ai-briefing). */
export const CAMPOS_NO_PROMPT_DE_APOIO: readonly string[] = [
  "chapter_affiliation",
  "certifications",
  "academic_background",
  "motivation_letter",
  "non_pmi_experience",
  "leadership_experience",
  "proposed_theme",
  "reason_for_applying",
  "areas_of_interest",
  "availability_declared",
];

export const AVISO_NAO_IMPORTADA =
  "resposta não importada pela plataforma; não é omissão da pessoa e não conta contra ela";

export function linhaDaPergunta(q: { field?: string; question?: string }): string {
  const enviado = !!q.field && CAMPOS_NO_PROMPT_DE_APOIO.includes(q.field);
  return `- ${q.question} [${enviado ? q.field : AVISO_NAO_IMPORTADA}]`;
}

/** A importação do VEP copia a carta para reason_for_applying (#3066): a cópia não é texto da pessoa. */
export function razaoSemCopiaDaCarta(razao: string | null, carta: string | null): string | null {
  if (!razao) return null;
  return razao.trim() === (carta ?? "").trim() ? null : razao;
}
