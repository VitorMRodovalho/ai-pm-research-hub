/**
 * #3371: o vídeo do candidato toca dentro da tela, sem permissão no Drive para quem avalia. A página desenha o botão
 * com videoPlayButton(); o clique troca a sessão por um bilhete curto na EF selection-video-stream e abre o <video>.
 */
import { escapeHtml } from './escape-html';

export interface VideoTexts { watch: string; loading: string; failed: string; unsupported: string }

const UUID = /^[0-9a-f-]{36}$/i;

export function videoPlayButton(screeningId: unknown, applicationId: unknown, texts: VideoTexts): string {
  const s = String(screeningId ?? '');
  const a = String(applicationId ?? '');
  if (!UUID.test(s) || !UUID.test(a)) return '';
  return `<div class="w-full print:hidden" data-video-slot>
    <button type="button" data-video-play="${escapeHtml(s)}" data-video-app="${escapeHtml(a)}"
      class="inline-flex items-center px-3 py-1.5 rounded-lg bg-navy text-white text-xs font-semibold hover:opacity-90">▶ ${escapeHtml(texts.watch)}</button>
    <p data-video-msg class="text-xs text-[var(--text-muted)] mt-1" role="status"></p>
  </div>`;
}

/** Um ouvinte por página, por delegação: vale para o que a tela redesenhar depois. */
export function installVideoPlayers(getSb: () => any, texts: VideoTexts): void {
  document.addEventListener('click', async (ev) => {
    const btn = (ev.target as HTMLElement | null)?.closest?.('[data-video-play]') as HTMLButtonElement | null;
    if (!btn || btn.disabled) return;
    const slot = btn.closest('[data-video-slot]') as HTMLElement | null;
    const msg = slot?.querySelector('[data-video-msg]') as HTMLElement | null;
    const dizer = (t: string) => { if (msg) msg.textContent = t; };
    const bilhete = async (): Promise<string | null> => {
      try {
        const { data, error } = await getSb().functions.invoke('selection-video-stream', {
          body: { application_id: btn.dataset.videoApp, screening_id: btn.dataset.videoPlay },
        });
        return error || typeof data?.url !== 'string' ? null : data.url;
      } catch { return null; }
    };

    btn.disabled = true;
    dizer(texts.loading);
    const url = await bilhete();
    if (!url || !slot) { btn.disabled = false; dizer(texts.failed); return; }

    const video = document.createElement('video');
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.setAttribute('controlsList', 'nodownload');
    video.className = 'w-full max-h-[70vh] rounded-lg bg-black mt-2';
    let renovado = 0;
    video.addEventListener('loadedmetadata', () => dizer(''));
    video.addEventListener('error', async () => {
      // O bilhete vence em 60 min: renova e volta ao ponto. Se já falhou logo após renovar, é o formato.
      const agora = Date.now();
      if (agora - renovado < 60_000) { dizer(texts.unsupported); return; }
      renovado = agora;
      const ponto = video.currentTime;
      const novo = await bilhete();
      if (!novo) { dizer(texts.failed); return; }
      video.src = novo;
      if (ponto > 0) {
        video.currentTime = ponto;
        void video.play().catch(() => {});
      }
    });
    video.src = url;
    btn.classList.add('hidden');
    slot.appendChild(video);
  });
}
