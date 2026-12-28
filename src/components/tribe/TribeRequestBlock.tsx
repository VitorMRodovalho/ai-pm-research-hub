import { useState, useEffect, useCallback } from 'react';
import { formatMeetingSlots, type TribePublicProfile } from '../../lib/tribes/public-profile';
import { phoneVisibleNotice } from '../../lib/whatsapp-group-notice';

// Tribe Selection Híbrida — PR2 (researcher-facing). See docs/specs/SPEC_TRIBE_SELECTION_HYBRID.md §5.
//
// Continuous post-promotion tribe entry: a promoted researcher who signed the volunteer term but
// has no tribe yet picks a tribe + writes a motivation (>= 50 chars) and submits a request. The
// tribe leader (or GP) approves it (PR3 / review_tribe_request) -> the bridge trigger sets
// members.tribe_id. The legacy batch select_tribe is frozen (deadline closed); this is the new path.
//
// ONE read powers the island: get_my_tribe_request_context() returns { eligible, pending, tribes }.
//   - pending present  -> "awaiting leader" state (the request was already sent).
//   - eligible + tribes -> the picker.
//   - otherwise         -> render nothing (member has a tribe, isn't termed, is a guest, etc.).
// Eligibility is server-truthed (mirrors request_tribe_assignment's gates) so the picker never
// shows for someone the write RPC would reject. Slot capacity is deferred (PM, SPEC §4.5) — the
// picker does not show counts or block on "full".
//
// Live cohort today = 0 (every active researcher already has a tribe); this island lights up for
// the future promoted-guest cohort. No localStorage dismiss: needing a tribe is not optional noise.
//
// Onboarding wave 0 (R7): each option links to the public tribe page and shows the meeting time, so
// the choice is not made on title and free slots alone. The time comes from get_tribe_public_profiles
// (anon reader, recurring rule, #2609), read only when the picker is going to render. If that read
// fails, the option shows no time at all: "to be defined" is shown only when the profile came back
// with no slots, because saying it without having read would be a claim about the tribe.
//
// Onboarding wave 0, PR-2 (#2888): a self-request that expired in the last 14 days comes back as `expired`
// (same shape as `pending`), and the block says so before the picker: it is not a rejection, "Request again"
// reopens the picker with the same tribe and the previous message, "See other tribes" opens it empty. The
// pending, expired and empty states name the onboarding contacts (get_onboarding_contacts, names only) and
// the onboarding WhatsApp group (get_community_group_link, with the phone notice next to the link). Without
// the group link the channel falls back to the Núcleo address, without the response-time promise, which the
// owner tied to the group and the named contacts (decision of 01/11/2026).
//
// Onboarding wave 0, PR-4 (#1885): for who has the Term and no tribe (`eligible`), this block is the card of the day
// of the Term, in place of the onboarding checklist (which hides itself for the same cohort): choose the tribe, the
// next General Meeting (get_next_general_meeting, the public agenda reader, no personal data) with the link to the
// General Meetings agenda, and the onboarding contact, now also in the picker state.

const MIN_MESSAGE = 50;
// #1256: withdraw_from_initiative enforces reason >= 10; mirror it client-side to gate the button.
const LEAVE_MIN_REASON = 10;

// #1950: a calendar date (YYYY-MM-DD) read at noon UTC, so no timezone moves it to the day before.
function formatDay(date: string, lang: string): string {
  try {
    return new Date(`${date}T12:00:00Z`).toLocaleDateString(lang, { day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' });
  } catch {
    return date;
  }
}

function formatDate(iso: string, lang: string): string {
  try {
    return new Date(iso).toLocaleDateString(lang, { day: '2-digit', month: 'short', year: 'numeric' });
  } catch {
    return iso;
  }
}

// Deadline carries a meaningful time (16/07 23:59 BRT), so render day + hour in the viewer's timezone.
function formatDeadline(iso: string, lang: string): string {
  try {
    return new Date(iso).toLocaleString(lang, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch {
    return iso;
  }
}

interface TribeOption {
  tribe_id: number;
  title: string;
  // #1877: free slots, same formula and cap as the request gate. Absent (older backend) = unknown, not full.
  slots_left?: number | null;
}
interface PendingRequest {
  invitation_id: string; // #1255: needed to cancel this exact pending request
  tribe_id: number;
  title: string;
  message: string;
  created_at: string;
  expires_at: string;
}
interface Context {
  eligible: boolean;
  // #1139: when eligible=false, the server names WHY so we render an explicit empty-state (never blank).
  // 'window_closed' (deadline enforcement): the tribe-choice deadline passed; new requests are closed.
  ineligible_reason?: 'no_member' | 'inactive' | 'has_tribe' | 'pending_term' | 'window_closed' | 'ineligible' | null;
  // Deadline enforcement: ISO-8601 UTC or null (open window). Shown in the picker; drives window_closed.
  deadline?: string | null;
  current_tribe_title?: string | null;
  // #1256: present only in the has_tribe case, sourced from the caller's ACTIVE volunteer engagement.
  // initiative_id null = legacy-only tribe_id with no engagement to withdraw from -> hide leave action.
  current_tribe_id?: number | null;
  current_tribe_initiative_id?: string | null;
  // #1267: pre-check of the sole-volunteer/leader safeguard (mirrors withdraw's remaining_of_kind).
  // false = the caller is the only active volunteer of the tribe -> self-leave is blocked; route to GP
  // BEFORE the reason form. undefined/null (older backend / non-has_tribe) is treated as "not blocked".
  can_self_leave?: boolean | null;
  // #1950: the dated release, only in the has_tribe case. released_on is a date (YYYY-MM-DD, Brasília); released_via
  // says whether it is the leader's acceptance of the request or the allocation by management.
  released_on?: string | null;
  released_via?: 'leader_review' | 'allocation' | null;
  pending: PendingRequest | null;
  // PR-2 (#2888): the caller's latest self-request, when it expired in the last 14 days and nothing came after it.
  // Absent (older backend) or null = never asked, or asked again since.
  expired?: PendingRequest | null;
  tribes: TribeOption[];
}

// PR-2: who answers and through which channel. null = not read yet (the block waits instead of flashing the fallback).
interface OnboardingContact {
  groupUrl: string | null;
  names: string[];
}

// PR-4: the next General Meeting, as get_next_general_meeting returns it. `date` is a calendar date of the series
// (no timezone shift); `time_start` is the Brasília wall-clock time.
interface NextGeral {
  date: string;
  time_start: string | null;
}

interface Copy {
  ariaLabel: string;
  pickTitle: string;
  pickBody: string;
  // Deadline enforcement: notice in the open picker + closed empty-state.
  deadlineNotice: (date: string) => string;
  windowClosedTitle: string;
  windowClosedBody: string;
  // #1877: a concrete channel, not just "contact the coordination" (a member had to hunt for a phone number).
  windowClosedContact: string;
  tribeLegend: string;
  // #1877: per-option slot badge; a full tribe is shown disabled instead of failing at submit.
  slotsLeft: (n: number) => string;
  tribeFull: string;
  // Onboarding wave 0 (R7): link to /tribe/<id> and the meeting time on each option.
  viewTribe: string;
  viewTribeAria: (title: string) => string;
  watchVideo: string;
  watchVideoAria: (title: string) => string;
  scheduleLabel: string;
  scheduleTbd: string;
  messageLabel: string;
  messagePlaceholder: string;
  charsLeft: (n: number) => string;
  submitHint: string;
  submit: string;
  submitting: string;
  pendingTitle: string;
  pendingBody: (title: string) => string;
  pendingExpires: (date: string) => string;
  pendingExpiryNote: string;
  pendingYourMessage: string;
  // #1255: self-service cancel of a pending request (invitee re-picks a tribe)
  cancelRequest: string;
  cancelConfirmPrompt: string;
  cancelConfirm: string;
  cancelBack: string;
  cancelling: string;
  toastCancelled: string;
  emptyTitle: string;
  emptyBody: string;
  // #1139 ineligibility empty-states
  termTitle: string;
  termBody: string;
  termCta: string;
  hasTribeTitle: string;
  releasedLine: (date: string, via: 'leader_review' | 'allocation') => string;
  hasTribeBody: (title: string | null) => string;
  // #1256: self-service leave (wrong tribe -> leave -> the picker reopens). Reason >= 10 (withdraw guard).
  leaveTribeBody: (title: string | null) => string;
  leaveTribe: string;
  leaveConfirmPrompt: string;
  leaveReasonLabel: string;
  leaveReasonPlaceholder: string;
  leaveReasonHint: (n: number) => string;
  leaveConfirm: string;
  leaving: string;
  leaveBlockedSoleVolunteer: string;
  toastLeft: string;
  toastSent: string;
  toastError: string;
  toastFull: string;
  // PR-2 (#2888): expired request state.
  expiredTitle: string;
  expiredBody: (title: string) => string;
  expiredRetry: string;
  expiredSeeOthers: string;
  expiredUnavailable: (title: string) => string;
  // PR-2: onboarding contact, in the pending, expired and empty states.
  contactLeadPending: string;
  contactLeadExpired: string;
  contactLeadEmpty: string;
  contactPeople: (names: string) => string;
  contactGroup: string;
  contactEmail: string;
  contactResponse: string;
  // PR-4 (#1885): the card of the day of the Term.
  contactLeadPicker: string;
  geralLead: string;
  geralWhen: (date: string, time: string | null) => string;
  geralAgenda: string;
}

// #1877: the Núcleo's official address, the same one the rest of the site already shows.
const COORDINATION_EMAIL = 'nucleoia@pmigo.org.br';

const COPY: Record<string, Copy> = {
  'pt-BR': {
    ariaLabel: 'Pedir para entrar em uma tribo',
    pickTitle: 'Escolha sua tribo de pesquisa',
    pickBody: 'Você concluiu sua entrada no Núcleo. Escolha uma tribo e conte por que quer participar. O líder da tribo confirma seu ingresso.',
    deadlineNotice: (date) => `Prazo para escolher sua tribo: ${date}.`,
    windowClosedTitle: 'O prazo para escolher tribo encerrou',
    windowClosedBody: 'O período para pedir entrada em uma tribo terminou. Escreva para a coordenação do Núcleo para entrar ou trocar de tribo.',
    windowClosedContact: 'Escrever para a coordenação',
    tribeLegend: 'Tribos disponíveis',
    slotsLeft: (n) => `${n} vaga${n === 1 ? '' : 's'}`,
    tribeFull: 'Lotada',
    viewTribe: 'Ver a tribo',
    viewTribeAria: (title) => `Ver a página da tribo ${title} (abre em nova aba)`,
    watchVideo: 'Vídeo da liderança',
    watchVideoAria: (title) => `Vídeo da liderança da tribo ${title} no YouTube (abre em nova aba)`,
    scheduleLabel: 'Reunião',
    scheduleTbd: 'horário a definir',
    messageLabel: 'Por que você quer entrar nesta tribo?',
    messagePlaceholder: 'Conte sua motivação, experiência e o que pode contribuir (mín. 50 caracteres).',
    charsLeft: (n) => (n > 0 ? `Faltam ${n} caractere${n === 1 ? '' : 's'}` : 'Pronto para enviar'),
    submitHint: 'Selecione uma tribo e escreva ao menos 50 caracteres para habilitar o envio.',
    submit: 'Enviar pedido',
    submitting: 'Enviando…',
    pendingTitle: 'Pedido enviado',
    pendingBody: (title) => `Seu pedido para entrar na tribo ${title} foi enviado. Aguardando a confirmação do líder.`,
    pendingExpires: (date) => `Este pedido expira em ${date}.`,
    pendingExpiryNote: 'Se ninguém revisar até lá, o pedido expira e você poderá escolher uma tribo de novo.',
    pendingYourMessage: 'Sua mensagem',
    cancelRequest: 'Escolher outra tribo',
    cancelConfirmPrompt: 'Cancelar este pedido e escolher outra tribo?',
    cancelConfirm: 'Sim, cancelar',
    cancelBack: 'Voltar',
    cancelling: 'Cancelando…',
    toastCancelled: 'Pedido cancelado. Escolha uma tribo.',
    emptyTitle: 'Nenhuma tribo disponível',
    emptyBody: 'Não há tribos abertas para ingresso no momento.',
    termTitle: 'Assine seu termo de voluntário',
    termBody: 'Para escolher uma tribo de pesquisa, você precisa primeiro assinar o Termo de Adesão ao Serviço Voluntário. Assim que ele estiver assinado, a escolha de tribo aparece aqui.',
    termCta: 'Assinar termo de voluntário',
    hasTribeTitle: 'Você já participa de uma tribo',
    releasedLine: (date, via) => `Liberado(a) para participar desde ${date}, ${via === 'leader_review' ? 'quando o líder aceitou o seu pedido' : 'pela alocação da coordenação'}.`,
    hasTribeBody: (title) => title
      ? `Você já faz parte da tribo ${title}. Seu vínculo com esta tribo é anterior ao sistema atual de troca, por isso a mudança é feita pela coordenação. Fale com a coordenação do Núcleo para trocar.`
      : 'Você já participa de uma tribo de pesquisa. Seu vínculo com esta tribo é anterior ao sistema atual de troca, por isso a mudança é feita pela coordenação. Fale com a coordenação do Núcleo para trocar.',
    leaveTribeBody: (title) => title
      ? `Você faz parte da tribo ${title}. Entrou na tribo errada? Você pode sair e escolher outra. Seu histórico, seus pontos e os cards que você já criou continuam registrados no seu nome.`
      : 'Você participa de uma tribo de pesquisa. Entrou na tribo errada? Você pode sair e escolher outra. Seu histórico, seus pontos e os cards que você já criou continuam registrados no seu nome.',
    leaveTribe: 'Sair da tribo',
    leaveConfirmPrompt: 'Ao sair, você poderá escolher outra tribo em seguida. Conte o motivo:',
    leaveReasonLabel: 'Motivo da saída',
    leaveReasonPlaceholder: 'Ex.: escolhi a tribo errada e quero entrar em outra (mín. 10 caracteres).',
    leaveReasonHint: (n) => (n > 0 ? `Faltam ${n} caractere${n === 1 ? '' : 's'}` : 'Pronto para sair'),
    leaveConfirm: 'Sim, sair da tribo',
    leaving: 'Saindo…',
    leaveBlockedSoleVolunteer: 'Nesta tribo você é o único voluntário ativo (ou é o líder dela). Para a tribo não ficar sem responsável, essa saída é feita pela coordenação. Fale com a coordenação do Núcleo para fazer a transição.',
    toastLeft: 'Você saiu da tribo. Agora escolha outra.',
    toastSent: 'Pedido enviado! O líder da tribo vai revisar.',
    toastError: 'Não foi possível enviar. Tente novamente.',
    // #1350: the request RPC now blocks a full tribe with "Tribo lotada (X/Y)". Surface it clearly
    // instead of the generic error, so the researcher picks another tribe.
    toastFull: 'Esta tribo está lotada. Escolha outra tribo.',
    expiredTitle: 'Seu pedido passou do prazo',
    expiredBody: (title) => `Seu pedido para a tribo ${title} passou do prazo sem resposta do líder. Isso não é uma recusa.`,
    expiredRetry: 'Pedir de novo',
    expiredSeeOthers: 'Ver outras tribos',
    expiredUnavailable: (title) => `A tribo ${title} não está recebendo pedidos agora.`,
    contactLeadPending: 'Dúvidas sobre o pedido? Fale com o time de onboarding.',
    contactLeadExpired: 'O time de onboarding escolhe com você.',
    contactLeadEmpty: 'Fale com o time de onboarding para encontrar sua tribo.',
    contactPeople: (names) => `Quem responde: ${names}.`,
    contactGroup: 'Entrar no grupo de WhatsApp do onboarding do Núcleo',
    contactEmail: 'Escrever para o Núcleo',
    contactResponse: 'Resposta em até 3 dias úteis.',
    contactLeadPicker: 'Dúvidas para escolher? Fale com o time de onboarding.',
    geralLead: 'Enquanto isso, venha à próxima Reunião Geral do Núcleo:',
    geralWhen: (date, time) => (time ? `${date}, às ${time} (horário de Brasília)` : date),
    geralAgenda: 'Ver a agenda das Reuniões Gerais',
  },
  'en-US': {
    ariaLabel: 'Request to join a tribe',
    pickTitle: 'Choose your research tribe',
    pickBody: 'You have completed your onboarding. Pick a tribe and tell them why you want to join. The tribe leader confirms your entry.',
    deadlineNotice: (date) => `Deadline to choose your tribe: ${date}.`,
    windowClosedTitle: 'Tribe selection is closed',
    windowClosedBody: 'The window to request a tribe has ended. Write to the Núcleo coordination to join or switch tribes.',
    windowClosedContact: 'Write to the coordination',
    tribeLegend: 'Available tribes',
    slotsLeft: (n) => `${n} spot${n === 1 ? '' : 's'} left`,
    tribeFull: 'Full',
    viewTribe: 'See the tribe',
    viewTribeAria: (title) => `See the ${title} tribe page (opens in a new tab)`,
    watchVideo: 'Video by the tribe lead',
    watchVideoAria: (title) => `Video by the tribe lead of ${title}, on YouTube (opens in a new tab)`,
    scheduleLabel: 'Meeting',
    scheduleTbd: 'time to be defined',
    messageLabel: 'Why do you want to join this tribe?',
    messagePlaceholder: 'Share your motivation, experience and what you can contribute (min. 50 characters).',
    charsLeft: (n) => (n > 0 ? `${n} character${n === 1 ? '' : 's'} to go` : 'Ready to send'),
    submitHint: 'Select a tribe and write at least 50 characters to enable sending.',
    submit: 'Send request',
    submitting: 'Sending…',
    pendingTitle: 'Request sent',
    pendingBody: (title) => `Your request to join the ${title} tribe was sent. Awaiting the leader's confirmation.`,
    pendingExpires: (date) => `This request expires on ${date}.`,
    pendingExpiryNote: 'If no one reviews it by then, the request expires and you can pick a tribe again.',
    pendingYourMessage: 'Your message',
    cancelRequest: 'Choose another tribe',
    cancelConfirmPrompt: 'Cancel this request and choose another tribe?',
    cancelConfirm: 'Yes, cancel',
    cancelBack: 'Back',
    cancelling: 'Cancelling…',
    toastCancelled: 'Request cancelled. Choose a tribe.',
    emptyTitle: 'No tribes available',
    emptyBody: 'There are no tribes open to join right now.',
    termTitle: 'Sign your volunteer term',
    termBody: 'To choose a research tribe, you first need to sign the Volunteer Service Agreement. Once it is signed, tribe selection will appear here.',
    termCta: 'Sign volunteer term',
    hasTribeTitle: 'You are already in a tribe',
    releasedLine: (date, via) => `Cleared to take part since ${date}, ${via === 'leader_review' ? 'when the leader accepted your request' : 'through allocation by the coordination'}.`,
    hasTribeBody: (title) => title
      ? `You are already part of the ${title} tribe. Your link to this tribe predates the current self-service switch, so the change is handled by the coordination. Contact the Núcleo coordination to switch.`
      : 'You are already part of a research tribe. Your link to this tribe predates the current self-service switch, so the change is handled by the coordination. Contact the Núcleo coordination to switch.',
    leaveTribeBody: (title) => title
      ? `You are part of the ${title} tribe. Joined the wrong one? You can leave and pick another. Your history, points and the cards you created stay in your name.`
      : 'You are part of a research tribe. Joined the wrong one? You can leave and pick another. Your history, points and the cards you created stay in your name.',
    leaveTribe: 'Leave tribe',
    leaveConfirmPrompt: 'After leaving, you can pick another tribe right away. Tell us why:',
    leaveReasonLabel: 'Reason for leaving',
    leaveReasonPlaceholder: 'e.g. I picked the wrong tribe and want to join another (min. 10 characters).',
    leaveReasonHint: (n) => (n > 0 ? `${n} character${n === 1 ? '' : 's'} to go` : 'Ready to leave'),
    leaveConfirm: 'Yes, leave tribe',
    leaving: 'Leaving…',
    leaveBlockedSoleVolunteer: 'In this tribe you are the only active volunteer (or you are its leader). So the tribe is not left without anyone in charge, this exit is handled by the coordination. Contact the Núcleo coordination to make the transition.',
    toastLeft: 'You left the tribe. Now pick another one.',
    toastSent: 'Request sent! The tribe leader will review it.',
    toastError: 'Could not send. Please try again.',
    toastFull: 'This tribe is full. Please choose another tribe.',
    expiredTitle: 'Your request passed its deadline',
    expiredBody: (title) => `Your request to join the ${title} tribe passed its deadline without a reply from the leader. This is not a rejection.`,
    expiredRetry: 'Request again',
    expiredSeeOthers: 'See other tribes',
    expiredUnavailable: (title) => `The ${title} tribe is not taking requests right now.`,
    contactLeadPending: 'Questions about your request? Talk to the onboarding team.',
    contactLeadExpired: 'The onboarding team will choose with you.',
    contactLeadEmpty: 'Talk to the onboarding team to find your tribe.',
    contactPeople: (names) => `Who answers: ${names}.`,
    contactGroup: 'Join the Hub onboarding WhatsApp group',
    contactEmail: 'Write to the Núcleo',
    contactResponse: 'Reply within 3 business days.',
    contactLeadPicker: 'Not sure which one to choose? Talk to the onboarding team.',
    geralLead: 'Meanwhile, join the next Núcleo General Meeting:',
    geralWhen: (date, time) => (time ? `${date}, at ${time} (Brasília time)` : date),
    geralAgenda: 'See the General Meetings agenda',
  },
  'es-LATAM': {
    ariaLabel: 'Solicitar ingreso a una tribu',
    pickTitle: 'Elige tu tribu de investigación',
    pickBody: 'Completaste tu ingreso al Núcleo. Elige una tribu y cuenta por qué quieres participar. El líder de la tribu confirma tu ingreso.',
    deadlineNotice: (date) => `Plazo para elegir tu tribu: ${date}.`,
    windowClosedTitle: 'El plazo para elegir tribu terminó',
    windowClosedBody: 'El período para solicitar entrada a una tribu finalizó. Escribe a la coordinación del Núcleo para entrar o cambiar de tribu.',
    windowClosedContact: 'Escribir a la coordinación',
    tribeLegend: 'Tribus disponibles',
    slotsLeft: (n) => `${n} cupo${n === 1 ? '' : 's'}`,
    tribeFull: 'Llena',
    viewTribe: 'Ver la tribu',
    viewTribeAria: (title) => `Ver la página de la tribu ${title} (se abre en una pestaña nueva)`,
    watchVideo: 'Video del liderazgo',
    watchVideoAria: (title) => `Video del liderazgo de la tribu ${title} en YouTube (se abre en una pestaña nueva)`,
    scheduleLabel: 'Reunión',
    scheduleTbd: 'horario por definir',
    messageLabel: '¿Por qué quieres entrar en esta tribu?',
    messagePlaceholder: 'Cuenta tu motivación, experiencia y lo que puedes aportar (mín. 50 caracteres).',
    charsLeft: (n) => (n > 0 ? `Faltan ${n} carácter${n === 1 ? '' : 'es'}` : 'Listo para enviar'),
    submitHint: 'Selecciona una tribu y escribe al menos 50 caracteres para habilitar el envío.',
    submit: 'Enviar solicitud',
    submitting: 'Enviando…',
    pendingTitle: 'Solicitud enviada',
    pendingBody: (title) => `Tu solicitud para entrar en la tribu ${title} fue enviada. Esperando la confirmación del líder.`,
    pendingExpires: (date) => `Esta solicitud expira el ${date}.`,
    pendingExpiryNote: 'Si nadie la revisa para entonces, la solicitud expira y podrás elegir una tribu de nuevo.',
    pendingYourMessage: 'Tu mensaje',
    cancelRequest: 'Elegir otra tribu',
    cancelConfirmPrompt: '¿Cancelar esta solicitud y elegir otra tribu?',
    cancelConfirm: 'Sí, cancelar',
    cancelBack: 'Volver',
    cancelling: 'Cancelando…',
    toastCancelled: 'Solicitud cancelada. Elige una tribu.',
    emptyTitle: 'No hay tribus disponibles',
    emptyBody: 'No hay tribus abiertas para unirse en este momento.',
    termTitle: 'Firma tu término de voluntariado',
    termBody: 'Para elegir una tribu de investigación, primero debes firmar el Término de Adhesión al Servicio Voluntario. Una vez firmado, la elección de tribu aparecerá aquí.',
    termCta: 'Firmar término de voluntariado',
    hasTribeTitle: 'Ya participas en una tribu',
    releasedLine: (date, via) => `Habilitado(a) para participar desde el ${date}, ${via === 'leader_review' ? 'cuando el líder aceptó tu solicitud' : 'por asignación de la coordinación'}.`,
    hasTribeBody: (title) => title
      ? `Ya formas parte de la tribu ${title}. Tu vínculo con esta tribu es anterior al sistema actual de cambio, por eso la coordinación se encarga. Contacta a la coordinación del Núcleo para cambiar.`
      : 'Ya participas en una tribu de investigación. Tu vínculo con esta tribu es anterior al sistema actual de cambio, por eso la coordinación se encarga. Contacta a la coordinación del Núcleo para cambiar.',
    leaveTribeBody: (title) => title
      ? `Formas parte de la tribu ${title}. ¿Entraste en la tribu equivocada? Puedes salir y elegir otra. Tu historial, tus puntos y las tarjetas que creaste quedan registrados a tu nombre.`
      : 'Participas en una tribu de investigación. ¿Entraste en la tribu equivocada? Puedes salir y elegir otra. Tu historial, tus puntos y las tarjetas que creaste quedan registrados a tu nombre.',
    leaveTribe: 'Salir de la tribu',
    leaveConfirmPrompt: 'Al salir, podrás elegir otra tribu enseguida. Cuéntanos el motivo:',
    leaveReasonLabel: 'Motivo de la salida',
    leaveReasonPlaceholder: 'Ej.: elegí la tribu equivocada y quiero entrar en otra (mín. 10 caracteres).',
    leaveReasonHint: (n) => (n > 0 ? `Faltan ${n} carácter${n === 1 ? '' : 'es'}` : 'Listo para salir'),
    leaveConfirm: 'Sí, salir de la tribu',
    leaving: 'Saliendo…',
    leaveBlockedSoleVolunteer: 'En esta tribu eres el único voluntario activo (o eres su líder). Para que la tribu no quede sin responsable, esta salida la gestiona la coordinación. Contacta a la coordinación del Núcleo para hacer la transición.',
    toastLeft: 'Saliste de la tribu. Ahora elige otra.',
    toastSent: '¡Solicitud enviada! El líder de la tribu la revisará.',
    toastError: 'No se pudo enviar. Inténtalo de nuevo.',
    toastFull: 'Esta tribu está llena. Elige otra tribu.',
    expiredTitle: 'Tu solicitud pasó del plazo',
    expiredBody: (title) => `Tu solicitud para entrar en la tribu ${title} pasó del plazo sin respuesta del líder. Esto no es un rechazo.`,
    expiredRetry: 'Solicitar de nuevo',
    expiredSeeOthers: 'Ver otras tribus',
    expiredUnavailable: (title) => `La tribu ${title} no está recibiendo solicitudes ahora.`,
    contactLeadPending: '¿Dudas sobre tu solicitud? Habla con el equipo de onboarding.',
    contactLeadExpired: 'El equipo de onboarding elige contigo.',
    contactLeadEmpty: 'Habla con el equipo de onboarding para encontrar tu tribu.',
    contactPeople: (names) => `Quién responde: ${names}.`,
    contactGroup: 'Entrar al grupo de WhatsApp de onboarding del Núcleo',
    contactEmail: 'Escribir al Núcleo',
    contactResponse: 'Respuesta en hasta 3 días hábiles.',
    contactLeadPicker: '¿Dudas para elegir? Habla con el equipo de onboarding.',
    geralLead: 'Mientras tanto, ven a la próxima Reunión General del Núcleo:',
    geralWhen: (date, time) => (time ? `${date}, a las ${time} (hora de Brasilia)` : date),
    geralAgenda: 'Ver la agenda de las Reuniones Generales',
  },
};

interface Props {
  lang?: string;
}

function joinNames(names: string[], lang: string): string {
  try {
    return new (Intl as any).ListFormat(lang, { style: 'long', type: 'conjunction' }).format(names);
  } catch {
    return names.join(', ');
  }
}

// PR-2: the onboarding contact, shared by the pending, expired and empty states. The group invite comes from
// get_community_group_link and is never in the bundle (#740); the phone notice sits next to it (#2908).
function ContactBlock({ lead, contact, copy, lang }: { lead: string; contact: OnboardingContact; copy: Copy; lang: string }) {
  const { groupUrl, names } = contact;
  return (
    <div className="mt-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface)] p-3">
      <p className="text-sm font-semibold text-[var(--text-primary)]">{lead}</p>
      {names.length > 0 && (
        <p className="text-xs text-[var(--text-secondary)] mt-1">{copy.contactPeople(joinNames(names, lang))}</p>
      )}
      {groupUrl && (
        <>
          <p className="text-xs text-[var(--text-secondary)] mt-1.5 leading-relaxed">{phoneVisibleNotice(lang)}</p>
          <a
            href={groupUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-2 inline-flex items-center min-h-[44px] px-4 rounded-lg bg-emerald-600 text-white text-sm font-bold no-underline hover:bg-emerald-700"
          >
            {copy.contactGroup} →
          </a>
          <p className="text-xs text-[var(--text-secondary)] mt-1.5">{copy.contactResponse}</p>
        </>
      )}
      {!groupUrl && (
        <a
          href={`mailto:${COORDINATION_EMAIL}`}
          className="mt-2 inline-flex items-center min-h-[44px] text-sm font-semibold text-teal underline underline-offset-2 break-all"
        >
          {copy.contactEmail}: {COORDINATION_EMAIL}
        </a>
      )}
    </div>
  );
}

// PR-4: the Geral series stores a calendar date; render it as is (UTC noon, UTC formatting), never shifted by the
// viewer's timezone, as get_next_general_meeting asks of its consumers.
function formatGeralDate(date: string, lang: string): string {
  try {
    return new Date(`${date}T12:00:00Z`).toLocaleDateString(lang, { weekday: 'long', day: '2-digit', month: '2-digit', timeZone: 'UTC' });
  } catch {
    return date;
  }
}

function GeralLine({ geral, copy, lang }: { geral: NextGeral; copy: Copy; lang: string }) {
  const lp = (typeof window !== 'undefined' && (window as any).__LANG_PREFIX) || '';
  const time = geral.time_start ? geral.time_start.slice(0, 5) : null;
  return (
    <div className="mt-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface)] p-3">
      <p className="text-sm font-semibold text-[var(--text-primary)]">{copy.geralLead}</p>
      <p className="text-xs text-[var(--text-secondary)] mt-1">{copy.geralWhen(formatGeralDate(geral.date, lang), time)}</p>
      <a
        href={`${lp}/reunioes-gerais`}
        className="mt-1 inline-flex items-center min-h-[44px] text-sm font-semibold text-teal underline underline-offset-2"
      >
        {copy.geralAgenda} →
      </a>
    </div>
  );
}

export default function TribeRequestBlock({ lang = 'pt-BR' }: Props) {
  const copy = COPY[lang] || COPY['pt-BR'];
  const [ctx, setCtx] = useState<Context | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // #1255: inline confirm + in-flight state for cancelling a pending request (no native dialog).
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  // #1256: inline confirm + reason + in-flight + sole-volunteer block for leaving the current tribe.
  const [confirmingLeave, setConfirmingLeave] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [leaveReason, setLeaveReason] = useState('');
  const [leaveBlocked, setLeaveBlocked] = useState<string | null>(null);
  // R7: public profile per tribe_id. null = not read (or the read failed): the option then shows no time.
  const [profiles, setProfiles] = useState<Map<number, TribePublicProfile> | null>(null);
  // #1877: pitch video per tribe_id, only of a leader who consented. A tribe missing here shows no link.
  const [videos, setVideos] = useState<Map<number, string>>(new Map());
  // PR-2: onboarding contact (null until read) and whether the expired state gave way to the picker.
  const [contact, setContact] = useState<OnboardingContact | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // PR-4: next General Meeting for the card of the day of the Term (null = not read, or none ahead).
  const [nextGeral, setNextGeral] = useState<NextGeral | null>(null);

  const getSb = useCallback(() => (window as any).navGetSb?.(), []);

  // PR-2: both reads are non-blocking; a failed one reads as "nothing to show" (no names, no group link).
  const loadContact = useCallback(async (sb: any) => {
    const [groupRes, peopleRes] = await Promise.all([
      sb.rpc('get_community_group_link', { p_group: 'onboarding' }).then((r: any) => r, () => null),
      sb.rpc('get_onboarding_contacts').then((r: any) => r, () => null),
    ]);
    const groupUrl = groupRes?.data?.success && typeof groupRes.data.whatsapp_url === 'string' ? groupRes.data.whatsapp_url : null;
    const names = Array.isArray(peopleRes?.data)
      ? (peopleRes.data as any[]).map((c) => (typeof c?.name === 'string' ? c.name.trim() : '')).filter(Boolean)
      : [];
    setContact({ groupUrl, names });
  }, []);

  // PR-4: a failed read shows no meeting line at all, rather than a wrong one.
  const loadNextGeral = useCallback(async (sb: any) => {
    const res = await sb.rpc('get_next_general_meeting').then((r: any) => r, () => null);
    const d = res?.data;
    if (d && typeof d.date === 'string') {
      setNextGeral({ date: d.date, time_start: typeof d.time_start === 'string' ? d.time_start : null });
    }
  }, []);

  // #1877: same reader as the home (get_public_line_leaders), never tribes.video_url: consent and the YouTube
  // format are decided there. A failed read shows no video link.
  const loadVideos = useCallback(async (sb: any) => {
    const res = await sb.rpc('get_public_line_leaders').then((r: any) => r, () => null);
    if (res?.error || !Array.isArray(res?.data)) return;
    setVideos(new Map((res.data as any[])
      .filter((l) => typeof l?.video_url === 'string' && l.video_url !== '')
      .map((l) => [l.tribe_id, l.video_url])));
  }, []);

  const load = useCallback(async () => {
    const sb = getSb();
    if (!sb) return;
    const { data, error } = await sb.rpc('get_my_tribe_request_context');
    if (error || !data || typeof data !== 'object') return;
    const next = data as Context;
    setCtx(next);
    // PR-2/PR-4: the contact only where it is shown: pending, and every state of who has the Term and no tribe
    // (picker, expired, empty). The next General Meeting only on the card of the day of the Term.
    if (next.pending || next.eligible) loadContact(sb);
    if (next.eligible) loadNextGeral(sb);
    // R7: only when the picker will render, and without blocking it (the time fills in after).
    if (next.eligible && !next.pending && Array.isArray(next.tribes) && next.tribes.length > 0) {
      const { data: rows, error: profErr } = await sb.rpc('get_tribe_public_profiles');
      if (!profErr && Array.isArray(rows)) {
        setProfiles(new Map((rows as TribePublicProfile[]).map((p) => [p.tribe_id, p])));
      }
      loadVideos(sb);
    }
  }, [getSb, loadContact, loadNextGeral, loadVideos]);

  // Boot like the sibling islands: wait for the nav member, then load once.
  useEffect(() => {
    const boot = () => {
      const m = (window as any).navGetMember?.();
      if (m) load();
      else setTimeout(boot, 500);
    };
    boot();
  }, [load]);

  const remaining = Math.max(0, MIN_MESSAGE - message.trim().length);
  const canSubmit = selected != null && remaining === 0 && !submitting;

  const submit = useCallback(async () => {
    const sb = getSb();
    if (!sb || selected == null || message.trim().length < MIN_MESSAGE || submitting) return;
    setSubmitting(true);
    try {
      const { data, error } = await sb.rpc('request_tribe_assignment', {
        p_tribe_id: selected,
        p_message: message.trim(),
      });
      if (error || (data && data.ok === false)) throw new Error(error?.message || 'failed');
      (window as any).toast?.(copy.toastSent, 'success');
      setMessage('');
      setSelected(null);
      setPickerOpen(false);
      await load(); // re-read -> now shows the pending state
    } catch (e) {
      // #1350: the request RPC blocks a full tribe ("Tribo lotada (X/Y)"). Show that specific,
      // actionable message instead of the generic "try again" (the picker stays so they re-pick).
      const msg = e instanceof Error ? e.message : '';
      (window as any).toast?.(/lotad/i.test(msg) ? copy.toastFull : copy.toastError, 'error');
    } finally {
      setSubmitting(false);
    }
  }, [getSb, selected, message, submitting, copy, load]);

  // #1255: cancel the pending self-request so the picker reopens (re-request is immediate; the
  // wrong-tribe request never produced a contribution, so nothing material is lost).
  const cancel = useCallback(async () => {
    const sb = getSb();
    const invitationId = ctx?.pending?.invitation_id;
    if (!sb || !invitationId || cancelling) return;
    setCancelling(true);
    try {
      const { data, error } = await sb.rpc('cancel_tribe_request', {
        p_invitation_id: invitationId,
      });
      if (error || (data && data.ok === false)) throw new Error(error?.message || 'failed');
      (window as any).toast?.(copy.toastCancelled, 'success');
      setConfirmingCancel(false);
      await load(); // re-read -> pending clears, picker reappears
    } catch {
      (window as any).toast?.(copy.toastError, 'error');
    } finally {
      setCancelling(false);
    }
  }, [getSb, ctx, cancelling, copy, load]);

  // #1256: leave the current tribe (wrong-tribe fix) -> revokes the engagement, the bridge demotion
  // trigger clears members.tribe_id, and the picker reopens on re-load. The sole-volunteer/leader
  // safeguard (withdraw returns `remaining_of_kind`) is surfaced as a GP-routing message, not a toast.
  const leaveReasonRemaining = Math.max(0, LEAVE_MIN_REASON - leaveReason.trim().length);
  const leave = useCallback(async () => {
    const sb = getSb();
    const initiativeId = ctx?.current_tribe_initiative_id;
    if (!sb || !initiativeId || leaving || leaveReason.trim().length < LEAVE_MIN_REASON) return;
    setLeaving(true);
    setLeaveBlocked(null);
    try {
      const { data, error } = await sb.rpc('withdraw_from_initiative', {
        p_initiative_id: initiativeId,
        p_reason: leaveReason.trim(),
      });
      if (error) throw new Error(error.message);
      // sole-volunteer / leader safeguard: structured block, not a failure -> explain + route to GP.
      if (data && typeof data.remaining_of_kind === 'number') {
        setLeaveBlocked(copy.leaveBlockedSoleVolunteer);
        return;
      }
      if (!data || data.ok !== true) throw new Error(data?.error || 'failed');
      (window as any).toast?.(copy.toastLeft, 'success');
      setConfirmingLeave(false);
      setLeaveReason('');
      await load(); // re-read -> tribe_id cleared, picker reappears
    } catch {
      (window as any).toast?.(copy.toastError, 'error');
    } finally {
      setLeaving(false);
    }
  }, [getSb, ctx, leaving, leaveReason, copy, load]);

  // PR-2 (#2888): "Request again" reopens the picker with the same tribe and the previous message; the send is
  // the same request_tribe_assignment. A tribe that is full or out of self-service is not pre-selected.
  const retryExpired = useCallback(() => {
    const exp = ctx?.expired;
    if (!exp) return;
    const option = (ctx?.tribes || []).find((t) => t.tribe_id === exp.tribe_id);
    const open = !!option && !(typeof option.slots_left === 'number' && option.slots_left <= 0);
    setSelected(open ? exp.tribe_id : null);
    setMessage(exp.message || '');
    setPickerOpen(true);
  }, [ctx]);

  const seeOtherTribes = useCallback(() => {
    setSelected(null);
    setPickerOpen(true);
  }, []);

  if (!ctx) return null; // loading / not hydrated

  // Pending state — the request was already sent, awaiting the leader.
  if (ctx.pending) {
    return (
      <section role="region" aria-label={copy.ariaLabel} className="mb-6">
        <div className="rounded-2xl border border-amber-300/60 bg-amber-50 dark:bg-amber-950/20 p-5">
          <div className="flex items-start gap-3">
            <svg className="w-6 h-6 text-amber-600 flex-shrink-0" fill="none" viewBox="0 0 24 24" strokeWidth="1.8" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
            </svg>
            <div className="flex-1 min-w-0">
              <h2 className="text-base font-extrabold text-navy dark:text-amber-200">{copy.pendingTitle}</h2>
              <p className="text-sm text-[var(--text-secondary)] mt-1.5 leading-relaxed">{copy.pendingBody(ctx.pending.title)}</p>
              {ctx.pending.expires_at && (
                <p className="text-xs text-[var(--text-secondary)] mt-1.5">
                  {copy.pendingExpires(formatDate(ctx.pending.expires_at, lang))} {copy.pendingExpiryNote}
                </p>
              )}
              <div className="mt-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface)] p-3">
                <p className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wide">{copy.pendingYourMessage}</p>
                <p className="text-sm text-[var(--text-primary)] mt-1 whitespace-pre-wrap break-words">{ctx.pending.message}</p>
              </div>
              {/* #1255: self-service cancel — picked the wrong tribe? cancel + re-pick, no 72h wait. */}
              <div className="mt-3">
                {!confirmingCancel ? (
                  <button
                    type="button"
                    onClick={() => setConfirmingCancel(true)}
                    className="min-h-[44px] px-4 rounded-lg border border-amber-400/70 text-navy dark:text-amber-200 text-sm font-bold cursor-pointer hover:bg-amber-100/60 dark:hover:bg-amber-900/30"
                  >
                    {copy.cancelRequest}
                  </button>
                ) : (
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <p className="text-sm font-semibold text-[var(--text-primary)]">{copy.cancelConfirmPrompt}</p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={cancel}
                        disabled={cancelling}
                        aria-disabled={cancelling}
                        className="min-h-[44px] px-4 rounded-lg bg-amber-600 text-white text-sm font-bold cursor-pointer hover:bg-amber-700 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {cancelling ? copy.cancelling : copy.cancelConfirm}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingCancel(false)}
                        disabled={cancelling}
                        className="min-h-[44px] px-4 rounded-lg border border-[var(--border-subtle)] text-[var(--text-primary)] text-sm font-bold cursor-pointer hover:bg-[var(--surface-hover)] disabled:opacity-50"
                      >
                        {copy.cancelBack}
                      </button>
                    </div>
                    <span role="status" aria-live="assertive" className="sr-only">{cancelling ? copy.cancelling : ''}</span>
                  </div>
                )}
              </div>
              {contact && <ContactBlock lead={copy.contactLeadPending} contact={contact} copy={copy} lang={lang} />}
              {nextGeral && <GeralLine geral={nextGeral} copy={copy} lang={lang} />}
            </div>
          </div>
        </div>
      </section>
    );
  }

  // Not eligible — render an explicit empty-state naming the reason + next step, never a blank block.
  // #1139: the dominant case at the C4 kickoff is `pending_term` (37 researchers without a signed term).
  if (!ctx.eligible) {
    if (ctx.ineligible_reason === 'pending_term') {
      const langPrefix = (typeof window !== 'undefined' && (window as any).__LANG_PREFIX) || '';
      return (
        <section role="region" aria-label={copy.ariaLabel} className="mb-6">
          <div className="rounded-2xl border border-amber-300/60 bg-amber-50 dark:bg-amber-950/20 p-5">
            <h2 className="text-base font-extrabold text-navy dark:text-amber-200">{copy.termTitle}</h2>
            <p className="text-sm text-[var(--text-secondary)] mt-1.5 leading-relaxed">{copy.termBody}</p>
            <a
              href={`${langPrefix}/volunteer-agreement`}
              className="mt-3 inline-flex items-center min-h-[44px] px-4 rounded-lg bg-navy text-white text-sm font-bold no-underline hover:opacity-90"
            >
              {copy.termCta}
            </a>
          </div>
        </section>
      );
    }
    if (ctx.ineligible_reason === 'window_closed') {
      // Deadline enforcement: the tribe-choice window closed. Route to coordination (server also blocks
      // the request RPC, so this is the honest state, not a soft-hide).
      return (
        <section role="region" aria-label={copy.ariaLabel} className="mb-6">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface)] p-5">
            <h2 className="text-base font-extrabold text-navy dark:text-teal">{copy.windowClosedTitle}</h2>
            <p className="text-sm text-[var(--text-secondary)] mt-1.5 leading-relaxed">{copy.windowClosedBody}</p>
            <a
              href={`mailto:${COORDINATION_EMAIL}`}
              className="mt-3 inline-flex items-center min-h-[44px] px-4 rounded-lg bg-navy text-white text-sm font-bold no-underline hover:opacity-90 break-all"
            >
              {copy.windowClosedContact}: {COORDINATION_EMAIL}
            </a>
          </div>
        </section>
      );
    }
    if (ctx.ineligible_reason === 'has_tribe') {
      // #1256: offer self-service leave only when there is an ACTIVE engagement to withdraw from.
      // Legacy-only tribe_id (no initiative_id) falls back to the "contact coordination" message.
      const canLeave = !!ctx.current_tribe_initiative_id;
      // #1267: sole-volunteer/leader pre-check. Server says the withdraw would block (can_self_leave=false)
      // -> show the GP-routing message in place of the button, so the reason form never appears. Strict
      // === false so undefined/null (older backend) still allows the button; the withdraw RPC remains the
      // authoritative gate (the leave() handler still catches remaining_of_kind as defense-in-depth).
      const blockedSole = canLeave && ctx.can_self_leave === false;
      return (
        <section role="region" aria-label={copy.ariaLabel} className="mb-6">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface)] p-5">
            <h2 className="text-base font-extrabold text-navy dark:text-teal">{copy.hasTribeTitle}</h2>
            {ctx.released_on && ctx.released_via && (
              <p data-released className="text-sm font-semibold text-teal-800 dark:text-teal-200 mt-1.5">
                ✅ {copy.releasedLine(formatDay(ctx.released_on, lang), ctx.released_via)}
              </p>
            )}
            {!canLeave ? (
              <p className="text-sm text-[var(--text-secondary)] mt-1.5 leading-relaxed">{copy.hasTribeBody(ctx.current_tribe_title || null)}</p>
            ) : blockedSole ? (
              <p className="text-sm text-[var(--text-secondary)] mt-1.5 leading-relaxed">{copy.leaveBlockedSoleVolunteer}</p>
            ) : (
              <>
                <p className="text-sm text-[var(--text-secondary)] mt-1.5 leading-relaxed">{copy.leaveTribeBody(ctx.current_tribe_title || null)}</p>
                <div className="mt-3">
                  {!confirmingLeave ? (
                    <button
                      type="button"
                      onClick={() => { setConfirmingLeave(true); setLeaveBlocked(null); }}
                      className="min-h-[44px] px-4 rounded-lg border border-[var(--border-subtle)] text-navy dark:text-teal text-sm font-bold cursor-pointer hover:bg-[var(--surface-hover)]"
                    >
                      {copy.leaveTribe}
                    </button>
                  ) : (
                    <div className="flex flex-col gap-2">
                      <p className="text-sm font-semibold text-[var(--text-primary)]">{copy.leaveConfirmPrompt}</p>
                      <label htmlFor="leave-tribe-reason" className="sr-only">{copy.leaveReasonLabel}</label>
                      <textarea
                        id="leave-tribe-reason"
                        value={leaveReason}
                        onChange={(e) => setLeaveReason(e.target.value)}
                        placeholder={copy.leaveReasonPlaceholder}
                        rows={3}
                        maxLength={500}
                        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface)] p-3 text-sm text-[var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-teal/50"
                      />
                      <p className="text-xs text-[var(--text-secondary)]" aria-live="polite">{copy.leaveReasonHint(leaveReasonRemaining)}</p>
                      {leaveBlocked && (
                        <p role="alert" className="text-sm font-semibold text-red-700 dark:text-red-300">{leaveBlocked}</p>
                      )}
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={leave}
                          disabled={leaving || leaveReason.trim().length < LEAVE_MIN_REASON}
                          aria-disabled={leaving || leaveReason.trim().length < LEAVE_MIN_REASON}
                          className="min-h-[44px] px-4 rounded-lg bg-red-600 text-white text-sm font-bold cursor-pointer hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {leaving ? copy.leaving : copy.leaveConfirm}
                        </button>
                        <button
                          type="button"
                          onClick={() => { setConfirmingLeave(false); setLeaveBlocked(null); }}
                          disabled={leaving}
                          className="min-h-[44px] px-4 rounded-lg border border-[var(--border-subtle)] text-[var(--text-primary)] text-sm font-bold cursor-pointer hover:bg-[var(--surface-hover)] disabled:opacity-50"
                        >
                          {copy.cancelBack}
                        </button>
                      </div>
                      <span role="status" aria-live="assertive" className="sr-only">{leaving ? copy.leaving : ''}</span>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </section>
      );
    }
    // inactive / no_member / unknown — the member is not expecting a picker; stay quiet (no noise).
    return null;
  }

  // PR-2 (#2888): the last self-request expired. Say so before the picker: it is not a rejection, and the way back
  // is one click. "Request again" only when that tribe can still take the request.
  if (ctx.expired && !pickerOpen) {
    const exp = ctx.expired;
    const hasTribes = Array.isArray(ctx.tribes) && ctx.tribes.length > 0;
    const option = hasTribes ? ctx.tribes.find((t) => t.tribe_id === exp.tribe_id) : undefined;
    const sameOpen = !!option && !(typeof option.slots_left === 'number' && option.slots_left <= 0);
    return (
      <section role="region" aria-label={copy.ariaLabel} className="mb-6">
        <div className="rounded-2xl border border-amber-300/60 bg-amber-50 dark:bg-amber-950/20 p-5">
          <h2 className="text-base font-extrabold text-navy dark:text-amber-200">{copy.expiredTitle}</h2>
          <p className="text-sm text-[var(--text-secondary)] mt-1.5 leading-relaxed">{copy.expiredBody(exp.title)}</p>
          {!sameOpen && (
            <p className="text-xs text-[var(--text-secondary)] mt-1.5">{copy.expiredUnavailable(exp.title)}</p>
          )}
          {contact && <ContactBlock lead={copy.contactLeadExpired} contact={contact} copy={copy} lang={lang} />}
          <div className="mt-3 flex flex-wrap gap-2">
            {sameOpen && (
              <button
                type="button"
                onClick={retryExpired}
                className="min-h-[44px] px-4 rounded-lg bg-teal text-white text-sm font-bold cursor-pointer hover:bg-teal/90"
              >
                {copy.expiredRetry}
              </button>
            )}
            {hasTribes && (
              <button
                type="button"
                onClick={seeOtherTribes}
                className="min-h-[44px] px-4 rounded-lg border border-amber-400/70 text-navy dark:text-amber-200 text-sm font-bold cursor-pointer hover:bg-amber-100/60 dark:hover:bg-amber-900/30"
              >
                {copy.expiredSeeOthers}
              </button>
            )}
          </div>
          {nextGeral && <GeralLine geral={nextGeral} copy={copy} lang={lang} />}
        </div>
      </section>
    );
  }

  // Eligible but zero selectable tribes = platform-config gap, not a normal state: don't go blank.
  if (!ctx.tribes || ctx.tribes.length === 0) {
    return (
      <section role="region" aria-label={copy.ariaLabel} className="mb-6">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface)] p-5">
          <h2 className="text-base font-extrabold text-navy dark:text-teal">{copy.emptyTitle}</h2>
          <p className="text-sm text-[var(--text-secondary)] mt-1.5 leading-relaxed">{copy.emptyBody}</p>
          {contact && <ContactBlock lead={copy.contactLeadEmpty} contact={contact} copy={copy} lang={lang} />}
          {nextGeral && <GeralLine geral={nextGeral} copy={copy} lang={lang} />}
        </div>
      </section>
    );
  }

  // Picker — eligible researcher without a tribe.
  const pickerLangPrefix = (typeof window !== 'undefined' && (window as any).__LANG_PREFIX) || '';

  return (
    <section role="region" aria-label={copy.ariaLabel} className="mb-6">
      <div className="rounded-2xl border border-teal/40 bg-teal/5 p-5">
        <h2 className="text-base font-extrabold text-navy dark:text-teal">{copy.pickTitle}</h2>
        <p className="text-sm text-[var(--text-secondary)] mt-1.5 leading-relaxed">{copy.pickBody}</p>
        {ctx.deadline && (
          <p className="mt-2 text-xs font-semibold text-navy dark:text-teal">{copy.deadlineNotice(formatDeadline(ctx.deadline, lang))}</p>
        )}

        <fieldset className="mt-4">
          <legend className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wide mb-2">{copy.tribeLegend}</legend>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {ctx.tribes.map((tr) => {
              const full = typeof tr.slots_left === 'number' && tr.slots_left <= 0;
              // R7: time only from a profile that was actually read; "to be defined" only when it has no slots.
              const profile = profiles?.get(tr.tribe_id);
              const schedule = profile ? (formatMeetingSlots(profile.slots, lang) || copy.scheduleTbd) : '';
              const video = videos.get(tr.tribe_id);
              return (
              <div
                key={tr.tribe_id}
                className={`rounded-lg border transition-colors focus-within:ring-2 focus-within:ring-teal/50 ${
                  full
                    ? 'border-[var(--border-subtle)]'
                    : selected === tr.tribe_id
                      ? 'border-teal bg-teal/10'
                      : 'border-[var(--border-subtle)] hover:bg-[var(--surface-hover)]'
                }`}
              >
              <label
                className={`flex items-center gap-2 min-h-[44px] px-3 ${full ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
              >
                <input
                  type="radio"
                  name="tribe-request"
                  value={tr.tribe_id}
                  checked={selected === tr.tribe_id}
                  disabled={full}
                  onChange={() => setSelected(tr.tribe_id)}
                  className="accent-teal"
                />
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-semibold text-[var(--text-primary)]">{tr.title}</span>
                  {schedule && (
                    <span className="block text-xs text-[var(--text-secondary)]">{copy.scheduleLabel}: {schedule}</span>
                  )}
                </span>
                {typeof tr.slots_left === 'number' && (
                  <span className={`text-xs font-semibold whitespace-nowrap ${full ? 'text-[var(--text-muted)]' : 'text-teal'}`}>
                    {full ? copy.tribeFull : copy.slotsLeft(tr.slots_left)}
                  </span>
                )}
              </label>
              {/* Outside the label, so following the link never toggles the radio. New tab, so the
                  motivation already typed below is not lost. Shown for a full tribe too: reading it is
                  still useful, and the radio stays disabled. */}
              <div className="flex flex-wrap gap-x-4 px-3">
              <a
                href={`${pickerLangPrefix}/tribe/${tr.tribe_id}`}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={copy.viewTribeAria(tr.title)}
                className="flex items-center min-h-[44px] text-xs font-semibold text-teal underline underline-offset-2 hover:opacity-80"
              >
                {copy.viewTribe}
              </a>
              {video && (
                <a
                  href={video}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={copy.watchVideoAria(tr.title)}
                  className="flex items-center min-h-[44px] text-xs font-semibold text-teal underline underline-offset-2 hover:opacity-80"
                >
                  {copy.watchVideo}
                </a>
              )}
              </div>
              </div>
              );
            })}
          </div>
        </fieldset>

        <div className="mt-4">
          <label htmlFor="tribe-request-message" className="block text-sm font-semibold text-[var(--text-primary)]">
            {copy.messageLabel}
          </label>
          <textarea
            id="tribe-request-message"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={copy.messagePlaceholder}
            rows={4}
            maxLength={2000}
            className="mt-1.5 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface)] p-3 text-sm text-[var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-teal/50"
          />
          <p className="mt-1 text-xs text-[var(--text-secondary)]" aria-live="polite">{copy.charsLeft(remaining)}</p>
        </div>

        <div className="mt-3">
          <button
            type="button"
            onClick={submit}
            disabled={!canSubmit}
            aria-disabled={!canSubmit}
            aria-describedby="tribe-request-hint"
            className="min-h-[44px] px-4 rounded-lg bg-teal text-white text-sm font-bold cursor-pointer hover:bg-teal/90 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {submitting ? copy.submitting : copy.submit}
          </button>
          {/* Names what's still missing so the disabled state never reads as "broken" (no hover on mobile). */}
          {!canSubmit && !submitting && (
            <p id="tribe-request-hint" className="mt-2 text-xs text-[var(--text-secondary)]">{copy.submitHint}</p>
          )}
          {/* In-flight announcement for screen readers (reliable, unlike aria-busy on a button). */}
          <span role="status" aria-live="assertive" className="sr-only">{submitting ? copy.submitting : ''}</span>
        </div>
        {/* PR-4 (#1885): the rest of the card of the day of the Term. */}
        {nextGeral && <GeralLine geral={nextGeral} copy={copy} lang={lang} />}
        {contact && <ContactBlock lead={copy.contactLeadPicker} contact={contact} copy={copy} lang={lang} />}
      </div>
    </section>
  );
}
