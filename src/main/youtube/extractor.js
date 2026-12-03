'use strict';
/**
 * Extração de informações e URLs de mídia, sem bibliotecas/APIs de terceiros.
 *
 * Usa o Innertube: o mesmo endpoint interno (youtubei/v1/player) que os apps
 * oficiais usam. Alguns perfis de cliente (VR, iOS) recebem URLs diretas dos
 * servidores googlevideo, sem assinatura cifrada; tentamos um por um.
 * Se todos recusarem, lemos a resposta do player na própria página (capture.js).
 *
 * Em alguns vídeos/IPs essas URLs só liberam o primeiro ~1 MB sem um PO token
 * (testado em dez/2026). Nesse caso o download usa o motor de captura
 * (capture.js), que grava os bytes recebidos pelo player oficial.
 *
 * Toda a rede passa pela pilha do Chromium (session.fetch), com cookies persistentes.
 */
const { session, app } = require('electron');

const PARTITION = 'persist:youtube';
const NEEDS_LOGIN = /LOGIN_REQUIRED|sign in|faça login|fazer login|não é um robô|not a bot|idade|your age|membros|members/i;
const ORIGIN = 'https://www.youtube.com';

/**
 * Perfis de cliente Innertube. As versões envelhecem: se a extração começar a
 * falhar, atualizar clientVersion/userAgent aqui costuma resolver.
 */
const CLIENTS = [
  {
    name: 'ANDROID_VR',
    id: 28,
    context: {
      clientName: 'ANDROID_VR',
      clientVersion: '1.65.10',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      androidSdkVersion: 32,
      osName: 'Android',
      osVersion: '12L',
    },
    userAgent:
      'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
  },
  {
    name: 'IOS',
    id: 5,
    context: {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
    },
    userAgent: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
  },
];

let initialized = false;
function ses() {
  const s = session.fromPartition(PARTITION);
  if (!initialized) {
    initialized = true;
    // UA de navegador "limpo" (sem os tokens Electron/app).
    const ua = s
      .getUserAgent()
      .replace(/\sElectron\/\S+/, '')
      .replace(new RegExp(`\\s${escapeRegExp(app.getName())}\\/\\S+`, 'i'), '');
    s.setUserAgent(ua);
    // Evita a tela de consentimento de cookies (UE).
    s.cookies
      .set({ url: ORIGIN, name: 'SOCS', value: 'CAI', domain: '.youtube.com', secure: true, expirationDate: Date.now() / 1000 + 3.15e7 })
      .catch(() => {});
  }
  return s;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function browserUserAgent() {
  return ses().getUserAgent();
}

/** Aceita links watch, youtu.be, shorts, embed, live, music ou o ID puro. */
function parseVideoId(input) {
  const s = String(input || '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = u.searchParams.get('v');
    if (!id) {
      const m = u.pathname.match(/^\/(?:shorts|embed|live|v|e)\/([\w-]{11})/);
      if (m) id = m[1];
    }
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

// ---------------------------------------------------------------------------
// Visitor data (identificador de sessão anônima que o Innertube espera)

let visitorCache = { value: null, at: 0 };

async function getVisitorData() {
  if (visitorCache.value && Date.now() - visitorCache.at < 6 * 3600e3) return visitorCache.value;
  try {
    const res = await ses().fetch(`${ORIGIN}/`, {
      headers: { 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8' },
      signal: AbortSignal.timeout(15000),
      credentials: 'omit', // anônimo, mesmo com conta conectada
    });
    const html = await res.text();
    const m = html.match(/"VISITOR_DATA"\s*:\s*"([^"]+)"/);
    if (m) visitorCache = { value: m[1], at: Date.now() };
  } catch {
    /* segue sem visitorData */
  }
  return visitorCache.value;
}

// ---------------------------------------------------------------------------
// Innertube

async function callPlayer(videoId, client, visitorData) {
  const body = {
    context: {
      client: { ...client.context, hl: 'pt', timeZone: 'UTC', utcOffsetMinutes: 0, ...(visitorData ? { visitorData } : {}) },
    },
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
    playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
  };
  const headers = {
    'Content-Type': 'application/json',
    Origin: ORIGIN,
    'X-YouTube-Client-Name': String(client.id),
    'X-YouTube-Client-Version': client.context.clientVersion,
  };
  if (client.userAgent) headers['User-Agent'] = client.userAgent;
  if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;

  const res = await ses().fetch(`${ORIGIN}/youtubei/v1/player?prettyPrint=false`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
    // Os perfis VR/iOS não usam a conta: enviar os cookies dela só atrapalharia.
    credentials: 'omit',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function playabilityError(pr) {
  const ps = pr?.playabilityStatus;
  if (!ps) return 'resposta vazia';
  if (ps.status === 'OK') return null;
  const reason = ps.reason || ps.messages?.[0] || ps.errorScreen?.playerErrorMessageRenderer?.reason?.simpleText;
  return `${ps.status}${reason ? `: ${reason}` : ''}`;
}

async function extractViaInnertube(videoId) {
  const visitorData = await getVisitorData();
  const errors = [];
  for (const client of CLIENTS) {
    try {
      const pr = await callPlayer(videoId, client, visitorData);
      const err = playabilityError(pr);
      if (err) {
        errors.push(`${client.name}: ${err}`);
        // Vídeo privado/removido: nenhum outro cliente vai resolver.
        if (/^(ERROR|UNPLAYABLE)/.test(err) && /privad|private|removid|removed|indispon|unavailable/i.test(err)) {
          throw Object.assign(new Error(err), { fatal: true, errors });
        }
        continue;
      }
      const ua = client.userAgent || browserUserAgent();
      const formats = collectFormats(pr.streamingData, ua).filter((f) => f.url);
      if (!formats.length) {
        errors.push(`${client.name}: nenhum formato com URL direta`);
        continue;
      }
      return buildInfo(videoId, pr, formats, client.name);
    } catch (e) {
      if (e.fatal) throw e;
      errors.push(`${client.name}: ${e.message}`);
    }
  }
  const e = new Error('Innertube não retornou formatos utilizáveis');
  e.errors = errors;
  throw e;
}

// ---------------------------------------------------------------------------
// Normalização

function collectFormats(sd, userAgent) {
  if (!sd) return [];
  const raw = [...(sd.formats || []), ...(sd.adaptiveFormats || [])];
  const out = [];
  for (const f of raw) {
    const n = normalizeFormat(f, userAgent);
    if (n) out.push(n);
  }
  return out;
}

function normalizeFormat(f, userAgent) {
  const m = /^(audio|video)\/([\w-]+);\s*codecs="([^"]+)"/.exec(f.mimeType || '');
  if (!m) return null;
  const [, major, container, codecStr] = m;
  const codecs = codecStr.split(',').map((c) => c.trim());
  let vcodec = null;
  let acodec = null;
  if (major === 'video') {
    vcodec = codecs[0];
    acodec = codecs[1] || null;
  } else acodec = codecs[0];

  // Faixas de áudio dubladas: mantém só a original/padrão.
  const audioDefault = f.audioTrack ? !!f.audioTrack.audioIsDefault : true;

  return {
    itag: f.itag,
    url: f.url || null,
    mimeType: f.mimeType,
    container, // mp4 | webm | 3gpp
    type: vcodec && acodec ? 'muxed' : vcodec ? 'video' : 'audio',
    vcodec,
    acodec,
    width: f.width || 0,
    height: f.height || 0,
    fps: f.fps || 0,
    qualityLabel: f.qualityLabel || null,
    isHdr: /HDR/i.test(f.qualityLabel || '') || /^vp09\.02|^av01\.\d\.\d+M\.10/.test(vcodec || ''),
    bitrate: f.bitrate || f.averageBitrate || 0,
    size: Number(f.contentLength) || null,
    audioDefault,
    isDrc: !!f.isDrc,
    userAgent,
  };
}

function buildInfo(videoId, pr, formats, source) {
  const vd = pr.videoDetails || {};
  if (vd.isLive || vd.isLiveContent && !Number(vd.lengthSeconds)) {
    throw Object.assign(new Error('Transmissões ao vivo não são suportadas'), { fatal: true });
  }
  const thumbs = vd.thumbnail?.thumbnails || [];
  const best = thumbs.slice().sort((a, b) => b.width * b.height - a.width * a.height)[0];
  return {
    videoId,
    title: vd.title || videoId,
    author: vd.author || '',
    channelId: vd.channelId || null,
    lengthSeconds: Number(vd.lengthSeconds) || 0,
    description: vd.shortDescription || '',
    thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    thumbnailHd: best?.url?.split('?')[0] || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    formats,
    source,
    fetchedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------

async function extract(input) {
  const videoId = parseVideoId(input);
  if (!videoId) throw new Error('Link do YouTube inválido');

  let innertubeErr;
  try {
    return await extractViaInnertube(videoId);
  } catch (e) {
    if (e.fatal) throw e;
    innertubeErr = e;
  }
  // Último recurso: lê a resposta do player na própria página (Chromium oculto).
  // Os formatos vêm sem URL; o download usa o motor de captura.
  try {
    const { playerResponseViaBrowser } = require('./capture'); // lazy: evita require circular
    const pr = await playerResponseViaBrowser(videoId);
    const err = playabilityError(pr);
    if (err) throw new Error(err);
    const formats = collectFormats(pr.streamingData, browserUserAgent());
    if (!formats.length) throw new Error('a página não listou formatos');
    return buildInfo(videoId, pr, formats, 'BROWSER');
  } catch (e) {
    if (e.fatal) throw e;
    const details = [...(innertubeErr.errors || [innertubeErr.message]), `BROWSER: ${e.message}`];
    const err = new Error(`Não foi possível obter os formatos do vídeo.\n${details.join('\n')}`);
    // Restrição de idade, checagem anti-bot, membros: entrar na conta pode resolver.
    err.needsLogin = details.some((d) => NEEDS_LOGIN.test(d));
    throw err;
  }
}

module.exports = { extract, parseVideoId, ses, PARTITION };
