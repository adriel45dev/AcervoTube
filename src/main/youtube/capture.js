'use strict';
/**
 * Motor de captura: o "poder do Chromium".
 *
 * Quando o servidor recusa o download direto (ex.: exige um PO token, que só o
 * player oficial sabe gerar), abrimos a página do vídeo numa janela Chromium
 * oculta e deixamos o player oficial fazer tudo: token, protocolo SABR,
 * assinatura. Os bytes de mídia que ele recebe passam por
 * SourceBuffer.appendBuffer (Media Source Extensions) antes de tocar.
 * Interceptamos essa chamada e gravamos cada pedaço em disco. O vídeo toca a
 * 16x, mudo, e o resultado é o arquivo de mídia exatamente como o player o
 * recebeu (MP4/WebM fragmentado), que o FFmpeg junta sem recodificar.
 *
 * Para escolher o codec, escondemos do player os codecs indesejados
 * (MediaSource.isTypeSupported & cia). A qualidade é travada pela API do player.
 */
const fs = require('node:fs');
const { BrowserWindow } = require('electron');
const { PARTITION } = require('./extractor');
const { repairFile } = require('./fragments');

const ORIGIN = 'https://www.youtube.com';
const MAX_RESTARTS = 4;
const STALL_MS = 45000;
const debug = process.env.ACERVO_DEBUG ? (...a) => console.log('[capture]', ...a) : () => {};

const QUALITY_LABELS = [
  [2160, 'hd2160'],
  [1440, 'hd1440'],
  [1080, 'hd1080'],
  [720, 'hd720'],
  [480, 'large'],
  [360, 'medium'],
  [240, 'small'],
  [0, 'tiny'],
];
const qualityLabel = (h) => QUALITY_LABELS.find(([min]) => h >= min)[1];

/** Script injetado no mundo principal da página antes de qualquer script do YouTube. */
function hookScript(cfg) {
  return `(() => {
  const CFG = ${JSON.stringify(cfg)};
  const send = (o) => { try { window.__acervo(JSON.stringify(o)); } catch (e) {} };
  const blocked = (t) => CFG.block.some((b) => String(t || '').toLowerCase().includes(b));

  // Preferência de qualidade lida pelo player ao iniciar.
  try {
    const now = Date.now();
    localStorage.setItem('yt-player-quality', JSON.stringify({
      data: JSON.stringify({ quality: CFG.height, previousQuality: CFG.height }),
      expiration: now + 864e5, creation: now,
    }));
  } catch (e) {}

  // Esconde os codecs indesejados.
  for (const MS of [window.MediaSource, window.ManagedMediaSource].filter(Boolean)) {
    const its = MS.isTypeSupported.bind(MS);
    MS.isTypeSupported = (t) => (blocked(t) ? false : its(t));
  }
  const cpt = HTMLMediaElement.prototype.canPlayType;
  HTMLMediaElement.prototype.canPlayType = function (t) { return blocked(t) ? '' : cpt.call(this, t); };
  if (navigator.mediaCapabilities) {
    const di = navigator.mediaCapabilities.decodingInfo.bind(navigator.mediaCapabilities);
    navigator.mediaCapabilities.decodingInfo = (c) => {
      const t = (c && ((c.video && c.video.contentType) || (c.audio && c.audio.contentType))) || '';
      return blocked(t) ? Promise.resolve({ supported: false, smooth: false, powerEfficient: false }) : di(c);
    };
  }

  // Intercepta os buffers de mídia.
  const sbInfo = new WeakMap();
  const msGen = new WeakMap();
  let gen = 0, n = 0;
  const isAd = () => !!document.querySelector('.ad-showing, .ad-interrupting');
  for (const MS of [window.MediaSource, window.ManagedMediaSource].filter(Boolean)) {
    const add = MS.prototype.addSourceBuffer;
    MS.prototype.addSourceBuffer = function (mime) {
      const sb = add.call(this, mime);
      if (!msGen.has(this)) msGen.set(this, ++gen);
      const info = { id: ++n, gen: msGen.get(this), mime, ad: isAd() };
      sbInfo.set(sb, info);
      send({ t: 'sb', ...info });
      return sb;
    };
  }
  const append = SourceBuffer.prototype.appendBuffer;
  SourceBuffer.prototype.appendBuffer = function (data) {
    const info = sbInfo.get(this);
    if (info && !info.ad && !isAd()) {
      try {
        const u8 = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        let s = '';
        for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        send({ t: 'data', id: info.id, b: btoa(s) });
      } catch (e) { send({ t: 'err', m: String(e) }); }
    }
    return append.call(this, data);
  };
})();`;
}

/** Roda a cada tick dentro da página: mantém qualidade/velocidade e devolve o estado. */
function tickScript(label) {
  return `(() => {
  const p = document.querySelector('#movie_player');
  const v = document.querySelector('video.html5-main-video') || document.querySelector('video');
  const ad = !!document.querySelector('.ad-showing, .ad-interrupting');
  const err = document.querySelector('.ytp-error-content-wrap-reason, .ytp-error .ytp-error-content');
  if (err && err.textContent.trim()) return { error: err.textContent.trim() };
  if (!p || !v) return { waiting: true };
  try { p.setPlaybackQualityRange && p.setPlaybackQualityRange('${label}', '${label}'); } catch (e) {}
  if (ad) {
    const skip = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern');
    if (skip) skip.click();
  }
  v.muted = true;
  if (v.paused && !v.ended) v.play().catch(() => {});
  if (v.playbackRate !== 16) v.playbackRate = 16;
  return { t: v.currentTime, d: v.duration, ended: v.ended, ad, q: p.getPlaybackQuality ? p.getPlaybackQuality() : null };
})()`;
}

/**
 * Captura os streams de um vídeo pelo player oficial.
 *
 * @param {object} o
 * @param {string} o.videoId
 * @param {number} o.height       qualidade desejada (144 para só áudio)
 * @param {string[]} o.block      codecs a esconder do player (ex.: ['av01','vp09','vp9'])
 * @param {boolean} o.needVideo
 * @param {string} o.videoFile    destino do stream de vídeo
 * @param {string} o.audioFile    destino do stream de áudio
 * @param {AbortSignal} [o.signal]
 * @param {(p: {ratio:number, bytes:number}) => void} [o.onProgress]
 * @returns {Promise<{video: {file:string, mime:string}|null, audio: {file:string, mime:string}}>}
 */
async function captureStreams(o) {
  const label = qualityLabel(o.height);
  const big = o.height > 1080;
  const win = new BrowserWindow({
    show: false,
    width: big ? 3840 : 1920,
    height: big ? 2160 : 1080,
    webPreferences: { partition: PARTITION, backgroundThrottling: false, sandbox: true, contextIsolation: true },
  });
  win.webContents.setAudioMuted(true);

  const sinks = { video: null, audio: null }; // { fd, mime, bytes, gen }
  let currentGen = 0;
  let restarts = 0;
  let bytes = 0;
  let pendingSeek = false;
  let failure = null;
  let finished = false; // após o fim, mensagens atrasadas do player são ignoradas
  const sbKind = new Map(); // id -> 'video' | 'audio' | null (ignorado)

  const openSink = (kind, mime, gen) => {
    if (sinks[kind]) fs.closeSync(sinks[kind].fd);
    const file = kind === 'video' ? o.videoFile : o.audioFile;
    sinks[kind] = { fd: fs.openSync(file, 'w'), file, mime, bytes: 0, gen };
  };

  const onMessage = (_e, method, params) => {
    if (finished || method !== 'Runtime.bindingCalled' || params.name !== '__acervo') return;
    let m;
    try {
      m = JSON.parse(params.payload);
    } catch {
      return;
    }
    try {
      if (m.t === 'sb') {
        debug('sourcebuffer', m);
        const kind = m.mime.startsWith('audio/') ? 'audio' : m.mime.startsWith('video/') ? 'video' : null;
        if (!kind || m.ad || (kind === 'video' && !o.needVideo)) {
          sbKind.set(m.id, null);
          return;
        }
        sbKind.set(m.id, kind);
        if (m.gen !== currentGen) {
          // Nova sessão de mídia (troca de qualidade, fim de anúncio...):
          // recomeça a gravação e volta o vídeo ao início.
          if (currentGen !== 0 && ++restarts > MAX_RESTARTS) {
            failure = new Error('O player reiniciou a reprodução vezes demais.');
            return;
          }
          if (currentGen !== 0) pendingSeek = true;
          currentGen = m.gen;
          bytes = 0;
          for (const k of ['video', 'audio']) {
            if (sinks[k] && sinks[k].gen !== m.gen) {
              fs.closeSync(sinks[k].fd);
              sinks[k] = null;
            }
          }
        }
        openSink(kind, m.mime, m.gen);
      } else if (m.t === 'data') {
        const kind = sbKind.get(m.id);
        const sink = kind && sinks[kind];
        if (!sink) return;
        const buf = Buffer.from(m.b, 'base64');
        debug('append', kind, buf.length, `@${sink.bytes}`, buf.subarray(0, 8).toString('hex'));
        fs.writeSync(sink.fd, buf);
        sink.bytes += buf.length;
        bytes += buf.length;
      }
    } catch (e) {
      failure = e;
    }
  };

  const cleanup = () => {
    for (const k of ['video', 'audio']) {
      if (sinks[k]) {
        try {
          fs.closeSync(sinks[k].fd);
        } catch {
          /* já fechado */
        }
      }
    }
    if (!win.isDestroyed()) win.destroy();
  };

  try {
    await win.loadURL('about:blank');
    const dbg = win.webContents.debugger;
    dbg.attach('1.3');
    dbg.on('message', onMessage);
    await dbg.sendCommand('Runtime.enable');
    await dbg.sendCommand('Runtime.addBinding', { name: '__acervo' });
    await dbg.sendCommand('Page.enable');
    await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
      source: hookScript({ block: o.block, height: o.height }),
    });

    try {
      await win.loadURL(`${ORIGIN}/watch?v=${o.videoId}`);
    } catch (e) {
      if (!/ERR_ABORTED/.test(e.message)) throw e; // redirecionamento interno do YouTube é esperado
    }

    let lastT = -1;
    let lastMove = Date.now();
    for (;;) {
      if (o.signal?.aborted) throw Object.assign(new Error('cancelado'), { name: 'AbortError' });
      if (failure) throw failure;
      await new Promise((r) => setTimeout(r, 500));
      if (win.isDestroyed()) throw new Error('A janela de captura foi fechada.');

      if (pendingSeek) {
        pendingSeek = false;
        await win.webContents
          .executeJavaScript(`(() => { const p = document.querySelector('#movie_player'); p && p.seekTo && p.seekTo(0, true); })()`)
          .catch(() => {});
        lastT = -1;
      }

      const st = await win.webContents.executeJavaScript(tickScript(label)).catch(() => ({ waiting: true }));
      if (st.error) throw new Error(`O player do YouTube recusou o vídeo: ${st.error}`);
      if (st.waiting || st.ad) {
        if (Date.now() - lastMove > STALL_MS * 2) throw new Error('O player não iniciou a reprodução.');
        if (st.ad) lastMove = Date.now();
        continue;
      }
      if (st.t > lastT + 0.01) {
        lastT = st.t;
        lastMove = Date.now();
      } else if (Date.now() - lastMove > STALL_MS) {
        throw new Error('A reprodução travou durante a captura.');
      }
      const d = Number.isFinite(st.d) && st.d > 0 ? st.d : 0;
      o.onProgress?.({ ratio: d ? Math.min(1, st.t / d) : 0, bytes });
      if (st.ended || (d && st.t >= d - 0.25)) break;
    }

    // Dá um instante para os últimos appendBuffer chegarem.
    await new Promise((r) => setTimeout(r, 800));
    if (failure) throw failure;
    if (!sinks.audio || !sinks.audio.bytes) throw new Error('Nenhum áudio foi capturado.');
    if (o.needVideo && (!sinks.video || !sinks.video.bytes)) throw new Error('Nenhum vídeo foi capturado.');

    finished = true;
    // Reordena os fragmentos pelo carimbo de tempo e remove duplicados
    // (reinícios e reenvios do player bagunçam a ordem de chegada).
    for (const k of ['video', 'audio']) {
      const sink = sinks[k];
      if (!sink || (k === 'video' && !o.needVideo)) continue;
      fs.closeSync(sink.fd);
      sinks[k] = null;
      try {
        debug('repair', k, repairFile(sink.file), 'fragmentos');
      } catch (e) {
        debug('repair falhou', k, e.message); // segue com o arquivo como foi gravado
      }
      sinks[k] = { ...sink, fd: null };
    }

    return {
      video: o.needVideo ? { file: sinks.video.file, mime: sinks.video.mime } : null,
      audio: { file: sinks.audio.file, mime: sinks.audio.mime },
    };
  } finally {
    cleanup();
  }
}

/**
 * Análise pela página: usada quando o Innertube recusa (ex.: checagem anti-bot).
 * Devolve a resposta do player (metadados + lista de formatos, mesmo sem URLs).
 */
async function playerResponseViaBrowser(videoId, timeoutMs = 30000) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true },
  });
  win.webContents.setAudioMuted(true);
  const timer = setTimeout(() => !win.isDestroyed() && win.destroy(), timeoutMs);
  try {
    try {
      await win.loadURL(`${ORIGIN}/watch?v=${videoId}`);
    } catch (e) {
      if (!/ERR_ABORTED/.test(e.message)) throw e;
    }
    const json = await win.webContents.executeJavaScript(`
      new Promise((resolve) => {
        const t0 = Date.now();
        (function poll() {
          const p = document.querySelector('#movie_player');
          const r = (p && p.getPlayerResponse && p.getPlayerResponse()) || window.ytInitialPlayerResponse;
          if (r && r.videoDetails && r.videoDetails.videoId === ${JSON.stringify(videoId)}) {
            const v = document.querySelector('video'); if (v) v.pause();
            return resolve(JSON.stringify(r));
          }
          if (Date.now() - t0 > 15000) return resolve(null);
          setTimeout(poll, 300);
        })();
      })`);
    if (!json) throw new Error('não foi possível ler os dados do player na página');
    return JSON.parse(json);
  } finally {
    clearTimeout(timer);
    if (!win.isDestroyed()) win.destroy();
  }
}

module.exports = { captureStreams, playerResponseViaBrowser };
