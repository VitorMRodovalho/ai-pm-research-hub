// O PDF do currículo de uma candidatura, para quem avalia (#3250) e para o dono da vaga (#3277).
// get_application_resume_path confere quem pode ler e registra o acesso; o link assinado dura 10 min.
export type ResumeResult = 'ok' | 'denied' | 'failed';

export async function openSelectionResume(sb: any, applicationId: string): Promise<ResumeResult> {
  // A aba nasce no clique, antes do primeiro await: depois dele o navegador a trata como pop-up.
  const win = window.open('', '_blank');
  try {
    const { data, error } = await sb.rpc('get_application_resume_path', { p_application_id: applicationId });
    // Recusa de permissão não é falha passageira: quem chama diz o que é.
    if (error && (error.code === '42501' || /Unauthorized/i.test(error.message || ''))) {
      win?.close();
      return 'denied';
    }
    const path = data?.resume_storage_path;
    if (error || !path) throw error || new Error('no path');
    const signed = await sb.storage.from('selection-resumes').createSignedUrl(path, 600);
    if (signed.error || !signed.data?.signedUrl) throw signed.error || new Error('no url');
    if (win) win.location.href = signed.data.signedUrl; else window.location.href = signed.data.signedUrl;
    return 'ok';
  } catch {
    win?.close();
    return 'failed';
  }
}
