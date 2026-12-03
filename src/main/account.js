'use strict';
/**
 * Conta do YouTube (opcional), para vídeos que exigem login: restrição de
 * idade, checagem anti-bot, conteúdo para membros.
 *
 * O login acontece na página oficial do Google, numa janela do próprio app,
 * na mesma partição de sessão usada pelo motor de captura. Assim o player
 * oculto passa a tocar logado. O app nunca vê a senha: só os cookies que o
 * Google grava na sessão (criptografados no disco nos executáveis, via fuse
 * EnableCookieEncryption).
 *
 * Plano B: importar um cookies.txt (formato Netscape) exportado do navegador.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const { BrowserWindow } = require('electron');
const { ses, PARTITION } = require('./youtube/extractor');

const ORIGIN = 'https://www.youtube.com';
const LOGIN_URL =
  'https://accounts.google.com/ServiceLogin?service=youtube&hl=pt-BR&continue=' +
  encodeURIComponent('https://www.youtube.com/signin?action_handle_signin=true&app=desktop&next=%2F');
const AUTH_COOKIES = ['SAPISID', '__Secure-3PAPISID', '__Secure-1PAPISID'];

async function youtubeCookies() {
  return ses().cookies.get({ domain: 'youtube.com' });
}

async function isLoggedIn() {
  return (await youtubeCookies()).some((c) => AUTH_COOKIES.includes(c.name));
}

/** Cabeçalho de autorização que o site usa nas chamadas internas logadas. */
function sapisidHash(sapisid) {
  const ts = Math.floor(Date.now() / 1000);
  const hash = crypto.createHash('sha1').update(`${ts} ${sapisid} ${ORIGIN}`).digest('hex');
  return `SAPISIDHASH ${ts}_${hash}`;
}

/** Procura recursivamente objetos com uma chave (respostas do Innertube são bem aninhadas). */
function findAll(obj, key, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (key in obj) out.push(obj[key]);
  for (const v of Object.values(obj)) findAll(v, key, out);
  return out;
}

async function accountInfo() {
  const cookies = await youtubeCookies();
  const sapisid = cookies.find((c) => c.name === 'SAPISID' || c.name === '__Secure-3PAPISID')?.value;
  if (!sapisid) return null;
  const res = await ses().fetch(`${ORIGIN}/youtubei/v1/account/accounts_list?prettyPrint=false`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: sapisidHash(sapisid),
      Origin: ORIGIN,
      'X-Origin': ORIGIN,
      'X-Goog-AuthUser': '0',
      'X-YouTube-Client-Name': '1',
      'X-YouTube-Client-Version': '2.20251120.01.00',
    },
    body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: '2.20251120.01.00', hl: 'pt' } } }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return null;
  const items = findAll(await res.json(), 'accountItem');
  const item = items.find((i) => i.isSelected) || items[0];
  if (!item) return null;
  return {
    name: item.accountName?.simpleText || null,
    handle: item.channelHandle?.simpleText || null,
    photo: item.accountPhoto?.thumbnails?.slice(-1)[0]?.url || null,
  };
}

async function status() {
  if (!(await isLoggedIn())) return { loggedIn: false };
  const info = await accountInfo().catch(() => null);
  return { loggedIn: true, ...(info || {}) };
}

/** Abre a página oficial de login. Resolve com o status quando a janela fecha. */
function login(parent) {
  ses(); // garante o user agent "limpo" na partição antes de abrir
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      parent,
      modal: true,
      width: 520,
      height: 740,
      title: 'Entrar no YouTube — AcervoTube',
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true },
    });
    let finished = false;
    // Mantém o título do app: deixa claro que esta janela pertence ao AcervoTube.
    win.on('page-title-updated', (e) => e.preventDefault());

    // Login concluído = voltou ao youtube.com com os cookies de autenticação.
    const check = async () => {
      if (finished || win.isDestroyed()) return;
      let host = '';
      try {
        host = new URL(win.webContents.getURL()).hostname;
      } catch {
        return;
      }
      if (host === 'www.youtube.com' && (await isLoggedIn())) {
        finished = true;
        win.close();
      }
    };
    win.webContents.on('did-navigate', check);
    win.webContents.on('did-navigate-in-page', check);
    // Pop-ups do fluxo do Google (ex.: chave de acesso) abrem na mesma sessão.
    win.webContents.setWindowOpenHandler(() => ({
      action: 'allow',
      overrideBrowserWindowOptions: { parent: win, autoHideMenuBar: true, webPreferences: { partition: PARTITION, sandbox: true } },
    }));
    win.on('closed', async () => resolve(await status().catch(() => ({ loggedIn: false }))));
    win.loadURL(LOGIN_URL).catch(() => {});
  });
}

/** Sai da conta: apaga cookies e dados de site da partição do YouTube. */
async function logout() {
  const s = ses();
  await s.clearStorageData();
  await s.clearCache();
  // Recoloca o cookie que evita a tela de consentimento (removido acima).
  await s.cookies
    .set({ url: ORIGIN, name: 'SOCS', value: 'CAI', domain: '.youtube.com', secure: true, expirationDate: Date.now() / 1000 + 3.15e7 })
    .catch(() => {});
  return status();
}

/**
 * Importa cookies no formato Netscape (cookies.txt). Só cookies do YouTube e
 * do Google são aceitos; o resto do arquivo é ignorado.
 */
async function importCookies(file) {
  const text = fs.readFileSync(file, 'utf8');
  const s = ses();
  let imported = 0;
  for (let line of text.split(/\r?\n/)) {
    let httpOnly = false;
    if (line.startsWith('#HttpOnly_')) {
      httpOnly = true;
      line = line.slice('#HttpOnly_'.length);
    }
    if (!line.trim() || line.startsWith('#')) continue;
    const parts = line.split('\t');
    if (parts.length < 7) continue;
    const [domain, , cookiePath, secure, expires, name, ...rest] = parts;
    const value = rest.join('\t');
    const host = domain.replace(/^\./, '').toLowerCase();
    if (!/(^|\.)(youtube\.com|google\.com)$/.test(host)) continue;
    const exp = Number(expires);
    try {
      await s.cookies.set({
        url: `https://${host}${cookiePath || '/'}`,
        domain: domain.startsWith('.') ? domain : undefined,
        path: cookiePath || '/',
        name,
        value,
        secure: secure.toUpperCase() === 'TRUE' || name.startsWith('__Secure-') || name.startsWith('__Host-'),
        httpOnly,
        sameSite: 'no_restriction',
        ...(exp > 0 ? { expirationDate: exp } : {}),
      });
      imported++;
    } catch {
      /* cookie inválido: ignora */
    }
  }
  if (!imported) throw new Error('Nenhum cookie do YouTube/Google encontrado no arquivo.');
  return { imported, ...(await status()) };
}

module.exports = { status, login, logout, importCookies, isLoggedIn };
