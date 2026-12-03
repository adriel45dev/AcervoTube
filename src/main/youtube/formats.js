'use strict';
/**
 * Transforma a lista crua de streams em opções que fazem sentido para o usuário.
 *
 * O YouTube entrega alta qualidade em streams separados (vídeo sem áudio + áudio).
 * Com FFmpeg disponível juntamos os dois sem recodificar (-c copy). Sem FFmpeg,
 * oferecemos apenas os formatos "progressivos" (vídeo+áudio no mesmo arquivo) e
 * o áudio no contêiner original.
 */

function codecName(c) {
  if (!c) return '';
  if (c.startsWith('avc1')) return 'H.264';
  if (c.startsWith('av01')) return 'AV1';
  if (c.startsWith('vp9') || c.startsWith('vp09')) return 'VP9';
  if (c.startsWith('mp4a')) return 'AAC';
  if (c.startsWith('opus')) return 'Opus';
  return c.split('.')[0];
}

const byBitrateDesc = (a, b) => b.bitrate - a.bitrate;

/*
 * Receita para o motor de captura (capture.js): qualidade e codecs que devem
 * ser escondidos do player para ele entregar exatamente o formato escolhido.
 */
const family = (c) => (!c ? null : c.startsWith('avc1') ? 'avc1' : c.startsWith('av01') ? 'av01' : /^vp0?9/.test(c) ? 'vp9' : c.startsWith('mp4a') ? 'mp4a' : c.startsWith('opus') ? 'opus' : null);
const BLOCK = {
  avc1: ['av01', 'vp09', 'vp9'],
  av01: ['vp09', 'vp9'],
  vp9: ['av01', 'avc1'],
  mp4a: ['opus'],
  opus: ['mp4a'],
};
function captureSpec(video, audio, height) {
  const block = [...(BLOCK[family(video?.vcodec)] || []), ...(BLOCK[family(audio?.acodec)] || [])];
  return { height: video ? height : 144, needVideo: !!video, block };
}

function sumSize(streams) {
  if (streams.some((s) => !s.size)) return null;
  return streams.reduce((n, s) => n + s.size, 0);
}

function buildOptions(info, hasFfmpeg) {
  const fmts = info.formats;
  const video = fmts.filter((f) => f.type === 'video' && !f.isHdr);
  const muxed = fmts.filter((f) => f.type === 'muxed');
  const audio = fmts.filter((f) => f.type === 'audio' && f.audioDefault && !f.isDrc);

  const m4a = audio.filter((f) => f.container === 'mp4').sort(byBitrateDesc)[0];
  const opus = audio.filter((f) => f.container === 'webm').sort(byBitrateDesc)[0];

  const options = [];

  if (hasFfmpeg && (m4a || opus)) {
    const heights = [...new Set(video.map((f) => f.height))].filter(Boolean).sort((a, b) => b - a);
    for (const h of heights) {
      const atH = video.filter((f) => f.height === h);
      const pick = (pred) => atH.filter(pred).sort((a, b) => b.fps - a.fps || b.bitrate - a.bitrate)[0];

      // MP4: prioriza H.264 (compatível com tudo), depois AV1.
      const mp4v = pick((f) => f.container === 'mp4' && f.vcodec.startsWith('avc1')) || pick((f) => f.container === 'mp4');
      const mp4a = m4a || opus;
      if (mp4v) {
        options.push({
          id: `v-mp4-${mp4v.itag}-${mp4a.itag}`,
          kind: 'video',
          mode: 'mux',
          ext: 'mp4',
          streams: [mp4v, mp4a],
          label: label(mp4v),
          detail: `MP4 · ${codecName(mp4v.vcodec)} + ${codecName(mp4a.acodec)}`,
          size: sumSize([mp4v, mp4a]),
          height: h,
          capture: captureSpec(mp4v, mp4a, h),
        });
      }
      const webmv = pick((f) => f.container === 'webm');
      if (webmv && opus) {
        options.push({
          id: `v-webm-${webmv.itag}-${opus.itag}`,
          kind: 'video',
          mode: 'mux',
          ext: 'webm',
          streams: [webmv, opus],
          label: label(webmv),
          detail: `WebM · ${codecName(webmv.vcodec)} + Opus`,
          size: sumSize([webmv, opus]),
          height: h,
          capture: captureSpec(webmv, opus, h),
        });
      }
    }
  }

  for (const m of muxed.sort((a, b) => b.height - a.height)) {
    if (m.container === '3gpp') continue;
    options.push({
      id: `v-direct-${m.itag}`,
      kind: 'video',
      mode: 'direct',
      ext: m.container,
      streams: [m],
      label: label(m),
      detail: `${m.container.toUpperCase()} · arquivo único (${codecName(m.vcodec)} + ${codecName(m.acodec)})`,
      size: sumSize([m]),
      height: m.height,
      capture: captureSpec(m, m, m.height),
    });
  }

  if (m4a) {
    options.push({
      id: `a-m4a-${m4a.itag}`,
      kind: 'audio',
      mode: hasFfmpeg ? 'remux' : 'direct',
      ext: 'm4a',
      streams: [m4a],
      label: 'M4A',
      detail: `AAC original · ${kbps(m4a)}`,
      size: sumSize([m4a]),
      capture: captureSpec(null, m4a),
    });
  }
  if (opus) {
    options.push({
      id: `a-opus-${opus.itag}`,
      kind: 'audio',
      mode: hasFfmpeg ? 'remux' : 'direct',
      ext: hasFfmpeg ? 'opus' : 'webm',
      streams: [opus],
      label: hasFfmpeg ? 'Opus' : 'WebM (Opus)',
      detail: `Opus original · ${kbps(opus)} · melhor qualidade`,
      size: sumSize([opus]),
      capture: captureSpec(null, opus),
    });
  }
  if (hasFfmpeg && (opus || m4a)) {
    const src = opus || m4a;
    options.push({
      id: `a-mp3-${src.itag}`,
      kind: 'audio',
      mode: 'mp3',
      ext: 'mp3',
      streams: [src],
      label: 'MP3',
      detail: 'Convertido (VBR alta qualidade) · máxima compatibilidade',
      size: null,
      capture: captureSpec(null, src),
    });
  }

  return options;
}

function label(f) {
  if (f.qualityLabel) return f.qualityLabel;
  return `${f.height}p${f.fps > 30 ? f.fps : ''}`;
}

function kbps(f) {
  return f.bitrate ? `${Math.round(f.bitrate / 1000)} kbps` : '';
}

/** Versão sem URLs, segura para enviar ao renderer. */
function publicOption(o) {
  const { streams, ...rest } = o;
  return rest;
}

module.exports = { buildOptions, publicOption, codecName };
