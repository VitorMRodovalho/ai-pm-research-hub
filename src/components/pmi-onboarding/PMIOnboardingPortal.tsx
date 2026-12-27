import { useState, useMemo, useEffect, useCallback } from 'react';
import type { Lang } from '../../i18n/utils';
import { getPMISupabaseClient } from './supabaseClient';
import EnrichmentCard from './EnrichmentCard';
import InterviewTopicsOptIn from './InterviewTopicsOptIn';

interface OnboardingProgressEntry {
  step_key: string;
  status: 'pending' | 'in_progress' | 'completed' | 'skipped';
  completed_at: string | null;
  evidence_url: string | null;
  notes: string | null;
}

interface OnboardingStepDef {
  key: string;
  label?: string;
  description?: string;
  is_required?: boolean;
  type?: string;
}

/**
 * #2273 defeito A — a entrada do CATÁLOGO (`onboarding_steps`), que é onde os rótulos sempre
 * estiveram. O JSONB por ciclo (`cycle.onboarding_steps`) está em 0 e NUNCA teve os passos do
 * catálogo, então todo passo caía no fallback `?? step.step_key` e a pessoa lia
 * `complete_profile`, `volunteer_term`, `first_meeting` em vez de texto humano.
 *
 * As três línguas vêm juntas e quem escolhe é este componente: o banco não conhece o locale do
 * visitante, e um parâmetro de idioma mudaria a assinatura de uma RPC que a página SSR já chama.
 */
interface StepCatalogEntry {
  key: string;
  step_order: number;
  icon: string | null;
  is_required: boolean;
  applies_to_role: string[] | null;
  /** Jornadas fatia B: 'fact' = só um fato fecha a etapa; o portal não oferece o botão. Ausente = clique. */
  closed_by?: 'member' | 'fact';
  label: Partial<Record<Lang, string>>;
  description: Partial<Record<Lang, string>>;
}

/**
 * #2273 defeito B — o que o portal precisa saber para dizer COM QUAL e-mail entrar.
 *
 * `masked_email` é o primário do MEMBRO, mascarado no servidor. Ele importa porque o
 * reconhecimento liga conta nova a membro por esse endereço: quem entra com outro nasce ghost,
 * some do próprio registro, e o suporte vira arqueologia.
 */
/** #3370: membro ativo que se candidata a outra vaga. O consentimento de IA continua por candidatura. */
interface MemberContext {
  is_active_member: boolean;
  prior_consent_at: string | null;
  profile: { linkedin_url: string | null; phone: string | null; credly_url: string | null };
}

interface AccountState {
  member_exists: boolean;
  has_account: boolean;
  masked_email: string | null;
  can_request_setup: boolean;
}

interface VideoScreening {
  pillar: string;
  question_index: number;
  status: 'pending_upload' | 'uploaded' | 'transcribing' | 'transcribed' | 'failed' | 'opted_out';
  uploaded_at: string | null;
}

interface ConsumePayload {
  source_type: 'pmi_application';
  scopes: string[];
  application: {
    id: string;
    applicant_name: string;
    email: string;
    phone: string | null;
    linkedin_url: string | null;
    credly_url: string | null;
    role_applied: string;
    cycle_id: string;
    has_consent: boolean;
    has_revoked: boolean;
    has_voice_biometric_consent?: boolean;
    has_voice_biometric_revoked?: boolean;
    status: string;
    /** Vídeo no lugar da entrevista (fatia 3). Ausentes no payload de antes da migration. */
    interview_format?: 'live' | 'video';
    video_due_at?: string | null;
    video_submitted_at?: string | null;
    /** #2179: por que o ao vivo não pode ser escolhido agora. Nulo ou ausente: pode. */
    live_choice_block?: 'GATE_REFUSED' | 'NO_BOOKING_URL' | null;
  };
  cycle: {
    id: string;
    cycle_code: string;
    title: string;
    phase: string;
    onboarding_steps: OnboardingStepDef[];
  };
  /** #2273 — ADITIVO. Ausente no payload de antes da migration, daí o opcional. */
  step_catalog?: StepCatalogEntry[];
  /** #2393 A2 — ADITIVO: a vaga da candidatura (ausente no payload de antes da M1, daí o opcional). */
  opening?: {
    opportunity_id: string;
    title: string | null;
    start_date: string | null;
    end_date: string | null;
    evaluation_track: 'general' | 'line_pilot' | string | null;
    video_invite_by: string | null;
    /** A data do resultado, que o servidor conta da emissão do token (_prazo_do_resultado_do_piloto). */
    result_by?: string | null;
  } | null;
  account_state?: AccountState;
  /** #3370 — ADITIVO: presente só quando a candidatura é de membro ativo. */
  member_context?: MemberContext | null;
  onboarding_progress: OnboardingProgressEntry[];
  video_screenings?: VideoScreening[];
  // #3301 fatia 2: perguntas do fit em vídeo da vaga de linha; vazio fora do piloto convidado.
  fit_questions?: Array<{ index: number; key: string; label: string | null; question: string }>;
  token_metadata: {
    access_count: number;
    expires_at: string;
    first_access: boolean;
  };
}

type I18nBundle = Record<string, string>;

interface Props {
  token: string;
  initialPayload: ConsumePayload | null;
  i18n: I18nBundle;
  lang: Lang;
  supabaseUrl: string;
  supabaseAnonKey: string;
}

const PILLARS: Array<{ key: VideoScreening['pillar']; questionIndex: number }> = [
  { key: 'background', questionIndex: 1 },
  { key: 'communication', questionIndex: 2 },
  { key: 'proactivity', questionIndex: 3 },
  { key: 'teamwork', questionIndex: 4 },
  { key: 'culture_alignment', questionIndex: 5 },
];

// #2948: o servidor só emite o link de agendamento nestes status: fora deles,
// request_interview_booking_link_via_token devolve NOT_IN_INTERVIEW_STAGE. O botão segue a mesma
// lista, lida do status que o servidor devolveu, nunca de um status montado no cliente.
const INTERVIEW_BOOKING_STATUSES = ['interview_pending', 'interview_scheduled', 'interview_noshow'];
// #2948: antes da avaliação objetiva, a escolha pela entrevista fica registrada e não promove a
// candidatura (#2004). O convite com o link vai por e-mail se ela passar no corte
// (notify_selection_cutoff_approved). objective_cutoff fica fora: é status final.
const BEFORE_OBJECTIVE_STATUSES = ['submitted', 'screening', 'objective_eval'];

// #1595 — o literal do Google saiu daqui. Este era o quarto caminho do link cru, e o único do lado
// do CANDIDATO: quem clicava não passava por gate, não entrava no rodízio do LRD e não deixava linha
// em selection_dispatch_url_log. O destino agora vem de request_interview_booking_link_via_token,
// que emite o token governado sob posse do token de onboarding.

// Issue #331: voice biometric destacado consent (LGPD Art. 11 §I).
// Version pins the destacado label text; bump if you ever edit voiceConsentBody.
const VOICE_CONSENT_VERSION = 'v1';

// #1666: AI analysis consent carried NO evidence of what the candidate actually read — only a
// timestamp. The gap became concrete when #1642 rewrote `consentBody` in all 3 languages: the 56
// people who had already consented agreed to wording that no longer exists, unrecoverably.
//
// `v2` IS the post-#1642 wording. `v1` is the previous one, and it is deliberately NOT
// reconstructible: hashing today's text and calling it v1 would assert something false about what
// those people saw.
//
// ⚠️ BUMP THIS whenever `pmi.onboarding.consentBody` changes. The hash below pins the exact string
// shown, so an edited text under an unchanged version silently breaks the correspondence the
// version is supposed to guarantee (LGPD art. 8º, §2º — the burden of proof is the controller's).
// v3 (#1665): acrescenta que os provedores estão nos EUA. Não é cosmético — o art. 33, VIII exige
// consentimento específico e destacado COM informação prévia sobre o caráter internacional da
// operação, e é esse o inciso que a política passou a invocar para as transferências de IA. Sem a
// frase, a base legal declarada não se sustentaria.
//
// v2 existiu como texto exibido por algumas horas e NUNCA foi registrado contra nenhum aceite (a
// captura de evidência ainda não estava no ar). Mesmo assim ganha número próprio: reaproveitar
// 'v2' para duas redações diferentes é exatamente a ambiguidade que a versão existe para eliminar.
const AI_CONSENT_VERSION = 'v3';

async function sha256Hex(text: string): Promise<string> {
  const buf = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export default function PMIOnboardingPortal({
  token, initialPayload, i18n, lang, supabaseUrl, supabaseAnonKey
}: Props) {
  const [payload, setPayload] = useState<ConsumePayload | null>(initialPayload);
  const [busyConsent, setBusyConsent] = useState(false);
  const [consentConfirmed, setConsentConfirmed] = useState(false);  // #2393 A2 (C6)
  const [busyVoiceConsent, setBusyVoiceConsent] = useState(false);
  const [busyStep, setBusyStep] = useState<string | null>(null);
  const [busyVideo, setBusyVideo] = useState<string | null>(null);
  const [uploadState, setUploadState] = useState<Record<string, { progress: number; status: 'uploading' | 'finalizing' | 'error'; error?: string }>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [collapsedPillar, setCollapsedPillar] = useState<Record<string, boolean>>({});
  const [replaceConfirmPillar, setReplaceConfirmPillar] = useState<string | null>(null);
  const [optInterviewConfirm, setOptInterviewConfirm] = useState(false);
  const [optInterviewBusy, setOptInterviewBusy] = useState(false);
  const [revertInterviewConfirm, setRevertInterviewConfirm] = useState(false);
  const [revertInterviewBusy, setRevertInterviewBusy] = useState(false);
  const [submitVideoConfirm, setSubmitVideoConfirm] = useState(false);
  const [submitVideoBusy, setSubmitVideoBusy] = useState(false);
  // #3370: membro ativo chega com o perfil do cadastro; o da candidatura, quando existe, vem primeiro.
  const memberProfile = initialPayload?.member_context?.profile;
  const [profileLinkedin, setProfileLinkedin] = useState(initialPayload?.application?.linkedin_url ?? memberProfile?.linkedin_url ?? '');
  const [profileCredly, setProfileCredly] = useState(initialPayload?.application?.credly_url ?? memberProfile?.credly_url ?? '');
  const [profilePhone, setProfilePhone] = useState(initialPayload?.application?.phone ?? memberProfile?.phone ?? '');
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileSavedAt, setProfileSavedAt] = useState<number | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [enrichmentStatus, setEnrichmentStatus] = useState<any | null>(null);
  // #1595 — link governado de agendamento, emitido sob demanda (um clique = um despacho auditado).
  // #2273 defeito B — a segunda via de acesso (o link por e-mail). O caminho primário é o OAuth
  // logo acima dela, que é como 88% das contas nascem.
  const [accessBusy, setAccessBusy] = useState(false);
  const [accessState, setAccessState] = useState<string | null>(null);
  const [bookingUrl, setBookingUrl] = useState<string | null>(null);
  const [bookingBusy, setBookingBusy] = useState(false);
  const [bookingError, setBookingError] = useState<string | null>(null);

  const sb = useMemo(() => getPMISupabaseClient(supabaseUrl, supabaseAnonKey), [supabaseUrl, supabaseAnonKey]);

  const loadEnrichmentStatus = useCallback(async () => {
    if (!sb || !token) return;
    try {
      const { data, error } = await sb.rpc('get_application_enrichment_status', { p_token: token });
      if (error) {
        // Token may not have profile_completion scope yet (pre-portal-active gate); silently ignore
        return;
      }
      setEnrichmentStatus(data);
    } catch { /* swallow */ }
  }, [sb, token]);

  useEffect(() => {
    loadEnrichmentStatus();
  }, [loadEnrichmentStatus, payload?.application?.has_consent]);
  const T = (k: string) => i18n[k] ?? k;

  // #1595 — pede o link governado. NÃO roda no mount de propósito: cada chamada emite um token e
  // grava uma linha de despacho (é o que devolve o reagendamento ao LRD e ao log), então tem de ser
  // ato explícito do candidato, não efeito colateral de renderizar a página.
  const requestBookingLink = async () => {
    if (!sb || !token || bookingBusy) return;
    setBookingBusy(true);
    setBookingError(null);
    // Aba aberta ANTES do await: um window.open depois da resposta assíncrona é bloqueado como
    // popup. Se o navegador recusar mesmo assim, o link vira âncora visível abaixo do botão.
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    try {
      const { data, error } = await sb.rpc('request_interview_booking_link_via_token', { p_token: token });
      if (error) throw error;
      // #2948: fora do estágio de entrevista não é falha: a tela estava com um status velho. Ela
      // passa a usar o status que o servidor devolveu, e o bloco mostra o texto da escolha registrada.
      // Sem o status na resposta, segue para a mensagem de erro abaixo.
      const serverStatus = (data as any)?.application_status;
      if ((data as any)?.failure_code === 'NOT_IN_INTERVIEW_STAGE' && payload && typeof serverStatus === 'string') {
        tab?.close();
        setPayload({ ...payload, application: { ...payload.application, status: serverStatus } });
        return;
      }
      const url = (data as any)?.success === true ? (data as any)?.booking_url : null;
      if (!url) {
        tab?.close();
        setBookingError(T('pmi.onboarding.interviewScheduleUnavailable'));
        return;
      }
      setBookingUrl(url);
      if (tab) tab.location.href = url;
    } catch {
      tab?.close();
      setBookingError(T('pmi.onboarding.interviewScheduleUnavailable'));
    } finally {
      setBookingBusy(false);
    }
  };

  if (!payload) {
    return (
      <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-6">
        <p>{T('pmi.onboarding.loading')}</p>
      </div>
    );
  }

  const { application: app, cycle, onboarding_progress: progress, token_metadata } = payload;
  // #2273 — ausente enquanto o payload vier da RPC anterior à migration; o bloco inteiro degrada
  // para o link de sempre em vez de quebrar.
  const accountState = payload.account_state ?? null;
  // #3370: membro ativo candidato a outra vaga. Fora da aprovação, o portal não o trata como recém-chegado.
  const memberContext = payload.member_context ?? null;
  const isActiveMember = Boolean(memberContext?.is_active_member);
  // Vídeo no lugar da entrevista (fatia 3): vaga em vídeo com convite (há prazo).
  const isVideoFormat = app.interview_format === 'video' && Boolean(app.video_due_at);
  // #3399: a recusa do vídeo na inscrição é de outra pergunta, feita antes do convite. Para quem foi convidado, ela não
  // conta: contava como "entrevista selecionada" e escondia a gravação. O "prefiro ao vivo" de hoje não passa por aqui.
  const videoScreenings = (payload.video_screenings ?? []).filter(v => !isVideoFormat || v.status !== 'opted_out');
  const isInterviewMode = videoScreenings.length >= 5 && videoScreenings.every(v => v.status === 'opted_out');
  // #2948: as duas vêm de app.status, que é o do payload do servidor ou o que uma RPC devolveu.
  const canBookInterview = INTERVIEW_BOOKING_STATUSES.includes(app.status);
  const awaitingObjective = BEFORE_OBJECTIVE_STATUSES.includes(app.status);
  const hasVoiceConsent = Boolean(app.has_voice_biometric_consent && !app.has_voice_biometric_revoked);
  // #2393 (ADR-0134, D4): o token de candidatura de vaga piloto da linha sai sem 'video_screening' (trigger no
  // banco). Sem o escopo o servidor recusa gravar e recusar vídeo, então o consentimento de voz e a seção de vídeo
  // e entrevista dão lugar a um aviso neutro.
  const hasVideoScope = (payload.scopes ?? []).includes('video_screening');
  // #2393 A2 (ADR-0134): a candidatura de vaga piloto da linha vê a jornada da vaga, com o período no lugar do ciclo
  // (D27) e a data prometida do convite do vídeo (N1). Sem 'opening' no payload, o portal fica como era.
  const opening = payload.opening ?? null;
  const isLinePilot = opening?.evaluation_track === 'line_pilot';
  // Renovacao 2027 (item interno 66): com a vaga e o periodo no payload, o topo mostra a VAGA, nao o titulo da
  // pasta interna de selecao. As vagas de 2027 entram na pasta "Ciclo 4 — 2026/2" ate a pasta de 2027 existir.
  const hasOpeningPeriod = Boolean(opening?.start_date && opening?.end_date);
  const isApprovedApp = payload.application?.status === 'approved';
  const openingName = (opening?.title ?? '').split(/\s+-\s+Núcleo\b/)[0].trim();
  const fmtData = (iso: string | null | undefined): string => {
    if (!iso) return '';
    const d = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T12:00:00`) : new Date(iso);
    return d.toLocaleDateString(lang === 'en-US' ? 'en-US' : lang === 'es-LATAM' ? 'es' : 'pt-BR', { timeZone: 'America/Sao_Paulo' });
  };
  const statusHumano = i18n[`meStatus.statusBadge.${app?.status}`] ?? app?.status;  // #2393 A2 (C10)
  const mailto = (assunto: string) => `mailto:nucleoia@pmigo.org.br?subject=${encodeURIComponent(assunto)}`;
  const videosUploadedCount = videoScreenings.filter(v => ['uploaded','transcribing','transcribed'].includes(v.status)).length;
  // Vídeo no lugar da entrevista (fatia 3). Na vaga em vídeo, convidada (há prazo), a entrega é por botão e o
  // "prefiro ao vivo" troca a trilha por RPC própria, que já devolve o link de agenda. Depois da entrega, ou depois
  // de escolher o ao vivo, os pilares saem da tela.
  const videoSubmitted = isVideoFormat && Boolean(app.video_submitted_at);
  const liveChosenAfterVideoInvite = app.interview_format === 'live' && Boolean(app.video_due_at);
  const videoTrailOpen = !videoSubmitted && !liveChosenAfterVideoInvite;

  const expiresAtDate = new Date(token_metadata.expires_at);
  const daysLeft = Math.max(0, Math.floor((expiresAtDate.getTime() - Date.now()) / 86400000));

  /**
   * #2273 defeito A — o rótulo de um passo, resolvido na ordem que reflete quem é a fonte de
   * verdade: CATÁLOGO primeiro, JSONB do ciclo como herança, e a chave crua só como último
   * recurso visível.
   *
   * A ordem importa. Antes, o JSONB era a única fonte consultada, e ele está vazio — o resultado
   * era a chave crua em 100% dos passos. O catálogo tem as 11 linhas com label e descrição nas
   * três línguas; ele sempre teve.
   *
   * O JSONB continua como segundo lugar de propósito: um ciclo que um dia carregue rótulo
   * próprio segue sendo respeitado, e nada do que já existe é descartado por esta mudança.
   */
  const stepCatalog = useMemo(() => {
    const m = new Map<string, StepCatalogEntry>();
    for (const e of payload.step_catalog ?? []) m.set(e.key, e);
    return m;
  }, [payload.step_catalog]);

  const stepText = (stepKey: string): { label: string; desc?: string } => {
    const fromCatalog = stepCatalog.get(stepKey);
    if (fromCatalog) {
      // pt-BR é o fallback de idioma porque é a língua em que o catálogo está integralmente
      // preenchido; um locale sem tradução mostra texto humano, nunca a chave.
      const label = fromCatalog.label?.[lang] ?? fromCatalog.label?.['pt-BR'];
      const desc = fromCatalog.description?.[lang] ?? fromCatalog.description?.['pt-BR'];
      if (label) return { label: fromCatalog.icon ? `${fromCatalog.icon} ${label}` : label, desc: desc ?? undefined };
    }
    const fromCycle = cycle.onboarding_steps?.find(s => s.key === stepKey) ?? null;
    if (fromCycle?.label) return { label: fromCycle.label, desc: fromCycle.description };
    return { label: stepKey };
  };

  /**
   * #2273 defeito B — abre o login SEM tirar a pessoa do portal.
   *
   * O `AuthModal` vive no `BaseLayout` e escuta `document` + `'open-auth'`. A identidade do evento
   * é exatamente essa, e não outra: a #1997 mediu um botão que despachava `'open-auth-modal'` em
   * `window` e não abria nada — e era o botão de `/workspace`, que é para onde `/onboarding`
   * redireciona, o endereço que os e-mails de aprovação mandam abrir.
   */
  const openLogin = () => {
    document.dispatchEvent(new CustomEvent('open-auth'));
  };

  /**
   * A segunda via: pede ao servidor um link de acesso. Nenhum e-mail sai daqui — quem escolhe o
   * destinatário é a RPC, lendo o primário do MEMBRO. Se o cliente pudesse informar o endereço, a
   * pessoa poderia criar o acesso num e-mail que o reconhecimento não conhece e entrar como ghost.
   */
  const handleRequestAccess = async () => {
    setAccessBusy(true);
    setAccessState(null);
    try {
      const { data, error } = await sb.rpc('request_portal_account_setup', { p_token: token });
      if (error) throw new Error(error.message);
      // #3148: sem estado, o cliente não sabe se o pedido foi aceito; não presume que o link saiu
      setAccessState((data as any)?.state ?? 'error');
    } catch (e: any) {
      setAccessState('error');
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setAccessBusy(false);
    }
  };

  const roleLabel = (() => {
    // Com vaga no payload, o papel e a vaga: o sync grava role_applied='researcher' para toda vaga geral, e o
    // portal dizia "Pesquisador" a quem se candidatou a curadoria ou publicacoes (relato de 12/12).
    if (openingName) return openingName;
    const map: Record<string, string> = {
      researcher: lang === 'en-US' ? 'Researcher' : lang === 'es-LATAM' ? 'Investigador' : 'Pesquisador',
      leader: lang === 'en-US' ? 'Tribe Leader' : lang === 'es-LATAM' ? 'Líder de Tribu' : 'Líder de Tribo',
      manager: lang === 'en-US' ? 'Project Manager' : lang === 'es-LATAM' ? 'Gerente de Proyecto' : 'Gerente de Projeto',
      both: lang === 'en-US' ? 'Researcher / Leader' : lang === 'es-LATAM' ? 'Investigador / Líder' : 'Pesquisador / Líder',
    };
    return map[app.role_applied] ?? app.role_applied;
  })();

  const pillarLabel = (key: string): string => {
    const pt: Record<string, string> = {
      background: 'Background', communication: 'Comunicação', proactivity: 'Proatividade',
      teamwork: 'Trabalho em equipe', culture_alignment: 'Alinhamento cultural'
    };
    const en: Record<string, string> = {
      background: 'Background', communication: 'Communication', proactivity: 'Proactivity',
      teamwork: 'Teamwork', culture_alignment: 'Culture alignment'
    };
    const es: Record<string, string> = {
      background: 'Background', communication: 'Comunicación', proactivity: 'Proactividad',
      teamwork: 'Trabajo en equipo', culture_alignment: 'Alineación cultural'
    };
    const map = lang === 'en-US' ? en : lang === 'es-LATAM' ? es : pt;
    return map[key] ?? key;
  };

  const pillarQuestionFallback = (key: string): string => {
    const pt: Record<string, string> = {
      background: 'Conte sua trajetória profissional e formação relacionadas a Gerenciamento de Projetos e Inteligência Artificial.',
      communication: 'Descreva uma situação onde sua comunicação fez diferença num projeto.',
      proactivity: 'Conte um exemplo de iniciativa sua que gerou impacto em um time ou organização.',
      teamwork: 'Descreva uma colaboração em time que você considera bem-sucedida e por quê.',
      culture_alignment: 'Por que o Núcleo IA & GP? O que te atrai dessa proposta?'
    };
    const en: Record<string, string> = {
      background: 'Tell us about your professional and academic background in Project Management and AI.',
      communication: 'Describe a situation where your communication made a difference in a project.',
      proactivity: 'Share an example of your initiative that generated impact in a team or organization.',
      teamwork: 'Describe a teamwork experience you consider successful and why.',
      culture_alignment: 'Why Núcleo IA & GP? What attracts you to this initiative?'
    };
    const es: Record<string, string> = {
      background: 'Cuéntanos sobre tu trayectoria profesional y formación en Gestión de Proyectos e IA.',
      communication: 'Describa una situación donde su comunicación marcó la diferencia en un proyecto.',
      proactivity: 'Comparta un ejemplo de su iniciativa que generó impacto en un equipo u organización.',
      teamwork: 'Describa una colaboración en equipo que considere exitosa y por qué.',
      culture_alignment: '¿Por qué Núcleo IA & GP? ¿Qué le atrae de esta propuesta?'
    };
    const map = lang === 'en-US' ? en : lang === 'es-LATAM' ? es : pt;
    return map[key] ?? '';
  };

  const handleConsentToggle = async (grant: boolean) => {
    setBusyConsent(true);
    setErrorMsg(null);
    try {
      // #1666: ao CONCEDER, envia a prova do texto exibido (mesma forma do consentimento de voz).
      // Ao revogar não há texto a provar — o que se registra é o ato, e a RPC fecha a linha do
      // ledger. `p_evidence` já existia na assinatura, então isto não muda contrato nenhum.
      const args: Record<string, unknown> = { p_token: token, p_consent_type: 'ai_analysis' };
      if (grant) {
        args.p_evidence = {
          version: AI_CONSENT_VERSION,
          lang,
          label_text_hash: await sha256Hex(T('pmi.onboarding.consentBody')),
        };
      }
      const fnName = grant ? 'give_consent_via_token' : 'revoke_consent_via_token';
      const { error } = await sb.rpc(fnName, args);
      if (error) throw new Error(error.message);
      setPayload({
        ...payload,
        application: { ...app, has_consent: grant, has_revoked: !grant }
      });
      setConsentConfirmed(true);  // #2393 A2 (C6): a pessoa vê que a escolha ficou registrada e o que vem a seguir
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setBusyConsent(false);
    }
  };

  const handleVoiceConsentToggle = async (grant: boolean) => {
    setBusyVoiceConsent(true);
    setErrorMsg(null);
    try {
      if (grant) {
        const labelText = T('pmi.onboarding.voiceConsentBody');
        const labelHash = await sha256Hex(labelText);
        const evidence = {
          version: VOICE_CONSENT_VERSION,
          lang,
          label_text_hash: labelHash,
        };
        const { error } = await sb.rpc('give_consent_via_token', {
          p_token: token,
          p_consent_type: 'voice_biometric',
          p_evidence: evidence,
        });
        if (error) throw new Error(error.message);
        setPayload({
          ...payload,
          application: {
            ...app,
            has_voice_biometric_consent: true,
            has_voice_biometric_revoked: false,
          },
        });
      } else {
        const { error } = await sb.rpc('revoke_consent_via_token', {
          p_token: token,
          p_consent_type: 'voice_biometric',
        });
        if (error) throw new Error(error.message);
        setPayload({
          ...payload,
          application: {
            ...app,
            has_voice_biometric_consent: false,
            has_voice_biometric_revoked: true,
          },
        });
      }
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setBusyVoiceConsent(false);
    }
  };

  const handleProfileSave = async () => {
    setProfileBusy(true);
    setProfileError(null);
    setProfileSavedAt(null);
    try {
      const { error } = await sb.rpc('update_application_profile_via_token', {
        p_token: token,
        p_linkedin_url: profileLinkedin.trim() || null,
        p_credly_url: profileCredly.trim() || null,
        p_phone: profilePhone.trim() || null,
      });
      if (error) throw new Error(error.message);
      setPayload({
        ...payload,
        application: {
          ...app,
          linkedin_url: profileLinkedin.trim() || app.linkedin_url,
          credly_url: profileCredly.trim() || app.credly_url,
          phone: profilePhone.trim() || app.phone,
        },
      });
      setProfileSavedAt(Date.now());
    } catch (e: any) {
      setProfileError(e?.message ?? String(e));
    } finally {
      setProfileBusy(false);
    }
  };

  const handleStepUpdate = async (stepKey: string, newStatus: 'completed' | 'in_progress') => {
    setBusyStep(stepKey);
    setErrorMsg(null);
    try {
      const { error } = await sb.rpc('update_pmi_onboarding_step', {
        p_token: token,
        p_step_key: stepKey,
        p_status: newStatus,
        p_evidence_url: null,
      });
      if (error) throw new Error(error.message);
      setPayload({
        ...payload,
        onboarding_progress: progress.map(p =>
          p.step_key === stepKey
            ? { ...p, status: newStatus, completed_at: newStatus === 'completed' ? new Date().toISOString() : null }
            : p
        )
      });
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setBusyStep(null);
    }
  };

  // #3301 fatia 2: cada vídeo é uma VAGA (pilar + pergunta). Nos pilares gerais há uma por pilar; no fit da vaga de
  // linha há uma por pergunta da rubrica, todas no pilar 'fit'. O estado da tela é guardado pela chave da vaga.
  type VideoItem = { key: string; pillar: string; questionIndex: number; label: string; question: string };
  const fitQuestions = payload.fit_questions ?? [];
  const isFitVideo = isLinePilot && fitQuestions.length > 0;
  const videoItems: VideoItem[] = isFitVideo
    ? fitQuestions.map(q => ({ key: `fit:${q.index}`, pillar: 'fit', questionIndex: q.index, label: q.label || q.key, question: q.question }))
    : PILLARS.map(p => ({ key: p.key, pillar: p.key, questionIndex: p.questionIndex, label: pillarLabel(p.key), question: pillarQuestionFallback(p.key) }));
  const isSlot = (v: VideoScreening, pillar: string, questionIndex: number) =>
    v.pillar === pillar && (pillar !== 'fit' || v.question_index === questionIndex);
  const videosRequired = videoItems.length;
  // #3354: a candidatura do piloto convidada ao fit em vídeo (ou que trocou o vídeo pelo ao vivo) está na etapa de
  // fit; o status cru ("Inscrita") e a jornada do começo do processo contradiziam o convite que ela recebeu.
  const isFitStage = isLinePilot && (isFitVideo || liveChosenAfterVideoInvite);
  const fitN = (k: string) => T(k).replace(/\{total\}/g, String(videosRequired));
  const videosDone = videoItems.filter(it => {
    const e = videoScreenings.find(v => isSlot(v, it.pillar, it.questionIndex));
    return !!e && ['uploaded', 'transcribing', 'transcribed'].includes(e.status);
  }).length;

  const handleVideoOptOut = async (pillar: string, questionIndex: number) => {
    setBusyVideo(pillar);
    setErrorMsg(null);
    try {
      const { error } = await sb.rpc('register_video_screening', {
        p_token: token,
        p_pillar: pillar,
        p_question_index: questionIndex,
        p_question_text: pillarQuestionFallback(pillar),
        p_storage_provider: 'opted_out',
      });
      if (error) throw new Error(error.message);
      const newScreening: VideoScreening = {
        pillar, question_index: questionIndex,
        status: 'opted_out', uploaded_at: null
      };
      setPayload({
        ...payload,
        video_screenings: [...videoScreenings.filter(v => v.pillar !== pillar), newScreening]
      });
      setCollapsedPillar(s => ({ ...s, [pillar]: true }));
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setBusyVideo(null);
    }
  };

  // Vídeo no lugar da entrevista (fatia 3, D2): na vaga em vídeo, o ao vivo sai sem justificar, com o link de
  // agenda na tela e por e-mail. Aba aberta antes do await pelo mesmo motivo de requestBookingLink.
  // #2179: o mesmo texto antes do clique (payload) e na recusa da RPC. O servidor devolve só um código estável.
  const liveRefusalText = (code: string | null | undefined): string => T(
    code === 'GATE_REFUSED' ? 'pmi.onboarding.liveChooseGateRefused'
      : code === 'ALREADY_SUBMITTED' ? 'pmi.onboarding.liveChooseAlreadySubmitted'
      : code === 'NO_BOOKING_URL' && isFitVideo ? 'pmi.onboarding.fitLiveNoAgenda'
      : 'pmi.onboarding.interviewScheduleUnavailable'
  );
  const liveChoiceBlock = isVideoFormat ? (app.live_choice_block ?? null) : null;

  const handleChooseLive = async () => {
    setOptInterviewBusy(true);
    setErrorMsg(null);
    setBookingError(null);
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    try {
      const { data, error } = await sb.rpc('choose_live_interview_via_token', { p_token: token });
      if (error) throw new Error(error.message);
      const url = (data as any)?.success === true ? (data as any)?.booking_url : null;
      if (!url) {
        tab?.close();
        setBookingError(liveRefusalText((data as any)?.failure_code));
        setOptInterviewConfirm(false);
        return;
      }
      setBookingUrl(url);
      if (tab) tab.location.href = url;
      setPayload({ ...payload, application: { ...app, interview_format: 'live' } });
      setOptInterviewConfirm(false);
    } catch (e: any) {
      tab?.close();
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setOptInterviewBusy(false);
    }
  };

  const handleSubmitVideoAnswers = async () => {
    setSubmitVideoBusy(true);
    setErrorMsg(null);
    try {
      const { data, error } = await sb.rpc('submit_video_answers_via_token', { p_token: token });
      if (error) throw new Error(error.message);
      if ((data as any)?.success !== true) {
        const code = (data as any)?.failure_code;
        setErrorMsg(code === 'DUE_DATE_PASSED' ? T('pmi.onboarding.videoSubmitDuePassed') : isFitVideo ? fitN('pmi.onboarding.fitVideoSubmitFailed') : T('pmi.onboarding.videoSubmitFailed'));
        setSubmitVideoConfirm(false);
        return;
      }
      setPayload({ ...payload, application: { ...app, video_submitted_at: new Date().toISOString() } });
      setSubmitVideoConfirm(false);
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setSubmitVideoBusy(false);
    }
  };

  const handleOptInterviewAll = async () => {
    if (isVideoFormat) return handleChooseLive();
    setOptInterviewBusy(true);
    setErrorMsg(null);
    try {
      const { data, error } = await sb.rpc('opt_out_all_pillars', { p_token: token });
      if (error) throw new Error(error.message);
      const optedScreenings: VideoScreening[] = PILLARS.map(p => ({
        pillar: p.key,
        question_index: p.questionIndex,
        status: 'opted_out',
        uploaded_at: null,
      }));
      // #2948: o opt-out não promove a candidatura (#2004). O status que vale é o que o servidor
      // devolve em app_status_after; a tela não inventa um.
      const statusAfter = (data as any)?.app_status_after;
      setPayload({
        ...payload,
        video_screenings: optedScreenings,
        application: { ...app, status: typeof statusAfter === 'string' ? statusAfter : app.status },
      });
      setBookingUrl(null);
      setBookingError(null);
      setUploadState({});
      setCollapsedPillar({});
      setOptInterviewConfirm(false);
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setOptInterviewBusy(false);
    }
  };

  const handleRevertInterview = async () => {
    setRevertInterviewBusy(true);
    setErrorMsg(null);
    try {
      const { data, error } = await sb.rpc('revert_interview_optout', { p_token: token });
      if (error) throw new Error(error.message);
      // #2948: mesma regra do opt-out: o status vem de app_status_after, não de uma cópia no cliente
      // da regra do servidor.
      const statusAfter = (data as any)?.app_status_after;
      setPayload({
        ...payload,
        video_screenings: [],
        application: { ...app, status: typeof statusAfter === 'string' ? statusAfter : app.status },
      });
      setBookingUrl(null);
      setBookingError(null);
      setRevertInterviewConfirm(false);
      setCollapsedPillar({});
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setRevertInterviewBusy(false);
    }
  };

  const handleReplaceVideo = (key: string) => {
    const item = videoItems.find(it => it.key === key);
    setReplaceConfirmPillar(null);
    setUploadState(s => {
      const next = { ...s };
      delete next[key];
      return next;
    });
    setPayload({
      ...payload,
      video_screenings: item ? videoScreenings.filter(v => !isSlot(v, item.pillar, item.questionIndex)) : videoScreenings,
    });
    setCollapsedPillar(s => ({ ...s, [key]: false }));
  };

  const handleVideoUpload = async (key: string, pillar: string, questionIndex: number, questionText: string, file: File) => {
    setUploadState(s => ({ ...s, [key]: { progress: 0, status: 'uploading' } }));

    try {
      // Client-side validation
      if (!file.type.startsWith('video/')) {
        throw new Error(T('pmi.onboarding.videoErrorMime'));
      }
      const MAX_SIZE = 500 * 1024 * 1024;
      if (file.size > MAX_SIZE) {
        throw new Error(T('pmi.onboarding.videoErrorSize'));
      }

      // 1. Init: get Drive resumable upload URL
      const initRes = await sb.functions.invoke('pmi-video-init-upload', {
        body: {
          token,
          pillar,
          question_index: questionIndex,
          filename: file.name,
          size_bytes: file.size,
          mime_type: file.type,
        },
      });
      if (initRes.error) throw new Error(`init: ${initRes.error.message ?? initRes.error}`);
      const init = initRes.data as { upload_url: string; final_filename: string; folder_id: string };
      if (!init?.upload_url) throw new Error('init: no upload_url returned');

      // 2. Upload chunks directly to Drive resumable URL
      const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB
      let offset = 0;
      let driveFile: any = null;
      while (offset < file.size) {
        const end = Math.min(offset + CHUNK_SIZE, file.size);
        const chunk = file.slice(offset, end);
        const res = await fetch(init.upload_url, {
          method: 'PUT',
          headers: {
            'Content-Range': `bytes ${offset}-${end - 1}/${file.size}`,
          },
          body: chunk,
        });

        if (res.status === 200 || res.status === 201) {
          driveFile = await res.json();
          setUploadState(s => ({ ...s, [key]: { progress: 100, status: 'finalizing' } }));
          break;
        } else if (res.status === 308) {
          const range = res.headers.get('Range');
          if (range) {
            const m = range.match(/bytes=\d+-(\d+)/);
            offset = m ? parseInt(m[1]!, 10) + 1 : end;
          } else {
            offset = end;
          }
          const pct = Math.floor((offset / file.size) * 100);
          setUploadState(s => ({ ...s, [key]: { progress: pct, status: 'uploading' } }));
        } else {
          const errBody = await res.text().catch(() => '');
          throw new Error(`Drive upload ${res.status}: ${errBody.slice(0, 200)}`);
        }
      }

      if (!driveFile?.id) throw new Error('Drive did not return a file id');

      // 3. Finalize: register_video_screening
      const finalizeRes = await sb.functions.invoke('pmi-video-finalize-upload', {
        body: {
          token,
          pillar,
          question_index: questionIndex,
          question_text: questionText,
          drive_file_id: driveFile.id,
          drive_file_name: init.final_filename,
          drive_folder_id: init.folder_id,
        },
      });
      if (finalizeRes.error) throw new Error(`finalize: ${finalizeRes.error.message ?? finalizeRes.error}`);

      // Optimistic UI update
      const newScreening: VideoScreening = {
        pillar, question_index: questionIndex,
        status: 'uploaded', uploaded_at: new Date().toISOString()
      };
      setPayload({
        ...payload,
        video_screenings: [...videoScreenings.filter(v => !isSlot(v, pillar, questionIndex)), newScreening]
      });
      setUploadState(s => {
        const next = { ...s };
        delete next[key];
        return next;
      });
      setCollapsedPillar(s => ({ ...s, [key]: true }));
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      setUploadState(s => ({ ...s, [key]: { progress: 0, status: 'error', error: msg } }));
    }
  };

  const togglePillarCollapse = (pillar: string) => {
    setCollapsedPillar(s => ({ ...s, [pillar]: !s[pillar] }));
  };

  const completedCount = progress.filter(p => p.status === 'completed' || p.status === 'skipped').length;
  const totalCount = progress.length;
  const completionPct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

  const isInPreOnboarding = ['submitted', 'screening', 'objective_eval', 'objective_cutoff', 'interview_pending', 'interview_scheduled', 'interview_done', 'final_eval'].includes(app.status);
  const isApproved = app.status === 'approved';
  const isRenewal = isApproved && Boolean(accountState?.member_exists && accountState?.has_account);

  return (
    <div className="space-y-6">
      <div className="bg-gradient-to-br from-blue-50 to-indigo-50 border border-blue-200 rounded-xl p-6">
        <h1 className="text-2xl md:text-3xl font-bold text-gray-900 mb-2">
          {T('pmi.onboarding.greeting').replace('{name}', app.applicant_name.split(/\s+/)[0] ?? '')}
        </h1>
        <p className="text-gray-700">
          {/* O texto do topo segue o status: candidatura aprovada nao diz "em avaliacao". */}
          {(isApprovedApp
            ? (hasOpeningPeriod ? T('pmi.onboarding.introApprovedOpening') : T('pmi.onboarding.introApproved'))
            : (hasOpeningPeriod ? T('pmi.onboarding.introPilot') : T('pmi.onboarding.intro')))
              .replace('{opening}', openingName)
              .replace('{start}', fmtData(opening?.start_date))
              .replace('{end}', fmtData(opening?.end_date))
              .replace('{role}', roleLabel)
              .replace('{cycle}', cycle.title)}
        </p>
        <div className="mt-4 flex flex-wrap gap-2 text-sm">
          {hasOpeningPeriod ? (
            <span className="bg-white border border-blue-200 text-blue-800 px-3 py-1 rounded-full">
              {T('pmi.onboarding.periodLabel')}: <strong>{T('pmi.onboarding.periodValue').replace('{start}', fmtData(opening?.start_date)).replace('{end}', fmtData(opening?.end_date))}</strong>
            </span>
          ) : (
            <span className="bg-white border border-blue-200 text-blue-800 px-3 py-1 rounded-full">
              {T('pmi.onboarding.cycleCode')}: <strong>{cycle.cycle_code}</strong>
            </span>
          )}
          <span className="bg-white border border-blue-200 text-blue-800 px-3 py-1 rounded-full">
            {T('pmi.onboarding.role')}: <strong>{roleLabel}</strong>
          </span>
          <span className="bg-white border border-blue-200 text-blue-800 px-3 py-1 rounded-full">
            {T('pmi.onboarding.status')}: <strong>{isFitStage ? T('pmi.onboarding.statusFitStage') : statusHumano}</strong>
          </span>
        </div>
      </div>

      {isActiveMember && !isApproved && (
        <div data-testid="member-application-banner" className="bg-green-50 border border-green-200 rounded-lg p-4 text-sm text-green-900">
          {T('pmi.onboarding.memberApplicationBanner')}
        </div>
      )}

      <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 text-sm text-amber-900">
        ⏰ {T('pmi.onboarding.expiresOn').replace('{date}', fmtData(token_metadata.expires_at))}
      </div>

      <section className="bg-white border border-gray-200 rounded-xl p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-gray-900 mb-2">
          {T('pmi.onboarding.consentTitle')}
        </h2>
        {isActiveMember && (
          <p data-testid="member-consent-note" className="text-gray-800 text-sm mb-2">
            {/* #3370: o consentimento vale por candidatura; o texto completo abaixo segue inteiro, porque é ele que
                o hash de evidência (#1666) prova ter sido exibido. */}
            {memberContext?.prior_consent_at
              ? T('pmi.onboarding.memberConsentPrior').replace('{date}', fmtData(memberContext.prior_consent_at))
              : T('pmi.onboarding.memberConsentNew')}
          </p>
        )}
        <p className="text-gray-600 text-sm mb-4">
          {T('pmi.onboarding.consentBody')}
        </p>
        <div className="flex items-center gap-3 flex-wrap">
          {app.has_consent && !app.has_revoked ? (
            <>
              <span className="bg-green-100 text-green-800 px-3 py-1 rounded-full text-sm font-medium">
                ✓ {T('pmi.onboarding.consentGranted')}
              </span>
              <button
                disabled={busyConsent}
                onClick={() => handleConsentToggle(false)}
                className="text-sm text-gray-600 underline hover:text-red-700 disabled:opacity-50"
              >
                {T('pmi.onboarding.revokeConsent')}
              </button>
            </>
          ) : (
            <>
              <span className="bg-gray-100 text-gray-800 px-3 py-1 rounded-full text-sm">
                {T('pmi.onboarding.consentNotGranted')}
              </span>
              <button
                disabled={busyConsent}
                onClick={() => handleConsentToggle(true)}
                className="bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 text-white px-4 py-2 rounded-lg font-medium text-sm"
              >
                {busyConsent ? '...' : T('pmi.onboarding.grantConsent')}
              </button>
            </>
          )}
        </div>
        {consentConfirmed && (
          <p role="status" data-testid="consent-done" className="mt-3 text-sm text-green-800">
            {/* #3250: vaga piloto sem data de convite = vaga sem etapa de vídeo neste ciclo */}
            {isLinePilot
              ? (opening?.video_invite_by
                ? T('pmi.onboarding.consentDonePilot').replace('{date}', fmtData(opening.video_invite_by))
                : T('pmi.onboarding.consentDonePilotNoVideo'))
              : T('pmi.onboarding.consentDone')}
          </p>
        )}
      </section>

      {/* Issue #331 — destacado consent for voice biometric data (LGPD Art. 11 §I).
          Visually distinct (amber) from the AI analysis consent above per Art. 8 destaque rule. */}
      {/* Candidatura aprovada: a selecao acabou. O consentimento de voz so fica para quem gravou (revogar). */}
      {hasVideoScope && (!isApprovedApp || videosUploadedCount > 0) && (
      <section
        data-testid="voice-biometric-consent-section"
        className="bg-amber-50 border-2 border-amber-300 rounded-xl p-6 shadow-sm"
      >
        <h2 className="text-lg font-bold text-amber-900 mb-2">
          {T('pmi.onboarding.voiceConsentTitle')}
        </h2>
        <p className="text-sm text-amber-900 leading-relaxed mb-4 whitespace-pre-line">
          {T('pmi.onboarding.voiceConsentBody')}
        </p>
        <div className="flex items-center gap-3 flex-wrap">
          {hasVoiceConsent ? (
            <>
              <span className="bg-green-100 text-green-800 px-3 py-1 rounded-full text-sm font-medium">
                ✓ {T('pmi.onboarding.voiceConsentGranted')}
              </span>
              <button
                disabled={busyVoiceConsent}
                onClick={() => handleVoiceConsentToggle(false)}
                className="text-sm text-gray-700 underline hover:text-red-700 disabled:opacity-50"
              >
                {T('pmi.onboarding.revokeVoiceConsent')}
              </button>
            </>
          ) : (
            <>
              <span className="bg-white border border-amber-300 text-amber-900 px-3 py-1 rounded-full text-sm">
                {T('pmi.onboarding.voiceConsentNotGranted')}
              </span>
              <button
                disabled={busyVoiceConsent}
                onClick={() => handleVoiceConsentToggle(true)}
                className="bg-amber-600 hover:bg-amber-700 disabled:bg-amber-400 text-white px-4 py-2 rounded-lg font-semibold text-sm"
              >
                {busyVoiceConsent ? '...' : T('pmi.onboarding.grantVoiceConsent')}
              </button>
            </>
          )}
        </div>
      </section>
      )}

      {/* p86 Wave 5b-2: AI-augmented self-improvement cards (Card B + Card A) */}
      {enrichmentStatus?.has_analysis && (
        <>
          <InterviewTopicsOptIn
            token={token}
            sb={sb}
            areasToProbe={Array.isArray(enrichmentStatus.areas_to_probe) ? enrichmentStatus.areas_to_probe : []}
            T={T}
          />
          {enrichmentStatus.should_offer_enrichment && (
            <EnrichmentCard
              token={token}
              sb={sb}
              status={enrichmentStatus}
              T={T}
              onEnriched={() => { setTimeout(() => loadEnrichmentStatus(), 8000); }}
            />
          )}
        </>
      )}

      {isActiveMember ? (
        <details data-testid="member-profile" className="bg-white border border-gray-200 rounded-xl p-6 shadow-sm">
          <summary className="cursor-pointer text-lg font-semibold text-gray-900">
            👤 {T('pmi.onboarding.memberProfileSummary')}
          </summary>
          <div className="mt-4">

        <p className="text-sm text-gray-600 mb-4">
          {T('pmi.onboarding.profileBody')}
        </p>
        <div className="space-y-3">
          <div>
            <label htmlFor="profile-linkedin" className="block text-sm font-medium text-gray-700 mb-1">
              💼 {T('pmi.onboarding.profileLinkedinLabel')}
            </label>
            <input
              id="profile-linkedin"
              type="url"
              inputMode="url"
              value={profileLinkedin}
              onChange={(e) => setProfileLinkedin(e.target.value)}
              placeholder="https://www.linkedin.com/in/seu-perfil"
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-2 focus:ring-blue-400 focus:border-blue-400"
              autoComplete="url"
            />
          </div>
          <div>
            <label htmlFor="profile-credly" className="block text-sm font-medium text-gray-700 mb-1">
              🏅 {T('pmi.onboarding.profileCredlyLabel')}
            </label>
            <input
              id="profile-credly"
              type="url"
              inputMode="url"
              value={profileCredly}
              onChange={(e) => setProfileCredly(e.target.value)}
              placeholder="https://www.credly.com/users/seu-username"
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-2 focus:ring-blue-400 focus:border-blue-400"
              autoComplete="url"
            />
            <p className="text-xs text-gray-500 mt-1">{T('pmi.onboarding.profileCredlyHint')}</p>
          </div>
          <div>
            <label htmlFor="profile-phone" className="block text-sm font-medium text-gray-700 mb-1">
              📱 {T('pmi.onboarding.profilePhoneLabel')}
            </label>
            <input
              id="profile-phone"
              type="tel"
              inputMode="tel"
              value={profilePhone}
              onChange={(e) => setProfilePhone(e.target.value)}
              placeholder="+55 62 91234-5678"
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-2 focus:ring-blue-400 focus:border-blue-400"
              autoComplete="tel"
            />
            <p className="text-xs text-gray-500 mt-1">{T('pmi.onboarding.profilePhoneHint')}</p>
          </div>

          {profileError && (
            <div className="bg-red-50 border border-red-200 rounded-md p-2 text-xs text-red-800 break-words" role="alert">
              ⚠️ {profileError}
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center gap-2 pt-1">
            <button
              type="button"
              disabled={profileBusy}
              onClick={handleProfileSave}
              className="bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 text-white px-4 py-2 rounded-md font-medium text-sm w-full sm:w-auto"
            >
              {profileBusy ? '...' : T('pmi.onboarding.profileSaveButton')}
            </button>
            {profileSavedAt && Date.now() - profileSavedAt < 6000 && (
              <span className="text-sm text-green-700 font-medium" aria-live="polite">
                ✓ {T('pmi.onboarding.profileSavedFeedback')}
              </span>
            )}
          </div>
        </div>
        <p className="text-xs text-gray-500 italic mt-4">
          {T('pmi.onboarding.profileFooterHint')}
        </p>
          </div>
        </details>
      ) : (
      <section className="bg-white border border-gray-200 rounded-xl p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-gray-900 mb-2">
          👤 {T('pmi.onboarding.profileTitle')}
        </h2>
        <p className="text-sm text-gray-600 mb-4">
          {T('pmi.onboarding.profileBody')}
        </p>
        <div className="space-y-3">
          <div>
            <label htmlFor="profile-linkedin" className="block text-sm font-medium text-gray-700 mb-1">
              💼 {T('pmi.onboarding.profileLinkedinLabel')}
            </label>
            <input
              id="profile-linkedin"
              type="url"
              inputMode="url"
              value={profileLinkedin}
              onChange={(e) => setProfileLinkedin(e.target.value)}
              placeholder="https://www.linkedin.com/in/seu-perfil"
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-2 focus:ring-blue-400 focus:border-blue-400"
              autoComplete="url"
            />
          </div>
          <div>
            <label htmlFor="profile-credly" className="block text-sm font-medium text-gray-700 mb-1">
              🏅 {T('pmi.onboarding.profileCredlyLabel')}
            </label>
            <input
              id="profile-credly"
              type="url"
              inputMode="url"
              value={profileCredly}
              onChange={(e) => setProfileCredly(e.target.value)}
              placeholder="https://www.credly.com/users/seu-username"
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-2 focus:ring-blue-400 focus:border-blue-400"
              autoComplete="url"
            />
            <p className="text-xs text-gray-500 mt-1">{T('pmi.onboarding.profileCredlyHint')}</p>
          </div>
          <div>
            <label htmlFor="profile-phone" className="block text-sm font-medium text-gray-700 mb-1">
              📱 {T('pmi.onboarding.profilePhoneLabel')}
            </label>
            <input
              id="profile-phone"
              type="tel"
              inputMode="tel"
              value={profilePhone}
              onChange={(e) => setProfilePhone(e.target.value)}
              placeholder="+55 62 91234-5678"
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-2 focus:ring-blue-400 focus:border-blue-400"
              autoComplete="tel"
            />
            <p className="text-xs text-gray-500 mt-1">{T('pmi.onboarding.profilePhoneHint')}</p>
          </div>

          {profileError && (
            <div className="bg-red-50 border border-red-200 rounded-md p-2 text-xs text-red-800 break-words" role="alert">
              ⚠️ {profileError}
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center gap-2 pt-1">
            <button
              type="button"
              disabled={profileBusy}
              onClick={handleProfileSave}
              className="bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 text-white px-4 py-2 rounded-md font-medium text-sm w-full sm:w-auto"
            >
              {profileBusy ? '...' : T('pmi.onboarding.profileSaveButton')}
            </button>
            {profileSavedAt && Date.now() - profileSavedAt < 6000 && (
              <span className="text-sm text-green-700 font-medium" aria-live="polite">
                ✓ {T('pmi.onboarding.profileSavedFeedback')}
              </span>
            )}
          </div>
        </div>
        <p className="text-xs text-gray-500 italic mt-4">
          {T('pmi.onboarding.profileFooterHint')}
        </p>
      </section>
      )}

      {totalCount > 0 && (
        <section className="bg-white border border-gray-200 rounded-xl p-6 shadow-sm">
          <div className="flex justify-between items-center mb-3">
            <h2 className="text-lg font-semibold text-gray-900">
              {T('pmi.onboarding.progressTitle')}
            </h2>
            <span className="text-sm text-gray-600">
              {completedCount} / {totalCount} ({completionPct}%)
            </span>
          </div>
          <div className="w-full bg-gray-200 rounded-full h-2 mb-4">
            <div
              className="bg-blue-600 h-2 rounded-full transition-all"
              style={{ width: `${completionPct}%` }}
            />
          </div>
          <ul className="divide-y divide-gray-100">
            {progress.map(step => {
              const { label, desc } = stepText(step.step_key);
              const done = step.status === 'completed' || step.status === 'skipped';
              return (
                <li key={step.step_key} className="py-3 flex items-start gap-3">
                  <div className={`mt-1 w-5 h-5 rounded-full flex-shrink-0 flex items-center justify-center text-xs ${done ? 'bg-green-500 text-white' : 'bg-gray-200 text-gray-500'}`}>
                    {done ? '✓' : ''}
                  </div>
                  <div className="flex-1">
                    <div className="font-medium text-gray-900">{label}</div>
                    {desc && <div className="text-sm text-gray-600 mt-0.5">{desc}</div>}
                    {step.completed_at && (
                      <div className="text-xs text-gray-500 mt-1">
                        {T('pmi.onboarding.completedOn')}: {new Date(step.completed_at).toLocaleDateString(lang === 'en-US' ? 'en-US' : 'pt-BR')}
                      </div>
                    )}
                  </div>
                  {!done && stepCatalog.get(step.step_key)?.closed_by === 'fact' && (
                    <span className="text-xs text-gray-500 flex-shrink-0 max-w-[12rem] text-right">
                      {T('pmi.onboarding.closesByFact')}
                    </span>
                  )}
                  {!done && stepCatalog.get(step.step_key)?.closed_by !== 'fact' && (
                    <button
                      disabled={busyStep === step.step_key}
                      onClick={() => handleStepUpdate(step.step_key, 'completed')}
                      className="bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 text-white px-3 py-1 rounded text-sm flex-shrink-0"
                    >
                      {busyStep === step.step_key ? '...' : T('pmi.onboarding.markDone')}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* #2393 A2 (C2, X1): a candidatura piloto vê a própria jornada, e não o texto do comitê do fluxo geral */}
      {isLinePilot && (
        <section data-testid="pilot-journey" className="bg-blue-50 border border-blue-200 rounded-xl p-6">
          <h2 className="text-lg font-semibold text-blue-900 mb-3">🧭 {T('pmi.onboarding.journeyTitle')}</h2>
          <ol className="space-y-2 text-sm text-blue-900 list-decimal pl-5">
            <li>✓ {T('pmi.onboarding.journeyReceived')}</li>
            {isFitStage ? (<>
            <li>✓ {T('pmi.onboarding.journeyObjectiveDone')}</li>
            <li data-testid="pilot-journey-fit-now"><strong>{
              liveChosenAfterVideoInvite ? T('pmi.onboarding.journeyNowFitLive')
                : videoSubmitted ? T('pmi.onboarding.journeyNowFitSubmitted')
                : T('pmi.onboarding.journeyNowFitVideo').replace('{date}', fmtData(app.video_due_at))
            }</strong></li>
            </>) : (<>
            <li><strong>{T('pmi.onboarding.journeyNow')}</strong></li>
            {/* #3250: sem data de convite, a vaga não tem etapa de vídeo; nada promete um vídeo sem data */}
            {opening?.video_invite_by && (
              <li>{T('pmi.onboarding.journeyVideo').replace('{date}', fmtData(opening.video_invite_by))}</li>
            )}
            <li>{opening?.video_invite_by ? T('pmi.onboarding.journeyFit') : T('pmi.onboarding.journeyFitNoVideo')}</li>
            </>)}
            <li>{opening?.result_by
              ? T('pmi.onboarding.journeyResult').replace('{date}', fmtData(opening.result_by))
              : T('pmi.onboarding.journeyResultNoDate')}</li>
          </ol>
          <p className="mt-4 text-sm text-blue-800">{opening?.video_invite_by ? T('pmi.onboarding.journeyWho') : T('pmi.onboarding.journeyWhoNoVideo')}</p>
          <div className="mt-4 space-y-1 text-sm text-blue-800">
            <p>{T('pmi.onboarding.helpLine').split('{email}')[0]}<a className="underline" href={mailto(T('pmi.onboarding.helpSubject'))}>nucleoia@pmigo.org.br</a>{T('pmi.onboarding.helpLine').split('{email}')[1]}</p>
            <p>{T('pmi.onboarding.withdrawLine').split('{email}')[0]}<a className="underline" href={mailto(T('pmi.onboarding.withdrawSubject'))}>nucleoia@pmigo.org.br</a>{T('pmi.onboarding.withdrawLine').split('{email}')[1]}</p>
          </div>
        </section>
      )}

      {isInPreOnboarding && !isLinePilot && (
        <section className="bg-blue-50 border border-blue-200 rounded-xl p-6">
          <h2 className="text-lg font-semibold text-blue-900 mb-2">
            📋 {T('pmi.onboarding.evaluationPhase')}
          </h2>
          <p className="text-blue-800 text-sm">
            {T('pmi.onboarding.evaluationBody')}
          </p>
        </section>
      )}

      {/*
        #2273 defeito B — a jornada fecha AQUI.

        Antes, a única ação à frente de quem foi aprovado era um botão para `/onboarding`, que
        redireciona (302) para `/workspace`: uma tela que não conhece a pessoa e pede um login que
        ela ainda não tem. O percurso medido era e-mail → portal → botão → muro → e-mail.

        O que mudou, e por quê:

          (a) O portal diz COM QUAL e-mail entrar. Essa é a informação que faltava, e ela decide
              tudo: o reconhecimento liga conta nova a membro pelo e-mail PRIMÁRIO DO MEMBRO, e
              quem entra com outro endereço nasce ghost — some do próprio registro.
          (b) O login abre aqui mesmo, nos mesmos provedores. Não é um caminho novo: 88% das contas
              já nascem de OAuth (google 107, linkedin_oidc 31, azure 7, contra 23 de OTP). A
              pessoa sempre pôde criar a conta sozinha; ninguém dizia a ela que era esse o passo.
          (c) A segunda via, por link no e-mail, para quem não tem conta OAuth naquele endereço.

        Depois do login, o vínculo é feito pelo mecanismo que já existe e funciona — o first_link
        de `get_member_by_auth`, com 68 eventos registrados. Nada aqui inventa identidade nova.
      */}
      {isApproved && (
        <section className="bg-green-50 border border-green-200 rounded-xl p-6">
          {/* Renovacao: quem ja e membro e ja tem conta nao cria acesso nem recomeca a jornada. */}
          <h2 className="text-lg font-semibold text-green-900 mb-2">
            🎉 {T(isRenewal ? 'pmi.onboarding.approvedRenewalTitle' : 'pmi.onboarding.approvedTitle')}
          </h2>
          <p className="text-green-800 text-sm mb-4">
            {T(isRenewal ? 'pmi.onboarding.approvedRenewalBody' : 'pmi.onboarding.approvedBody')}
          </p>

          {accountState?.masked_email && (
            <div className="bg-white border border-green-300 rounded-lg p-4 mb-4">
              <p className="text-sm text-gray-700 mb-1">
                {accountState.has_account
                  ? T('pmi.onboarding.access.signInWith')
                  : T('pmi.onboarding.access.useThisEmail')}
              </p>
              <p className="font-mono text-base font-semibold text-gray-900">{accountState.masked_email}</p>
              <p className="text-xs text-gray-600 mt-2">{T('pmi.onboarding.access.whyThisEmail')}</p>
            </div>
          )}

          <div className="flex flex-wrap gap-3 items-center">
            <button
              type="button"
              onClick={openLogin}
              className="inline-block bg-green-600 hover:bg-green-700 text-white px-4 py-2 rounded-lg font-medium"
            >
              {accountState?.has_account
                ? T('pmi.onboarding.access.signInCta')
                : T('pmi.onboarding.access.createAccessCta')} →
            </button>

            {accountState?.can_request_setup && accessState !== 'sent' && (
              <button
                type="button"
                disabled={accessBusy}
                onClick={handleRequestAccess}
                className="text-sm text-green-800 underline hover:text-green-900 disabled:text-gray-400"
              >
                {accessBusy ? '...' : T('pmi.onboarding.access.emailLinkCta')}
              </button>
            )}
          </div>

          {accessState === 'sent' && (
            <p className="mt-3 text-sm text-green-900 bg-green-100 border border-green-300 rounded-lg p-3">
              ✓ {T('pmi.onboarding.access.emailLinkSent')}
            </p>
          )}
          {accessState === 'rate_limited' && (
            <p className="mt-3 text-sm text-amber-900 bg-amber-50 border border-amber-300 rounded-lg p-3">
              {T('pmi.onboarding.access.rateLimited')}
            </p>
          )}
          {accessState === 'already_linked' && (
            <p className="mt-3 text-sm text-gray-700 bg-gray-50 border border-gray-300 rounded-lg p-3">
              {T('pmi.onboarding.access.alreadyLinked')}
            </p>
          )}
          {accessState && !['sent', 'rate_limited', 'already_linked'].includes(accessState) && (
            <p className="mt-3 text-sm text-red-800 bg-red-50 border border-red-300 rounded-lg p-3">
              {T('pmi.onboarding.access.requestFailed')}
            </p>
          )}

          {/* Quem já entrou uma vez chega ao cockpit direto. Fica como link, e não como a ação
              principal: para quem AINDA não tem sessão, este era exatamente o muro. */}
          <p className="mt-4">
            <a
              href={lang === 'en-US' ? '/en/onboarding' : lang === 'es-LATAM' ? '/es/onboarding' : '/onboarding'}
              className="text-sm text-green-800 underline hover:text-green-900"
            >
              {T('pmi.onboarding.goToFullOnboarding')} →
            </a>
          </p>
        </section>
      )}

      {/* #2393 D4: sem o escopo de vídeo, um aviso neutro no lugar da seção de vídeo e entrevista */}
      {!hasVideoScope && !isLinePilot && !isApprovedApp && (
        <section data-testid="no-video-scope-notice" className="bg-gray-50 border border-gray-200 rounded-xl p-6">
          <p className="text-sm text-gray-700">{T('pmi.onboarding.videoAfterCutNotice')}</p>
        </section>
      )}

      {/* Video screening — 5 pillars × question + opt-out + Drive Resumable upload. Fora da candidatura aprovada. */}
      {hasVideoScope && !isApprovedApp && (
      <section className="bg-white border border-gray-200 rounded-xl p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-gray-900 mb-2">
          🎥 {T('pmi.onboarding.videoScreeningTitle')}
        </h2>
        <p className="text-sm text-gray-600 mb-3">
          {isFitVideo
            ? T('pmi.onboarding.fitVideoIntro').replace('{total}', String(videosRequired))
            : T('pmi.onboarding.videoScreeningIntro')}
        </p>
        {isVideoFormat && videoTrailOpen && (
          <p data-testid="video-due-date" className="text-sm font-semibold text-gray-900 mb-3">
            ⏳ {T('pmi.onboarding.videoDueDate').replace('{date}', fmtData(app.video_due_at))}
          </p>
        )}
        {videoSubmitted && (
          <div data-testid="video-answers-submitted" className="bg-green-50 border border-green-200 rounded-lg p-4 mb-4">
            <div className="font-semibold text-green-900">✓ {T('pmi.onboarding.videoSubmittedTitle')}</div>
            <p className="text-sm text-green-800 mt-1">
              {T('pmi.onboarding.videoSubmittedBody').replace('{date}', fmtData(app.video_submitted_at))}
            </p>
          </div>
        )}
        {liveChosenAfterVideoInvite && (
          <div data-testid="live-chosen-after-video" className="bg-purple-50 border-2 border-purple-200 rounded-xl p-6 mb-4">
            <div className="text-lg font-semibold text-purple-900">✓ {T('pmi.onboarding.liveChosenTitle')}</div>
            <p className="text-sm text-purple-800 mt-1">{T('pmi.onboarding.liveChosenBody')}</p>
            {bookingUrl && (
              <a href={bookingUrl} target="_blank" rel="noopener noreferrer" className="block text-sm text-purple-800 underline mt-3">
                {T('pmi.onboarding.interviewScheduleOpenLink')}
              </a>
            )}
          </div>
        )}
        {bookingError && isVideoFormat && (
          <p className="text-xs text-red-700 mb-3">{bookingError}</p>
        )}
        {/* Vídeo no lugar da entrevista (fatia 3): entregue, ou trocado para o ao vivo, os pilares saem da tela. */}
        {videoTrailOpen && (<>
        {!isInterviewMode && (
          <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 text-xs text-blue-900 mb-4">
            💡 {T('pmi.onboarding.videoPersistenceHint')}
          </div>
        )}

        {!isInterviewMode && (
          <div className="bg-gradient-to-r from-purple-50 to-indigo-50 border border-purple-200 rounded-lg p-4 mb-4">
            <div className="flex items-start gap-3">
              <div className="text-2xl flex-shrink-0">📞</div>
              <div className="flex-1 min-w-0">
                <div className="font-semibold text-gray-900 mb-1">
                  {T('pmi.onboarding.interviewCtaTitle')}
                </div>
                <p className="text-sm text-gray-700 mb-3">{isFitVideo ? fitN('pmi.onboarding.fitInterviewCtaBody') : T('pmi.onboarding.interviewCtaBody')}</p>
                {/* #2179: só oferece o ao vivo quando ele puder ser aceito; até lá, diz por quê. */}
                {liveChoiceBlock ? (
                  <p data-testid="live-choice-blocked" className="text-sm text-purple-900 font-medium">
                    {liveRefusalText(liveChoiceBlock)}
                  </p>
                ) : (
                <button
                  type="button"
                  onClick={() => setOptInterviewConfirm(true)}
                  className="bg-purple-600 hover:bg-purple-700 text-white px-4 py-2 rounded-lg font-medium text-sm w-full sm:w-auto"
                >
                  {T('pmi.onboarding.interviewCtaButton')}
                </button>
                )}
              </div>
            </div>
          </div>
        )}

        {isInterviewMode && (
          <div className="bg-purple-50 border-2 border-purple-200 rounded-xl p-6">
            <div className="flex items-start gap-3 mb-4">
              <div className="text-3xl flex-shrink-0">📞</div>
              <div className="flex-1 min-w-0">
                <div className="text-lg font-semibold text-purple-900">
                  ✓ {T('pmi.onboarding.interviewSelectedTitle')}
                </div>
                {canBookInterview && (
                  <p className="text-sm text-purple-800 mt-1">
                    {T('pmi.onboarding.interviewSelectedBody')}
                  </p>
                )}
                {awaitingObjective && (
                  <p data-testid="interview-choice-registered" className="text-sm text-purple-800 mt-1">
                    {T('pmi.onboarding.interviewRegisteredBody')}
                  </p>
                )}
              </div>
            </div>
            {canBookInterview && (<>
            <button
              type="button"
              onClick={requestBookingLink}
              disabled={bookingBusy}
              className="inline-flex items-center justify-center gap-2 w-full sm:w-auto bg-purple-600 hover:bg-purple-700 active:bg-purple-800 disabled:opacity-60 text-white px-6 py-3 rounded-lg font-semibold"
            >
              📅 {bookingBusy ? T('pmi.onboarding.interviewScheduleLoading') : T('pmi.onboarding.interviewScheduleButton')}
            </button>
            {bookingUrl && (
              // Rede de segurança para bloqueio de popup: o link já está emitido, só falta abrir.
              <a
                href={bookingUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="block text-sm text-purple-800 underline mt-3"
              >
                {T('pmi.onboarding.interviewScheduleOpenLink')}
              </a>
            )}
            {bookingError && (
              <p className="text-xs text-red-700 mt-3">{bookingError}</p>
            )}
            <p className="text-xs text-purple-700 mt-3">
              {T('pmi.onboarding.interviewScheduleHint')}
            </p>
            </>)}
            <button
              type="button"
              onClick={() => setRevertInterviewConfirm(true)}
              className="text-xs text-gray-600 underline hover:text-blue-700 mt-4 block"
            >
              ← {T('pmi.onboarding.interviewRevertLink')}
            </button>
          </div>
        )}

        {!isInterviewMode && !hasVoiceConsent && (
          <div
            data-testid="video-upload-gated-by-voice-consent"
            className="bg-amber-50 border border-amber-300 rounded-lg p-4 text-sm text-amber-900 mb-4"
            role="status"
          >
            {T('pmi.onboarding.videoGatedByVoiceConsent')}
          </div>
        )}

        {!isInterviewMode && hasVoiceConsent && (<>
        <ul className="space-y-3">
          {videoItems.map(p => {
            const existing = videoScreenings.find(v => isSlot(v, p.pillar, p.questionIndex));
            const status = existing?.status ?? 'pending';
            const optedOut = status === 'opted_out';
            const uploaded = ['uploaded','transcribing','transcribed'].includes(status);
            const isDone = optedOut || uploaded;
            const collapsed = isDone && (collapsedPillar[p.key] ?? true);
            const upState = uploadState[p.key];
            const inlineError = upState?.status === 'error' ? upState.error : null;

            return (
              <li key={p.key} className="border border-gray-200 rounded-lg overflow-hidden">
                <button
                  type="button"
                  onClick={() => isDone && togglePillarCollapse(p.key)}
                  disabled={!isDone}
                  className={`w-full text-left p-4 flex items-center justify-between gap-3 ${isDone ? 'hover:bg-gray-50 cursor-pointer' : 'cursor-default'}`}
                  aria-expanded={!collapsed}
                >
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-gray-900">
                      {p.questionIndex}. {p.label}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    {optedOut && (
                      <span className="bg-purple-100 text-purple-800 px-2 py-0.5 sm:px-3 sm:py-1 rounded-full text-xs font-medium whitespace-nowrap">
                        ✓ {T('pmi.onboarding.videoOptedOut')}
                      </span>
                    )}
                    {uploaded && (
                      <span className="bg-green-100 text-green-800 px-2 py-0.5 sm:px-3 sm:py-1 rounded-full text-xs font-medium whitespace-nowrap">
                        ✓ {T('pmi.onboarding.videoUploaded')}
                      </span>
                    )}
                    {isDone && (
                      <span className="text-gray-400 text-sm" aria-hidden="true">
                        {collapsed ? '▸' : '▾'}
                      </span>
                    )}
                  </div>
                </button>

                {!collapsed && (
                  <div className="px-4 pb-4 border-t border-gray-100 pt-3">
                    <div className="text-sm text-gray-700 mb-3">
                      {p.question}
                    </div>

                    {upState?.status === 'uploading' && (
                      <div className="w-full mb-2" role="progressbar" aria-valuenow={upState.progress} aria-valuemin={0} aria-valuemax={100} aria-label={T('pmi.onboarding.videoUploading')}>
                        <div className="text-xs text-blue-700 mb-1">
                          {T('pmi.onboarding.videoUploading')} {upState.progress}%
                        </div>
                        <div className="w-full bg-gray-200 rounded-full h-1.5">
                          <div className="bg-blue-600 h-1.5 rounded-full transition-all" style={{ width: `${upState.progress}%` }} />
                        </div>
                      </div>
                    )}

                    {upState?.status === 'finalizing' && (
                      <div className="text-xs text-blue-700 mb-2" aria-live="polite">{T('pmi.onboarding.videoFinalizing')}</div>
                    )}

                    {inlineError && (
                      <div className="bg-red-50 border border-red-200 rounded-md p-2 text-xs text-red-800 mb-2 break-words" role="alert">
                        ⚠️ {inlineError}
                      </div>
                    )}

                    {isDone && (
                      <div className="flex flex-col sm:flex-row gap-2">
                        <button
                          type="button"
                          onClick={() => setReplaceConfirmPillar(p.key)}
                          className="text-xs text-gray-700 underline hover:text-blue-700 text-left sm:text-center"
                        >
                          {T('pmi.onboarding.videoReplaceButton')}
                        </button>
                      </div>
                    )}

                    {!isDone && !upState && (
                      <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                        <label className="bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white px-3 py-2 rounded text-sm font-medium cursor-pointer inline-flex items-center justify-center gap-1 w-full sm:w-auto">
                          📹 {T('pmi.onboarding.videoRecordButton')}
                          <input
                            type="file"
                            accept="video/*"
                            capture="user"
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) handleVideoUpload(p.key, p.pillar, p.questionIndex, p.question, f);
                              e.target.value = '';
                            }}
                          />
                        </label>
                        <label className="bg-white border border-blue-600 hover:bg-blue-50 text-blue-700 px-3 py-2 rounded text-sm font-medium cursor-pointer inline-flex items-center justify-center gap-1 w-full sm:w-auto">
                          📁 {T('pmi.onboarding.videoChooseFileButton')}
                          <input
                            type="file"
                            accept="video/*"
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) handleVideoUpload(p.key, p.pillar, p.questionIndex, p.question, f);
                              e.target.value = '';
                            }}
                          />
                        </label>
                      </div>
                    )}

                    {upState?.status === 'error' && (
                      <div className="flex flex-col sm:flex-row gap-2 mt-2">
                        <button
                          type="button"
                          onClick={() => setUploadState(s => { const n = { ...s }; delete n[p.key]; return n; })}
                          className="text-xs text-blue-700 underline hover:text-blue-900 text-left"
                        >
                          {T('pmi.onboarding.videoTryAgain')}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        <p className="text-xs text-gray-500 mt-4 italic">
          {T('pmi.onboarding.videoUploadHint')}
        </p>
        {isVideoFormat && (
          <div className="mt-4">
            <button
              type="button"
              data-testid="video-submit-answers"
              disabled={videosDone < videosRequired}
              onClick={() => setSubmitVideoConfirm(true)}
              className="bg-green-600 hover:bg-green-700 disabled:bg-gray-300 text-white px-6 py-3 rounded-lg font-semibold w-full sm:w-auto"
            >
              {T('pmi.onboarding.videoSubmitButton')}
            </button>
            {videosDone < videosRequired && (
              <p className="text-xs text-gray-600 mt-2">
                {isFitVideo
                  ? T('pmi.onboarding.fitVideoSubmitNeedAll').replace(/\{total\}/g, String(videosRequired)).replace('{count}', String(videosDone))
                  : T('pmi.onboarding.videoSubmitNeedAll').replace('{count}', String(videosDone))}
              </p>
            )}
          </div>
        )}
        </>)}
        </>)}

        {submitVideoConfirm && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true">
            <div className="bg-white rounded-lg shadow-xl max-w-md w-full p-6">
              <h3 className="text-lg font-semibold text-gray-900 mb-2">{isFitVideo ? fitN('pmi.onboarding.fitVideoSubmitConfirmTitle') : T('pmi.onboarding.videoSubmitConfirmTitle')}</h3>
              <p className="text-sm text-gray-700 mb-4">{isFitVideo ? fitN('pmi.onboarding.fitVideoSubmitConfirmBody') : T('pmi.onboarding.videoSubmitConfirmBody')}</p>
              <div className="flex flex-col sm:flex-row-reverse gap-2">
                <button
                  type="button"
                  disabled={submitVideoBusy}
                  onClick={handleSubmitVideoAnswers}
                  className="bg-green-600 hover:bg-green-700 disabled:bg-green-400 text-white px-4 py-2 rounded font-medium text-sm w-full sm:w-auto"
                >
                  {submitVideoBusy ? '...' : T('pmi.onboarding.videoSubmitConfirmYes')}
                </button>
                <button
                  type="button"
                  disabled={submitVideoBusy}
                  onClick={() => setSubmitVideoConfirm(false)}
                  className="bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 px-4 py-2 rounded font-medium text-sm w-full sm:w-auto"
                >
                  {T('pmi.onboarding.videoSubmitConfirmNo')}
                </button>
              </div>
            </div>
          </div>
        )}

        {replaceConfirmPillar && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true">
            <div className="bg-white rounded-lg shadow-xl max-w-md w-full p-6">
              <h3 className="text-lg font-semibold text-gray-900 mb-2">
                {T('pmi.onboarding.videoReplaceConfirmTitle')}
              </h3>
              <p className="text-sm text-gray-700 mb-4">
                {T('pmi.onboarding.videoReplaceConfirmBody')}
              </p>
              <div className="flex flex-col sm:flex-row-reverse gap-2">
                <button
                  type="button"
                  onClick={() => handleReplaceVideo(replaceConfirmPillar)}
                  className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded font-medium text-sm w-full sm:w-auto"
                >
                  {T('pmi.onboarding.videoReplaceConfirmYes')}
                </button>
                <button
                  type="button"
                  onClick={() => setReplaceConfirmPillar(null)}
                  className="bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 px-4 py-2 rounded font-medium text-sm w-full sm:w-auto"
                >
                  {T('pmi.onboarding.videoReplaceConfirmNo')}
                </button>
              </div>
            </div>
          </div>
        )}

        {optInterviewConfirm && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true">
            <div className="bg-white rounded-lg shadow-xl max-w-md w-full p-6">
              <h3 className="text-lg font-semibold text-gray-900 mb-2">
                📞 {T('pmi.onboarding.interviewConfirmTitle')}
              </h3>
              <p className="text-sm text-gray-700 mb-4">
                {isVideoFormat
                  ? T('pmi.onboarding.videoChooseLiveConfirmBody')
                  : videosUploadedCount > 0
                  ? T('pmi.onboarding.interviewConfirmBodyWithVideos').replace('{count}', String(videosUploadedCount))
                  : canBookInterview
                    ? T('pmi.onboarding.interviewConfirmBody')
                    : T('pmi.onboarding.interviewConfirmBodyRegistered')}
              </p>
              <div className="flex flex-col sm:flex-row-reverse gap-2">
                <button
                  type="button"
                  disabled={optInterviewBusy}
                  onClick={handleOptInterviewAll}
                  className="bg-purple-600 hover:bg-purple-700 disabled:bg-purple-400 text-white px-4 py-2 rounded font-medium text-sm w-full sm:w-auto"
                >
                  {optInterviewBusy ? '...' : T('pmi.onboarding.interviewConfirmYes')}
                </button>
                <button
                  type="button"
                  disabled={optInterviewBusy}
                  onClick={() => setOptInterviewConfirm(false)}
                  className="bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 px-4 py-2 rounded font-medium text-sm w-full sm:w-auto"
                >
                  {T('pmi.onboarding.interviewConfirmNo')}
                </button>
              </div>
            </div>
          </div>
        )}

        {revertInterviewConfirm && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true">
            <div className="bg-white rounded-lg shadow-xl max-w-md w-full p-6">
              <h3 className="text-lg font-semibold text-gray-900 mb-2">
                {T('pmi.onboarding.interviewRevertConfirmTitle')}
              </h3>
              <p className="text-sm text-gray-700 mb-4">
                {T('pmi.onboarding.interviewRevertConfirmBody')}
              </p>
              <div className="flex flex-col sm:flex-row-reverse gap-2">
                <button
                  type="button"
                  disabled={revertInterviewBusy}
                  onClick={handleRevertInterview}
                  className="bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 text-white px-4 py-2 rounded font-medium text-sm w-full sm:w-auto"
                >
                  {revertInterviewBusy ? '...' : T('pmi.onboarding.interviewRevertConfirmYes')}
                </button>
                <button
                  type="button"
                  disabled={revertInterviewBusy}
                  onClick={() => setRevertInterviewConfirm(false)}
                  className="bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 px-4 py-2 rounded font-medium text-sm w-full sm:w-auto"
                >
                  {T('pmi.onboarding.interviewRevertConfirmNo')}
                </button>
              </div>
            </div>
          </div>
        )}
      </section>
      )}

      <footer className="text-center text-sm text-gray-600 pt-6 border-t border-gray-200">
        {T('pmi.onboarding.contactFooter')}{' '}
        <a href="mailto:nucleoia@pmigo.org.br" className="underline">nucleoia@pmigo.org.br</a>
      </footer>

      {errorMsg && (
        <div className="fixed bottom-4 right-4 bg-red-100 border border-red-300 text-red-800 rounded-lg p-3 shadow-lg max-w-sm">
          <div className="font-bold text-sm">⚠️ {T('pmi.onboarding.errorTitle')}</div>
          <div className="text-xs mt-1 break-words">{errorMsg}</div>
          <button onClick={() => setErrorMsg(null)} className="text-xs underline mt-1">×</button>
        </div>
      )}
    </div>
  );
}
