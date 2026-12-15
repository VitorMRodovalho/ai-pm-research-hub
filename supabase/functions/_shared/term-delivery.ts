// #2023: anexo da via assinada do Termo de Voluntariado, para o envio avulso `source = 'term_delivery'`.
//
// O caminho do PDF vem SEMPRE do certificado, lido aqui com a chave de servico, e nunca de um valor que veio
// junto com o envio. O destinatario tem de ser o e-mail do proprio titular do termo: um envio cujo endereco
// nao bate nao leva o documento de outra pessoa.

import { normalizeEmail } from './suppression.ts'

export type TermAttachment = { filename: string; content: string; content_type: string }
export type TermAttachmentResult =
  | { ok: true; attachment: TermAttachment; memberId: string; certificateId: string }
  | { ok: false; reason: string }

// deno-lint-ignore no-explicit-any
type Client = any

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export async function loadTermAttachment(sb: Client, certificateId: string, toEmail: string): Promise<TermAttachmentResult> {
  if (!certificateId) return { ok: false, reason: 'sem_certificate_id' }

  const { data: cert, error } = await sb.from('certificates')
    .select('id, type, status, counter_signed_at, pdf_url, verification_code, member_id')
    .eq('id', certificateId).maybeSingle()
  if (error || !cert) return { ok: false, reason: 'certificado_ilegivel' }
  if (cert.type !== 'volunteer_agreement') return { ok: false, reason: 'nao_e_termo' }
  if (cert.status !== 'issued') return { ok: false, reason: 'termo_nao_vigente' }
  if (!cert.counter_signed_at) return { ok: false, reason: 'sem_contra_assinatura' }
  if (!cert.pdf_url) return { ok: false, reason: 'pdf_ainda_nao_gerado' }

  const { data: member } = await sb.from('members').select('id, email').eq('id', cert.member_id).maybeSingle()
  if (!member?.email || normalizeEmail(member.email) !== normalizeEmail(toEmail)) {
    return { ok: false, reason: 'destinatario_nao_e_o_titular' }
  }

  const { data: blob, error: dlErr } = await sb.storage.from('certificates').download(cert.pdf_url)
  if (dlErr || !blob) return { ok: false, reason: 'pdf_ilegivel' }
  const bytes = new Uint8Array(await blob.arrayBuffer())
  if (bytes.length === 0) return { ok: false, reason: 'pdf_vazio' }

  const code = String(cert.verification_code ?? 'termo').replace(/[^A-Za-z0-9-]/g, '')
  return {
    ok: true,
    memberId: member.id,
    certificateId: cert.id,
    attachment: {
      filename: `Termo-de-Voluntariado-${code}.pdf`,
      content: bytesToBase64(bytes),
      content_type: 'application/pdf',
    },
  }
}
