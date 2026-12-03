'use strict';
/* global acervo */

const $ = (sel) => document.querySelector(sel);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
}

function fmtDuration(s) {
  s = Math.round(s || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function fmtBytes(b) {
  if (!b) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) {
    b /= 1024;
    i++;
  }
  return `${b.toFixed(i >= 2 ? 1 : 0)} ${u[i]}`;
}

// ---------------------------------------------------------------------------
// Estado

const state = {
  video: null,
  options: [],
  kind: 'video',
  selected: { video: null, audio: null },
  jobs: new Map(),
  library: [],
  libFilter: 'all',
  current: null, // item aberto no player
  account: { loggedIn: false },
};

// ---------------------------------------------------------------------------
// Navegação

document.querySelectorAll('.tab').forEach((t) =>
  t.addEventListener('click', () => showView(t.dataset.view))
);

function showView(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  if (name === 'library') loadLibrary();
}

// ---------------------------------------------------------------------------
// Pasta de destino

$('#choose-dir').addEventListener('click', async () => {
  $('#out-dir').textContent = await acervo.chooseDir();
});
$('#open-dir').addEventListener('click', () => acervo.openDir());

// ---------------------------------------------------------------------------
// Análise

$('#url-form').addEventListener('submit', (e) => {
  e.preventDefault();
  analyze($('#url').value);
});

// Colar um link já dispara a análise.
$('#url').addEventListener('paste', () => {
  setTimeout(() => {
    const v = $('#url').value.trim();
    if (/youtu\.?be/.test(v)) analyze(v);
  });
});

// Arrastar um link para a janela.
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  const text = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
  if (text) {
    showView('save');
    $('#url').value = text.trim().split('\n')[0];
    analyze($('#url').value);
  }
});

let analyzeSeq = 0;
async function analyze(url) {
  url = url.trim();
  if (!url) return;
  const seq = ++analyzeSeq;
  $('#analyze-error').classList.add('hidden');
  $('#video').classList.add('hidden');
  $('#loading').classList.remove('hidden');
  $('#analyze').disabled = true;

  const r = await acervo.analyze(url);
  if (seq !== analyzeSeq) return;
  $('#loading').classList.add('hidden');
  $('#analyze').disabled = false;

  if (!r.ok) {
    const box = $('#analyze-error');
    box.replaceChildren(r.error);
    if (r.needsLogin) {
      box.append(
        el('br'),
        state.account.loggedIn
          ? el('span', {}, 'Mesmo com a conta conectada o YouTube recusou. A conta pode não ter acesso a este vídeo.')
          : el(
              'button',
              { class: 'primary login-cta', onclick: async () => { if ((await doLogin()).loggedIn) analyze(url); } },
              'Entrar no YouTube e tentar de novo'
            )
      );
    }
    box.classList.remove('hidden');
    return;
  }
  state.video = r.video;
  state.options = r.options;
  state.selected.video = r.options.find((o) => o.kind === 'video' && o.ext === 'mp4' && o.height <= 1080)?.id
    || r.options.find((o) => o.kind === 'video')?.id || null;
  state.selected.audio = r.options.find((o) => o.kind === 'audio')?.id || null;
  if (!state.selected.video) state.kind = 'audio';
  renderVideo();
}

function renderVideo() {
  const v = state.video;
  $('#video-thumb').src = v.thumbnail;
  $('#video-title').textContent = v.title;
  $('#video-author').textContent = v.author;
  $('#video-duration').textContent = fmtDuration(v.lengthSeconds);
  $('#video-saved').classList.toggle('hidden', !v.alreadySaved);
  document.querySelectorAll('#video .seg').forEach((s) => s.classList.toggle('active', s.dataset.kind === state.kind));
  renderOptions();
  $('#video').classList.remove('hidden');
}

document.querySelectorAll('#video .seg').forEach((s) =>
  s.addEventListener('click', () => {
    state.kind = s.dataset.kind;
    document.querySelectorAll('#video .seg').forEach((x) => x.classList.toggle('active', x === s));
    renderOptions();
  })
);

function renderOptions() {
  const list = $('#options');
  list.replaceChildren();
  const opts = state.options.filter((o) => o.kind === state.kind);
  if (!opts.length) {
    list.append(el('li', { class: 'muted' }, 'Nenhuma opção disponível.'));
    $('#download').disabled = true;
    return;
  }
  $('#download').disabled = false;
  for (const o of opts) {
    const input = el('input', {
      type: 'radio',
      name: 'opt',
      value: o.id,
      onchange: () => (state.selected[state.kind] = o.id),
    });
    input.checked = state.selected[state.kind] === o.id;
    list.append(
      el(
        'li',
        {},
        el(
          'label',
          {},
          input,
          el('span', { class: 'q' }, o.label),
          el('span', { class: 'd' }, o.detail),
          el('span', { class: 's' }, o.size ? `~${fmtBytes(o.size)}` : '')
        )
      )
    );
  }
}

$('#download').addEventListener('click', async () => {
  const optionId = state.selected[state.kind];
  if (!state.video || !optionId) return;
  $('#download').disabled = true;
  const r = await acervo.download(state.video.videoId, optionId);
  $('#download').disabled = false;
  if (!r.ok) {
    $('#analyze-error').textContent = r.error;
    $('#analyze-error').classList.remove('hidden');
    return;
  }
  upsertJob(r.job);
});

// ---------------------------------------------------------------------------
// Fila de downloads

const STATUS = {
  queued: 'Na fila',
  downloading: 'Baixando',
  capturing: 'Capturando pelo player',
  merging: 'Juntando vídeo e áudio',
  converting: 'Convertendo para MP3',
  finishing: 'Finalizando',
  done: 'Salvo no acervo',
  error: 'Erro',
  canceled: 'Cancelado',
};
const FINAL = new Set(['done', 'error', 'canceled']);

function upsertJob(job) {
  state.jobs.set(job.id, job);
  renderJob(job);
}

function renderJob(job) {
  $('#queue-title').classList.remove('hidden');
  let li = document.getElementById(`job-${job.id}`);
  if (!li) {
    li = el(
      'li',
      { class: 'job', id: `job-${job.id}` },
      el('img', { src: job.thumbnail, alt: '' }),
      el(
        'div',
        { class: 'min' },
        el('div', { class: 't' }, job.title),
        el('div', { class: 'm' }),
        el('div', { class: 'bar' }, el('i'))
      ),
      el('div', { class: 'job-actions' })
    );
    $('#jobs').prepend(li);
  }
  li.className = `job ${job.status}`;
  const pct = Math.round(job.progress * 100);
  const active = job.status === 'downloading' || job.status === 'capturing';
  const meta = li.querySelector('.m');
  // replaceChildren transforma null no texto "null": filtra antes.
  meta.replaceChildren(
    ...[
      el('span', {}, job.optionLabel),
      el('span', {}, active ? `${STATUS[job.status]} ${pct}%` : STATUS[job.status]),
      active && job.speed ? el('span', {}, `${fmtBytes(job.speed)}/s`) : null,
      job.status === 'capturing' && job.bytes ? el('span', {}, `${fmtBytes(job.bytes)} recebidos`) : null,
      job.status === 'downloading' && job.totalBytes ? el('span', {}, `${fmtBytes(job.bytes)} de ${fmtBytes(job.totalBytes)}`) : null,
      job.error ? el('span', { class: 'err' }, job.error) : null,
      job.needsLogin && !state.account.loggedIn
        ? el('button', { class: 'ghost small', onclick: () => doLogin() }, 'Entrar no YouTube')
        : null,
    ].filter(Boolean)
  );
  li.querySelector('.bar > i').style.width = `${pct}%`;

  const actions = li.querySelector('.job-actions');
  actions.replaceChildren();
  if (!FINAL.has(job.status)) {
    actions.append(el('button', { class: 'ghost small', onclick: () => acervo.cancel(job.id) }, 'Cancelar'));
  } else {
    if (job.status === 'done' && job.itemId) {
      actions.append(el('button', { class: 'ghost small', onclick: () => openItemById(job.itemId) }, 'Assistir'));
    }
    actions.append(
      el(
        'button',
        {
          class: 'ghost small',
          title: 'Remover da lista',
          onclick: () => {
            acervo.dismiss(job.id);
            state.jobs.delete(job.id);
            li.remove();
            if (!state.jobs.size) $('#queue-title').classList.add('hidden');
          },
        },
        '✕'
      )
    );
  }
}

acervo.onJob((job) => upsertJob(job));

// ---------------------------------------------------------------------------
// Biblioteca

async function loadLibrary() {
  state.library = await acervo.library();
  renderLibrary();
}

acervo.onLibraryChanged(loadLibrary);
$('#search').addEventListener('input', renderLibrary);
document.querySelectorAll('#lib-filter .seg').forEach((s) =>
  s.addEventListener('click', () => {
    state.libFilter = s.dataset.filter;
    document.querySelectorAll('#lib-filter .seg').forEach((x) => x.classList.toggle('active', x === s));
    renderLibrary();
  })
);

function renderLibrary() {
  $('#lib-count').textContent = state.library.length || '';
  const q = $('#search').value.trim().toLowerCase();
  const items = state.library.filter(
    (i) =>
      (state.libFilter === 'all' || i.kind === state.libFilter) &&
      (!q || i.title.toLowerCase().includes(q) || (i.author || '').toLowerCase().includes(q))
  );
  const grid = $('#library');
  grid.replaceChildren(
    ...items.map((i) =>
      el(
        'button',
        { class: 'card', onclick: () => openPlayer(i) },
        el(
          'div',
          { class: 'thumb' },
          i.thumbUrl ? el('img', { src: i.thumbUrl, alt: '', loading: 'lazy' }) : null,
          el('span', { class: 'badge' }, fmtDuration(i.lengthSeconds)),
          el('span', { class: 'badge kind' }, i.kind === 'audio' ? `♪ ${i.ext.toUpperCase()}` : i.formatLabel),
          i.exists ? null : el('div', { class: 'missing' }, 'Arquivo não encontrado')
        ),
        el('h4', {}, i.title),
        el('p', {}, `${i.author} · ${fmtBytes(i.size)}`)
      )
    )
  );
  $('#library-empty').classList.toggle('hidden', state.library.length > 0);
}

// ---------------------------------------------------------------------------
// Player offline (decodificação nativa do Chromium)

async function openItemById(id) {
  if (!state.library.some((i) => i.id === id)) state.library = await acervo.library();
  const item = state.library.find((i) => i.id === id);
  if (item) openPlayer(item);
}

function openPlayer(item) {
  state.current = item;
  const media = $('#player-media');
  media.replaceChildren();
  if (item.exists) {
    if (item.kind === 'video') {
      media.append(el('video', { src: item.fileUrl, controls: true, autoplay: true, poster: item.thumbUrl || undefined }));
    } else {
      media.append(
        el(
          'div',
          { class: 'audio-wrap' },
          item.thumbUrl ? el('img', { src: item.thumbUrl, alt: '' }) : el('div'),
          el('audio', { src: item.fileUrl, controls: true, autoplay: true })
        )
      );
    }
  } else {
    media.append(el('p', { class: 'error missing-file' },`Arquivo não encontrado: ${item.filePath}`));
  }
  $('#player-title').textContent = item.title;
  $('#player-meta').textContent = `${item.author} · ${fmtDuration(item.lengthSeconds)} · ${item.formatLabel} · ${fmtBytes(item.size)} · salvo em ${new Date(item.addedAt).toLocaleDateString('pt-BR')}`;
  $('#player-desc').textContent = item.description || '';
  $('#player').showModal();
}

function closePlayer() {
  $('#player-media').replaceChildren(); // para a reprodução
  if ($('#player').open) $('#player').close();
}

$('#player-close').addEventListener('click', closePlayer);
$('#player').addEventListener('close', () => $('#player-media').replaceChildren());
$('#player').addEventListener('click', (e) => {
  if (e.target === $('#player')) closePlayer();
});
$('#player-open').addEventListener('click', () => {
  $('#player-media').querySelector('video,audio')?.pause();
  acervo.open(state.current.id);
});
$('#player-reveal').addEventListener('click', () => acervo.reveal(state.current.id));
$('#player-yt').addEventListener('click', () => acervo.openYoutube(state.current.videoId));
$('#player-remove').addEventListener('click', () => {
  $('#confirm-delete').checked = state.current.exists;
  $('#confirm').showModal();
});
$('#confirm').addEventListener('close', async () => {
  if ($('#confirm').returnValue !== 'ok') return;
  state.library = await acervo.remove(state.current.id, $('#confirm-delete').checked);
  closePlayer();
  renderLibrary();
});

// ---------------------------------------------------------------------------
// Conta do YouTube (opcional)

function renderAccount(a) {
  state.account = a || { loggedIn: false };
  const { loggedIn, name, handle, photo } = state.account;
  $('#account-label').textContent = loggedIn ? name || 'Conectado' : 'Entrar';
  $('#account-photo').classList.toggle('hidden', !(loggedIn && photo));
  $('#account-icon').classList.toggle('hidden', !!(loggedIn && photo));
  if (loggedIn && photo) $('#account-photo').src = photo;
  $('#menu-out').classList.toggle('hidden', loggedIn);
  $('#menu-in').classList.toggle('hidden', !loggedIn);
  $('#account-who').textContent = loggedIn
    ? `Conectado${name ? ` como ${name}` : ''}${handle ? ` (${handle})` : ''}. Vídeos que exigem login serão salvos com esta conta.`
    : '';
}

function toggleMenu(open) {
  const menu = $('#account-menu');
  const show = open ?? menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !show);
  $('#account-btn').setAttribute('aria-expanded', String(show));
}

async function doLogin() {
  toggleMenu(false);
  $('#account-label').textContent = 'Entrando…';
  const a = await acervo.login();
  renderAccount(a);
  return state.account;
}

$('#account-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleMenu();
});
document.addEventListener('click', (e) => {
  if (!$('#account-menu').contains(e.target)) toggleMenu(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') toggleMenu(false);
});
$('#login-btn').addEventListener('click', doLogin);
$('#logout-btn').addEventListener('click', async () => {
  toggleMenu(false);
  renderAccount(await acervo.logout());
});
$('#import-btn').addEventListener('click', async () => {
  toggleMenu(false);
  const r = await acervo.importCookies();
  if (!r) return;
  if (!r.ok) {
    alert(`Não foi possível importar: ${r.error}`);
    return;
  }
  renderAccount(r);
  if (!r.loggedIn) alert(`${r.imported} cookies importados, mas nenhum de login do YouTube. Exporte os cookies com a conta conectada no navegador.`);
});

// ---------------------------------------------------------------------------
// Inicialização

(async () => {
  renderAccount({ loggedIn: false });
  acervo.account().then(renderAccount);
  const s = await acervo.state();
  $('#out-dir').textContent = s.outputDir;
  $('#ffmpeg-warning').classList.toggle('hidden', s.ffmpeg);
  s.jobs.forEach(upsertJob);
  await loadLibrary();
})();
