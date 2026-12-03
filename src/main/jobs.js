'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { downloadStream } = require('./downloader');
const ffmpeg = require('./ffmpeg');

const TMP_DIR = '.acervo-tmp';

function sanitizeFilename(name) {
  return (
    String(name)
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/, '')
      .trim()
      .slice(0, 150) || 'video'
  );
}

function uniquePath(dir, base, ext) {
  let p = path.join(dir, `${base}.${ext}`);
  for (let i = 2; fs.existsSync(p); i++) p = path.join(dir, `${base} (${i}).${ext}`);
  return p;
}

/** Fatia da barra de progresso reservada ao FFmpeg. */
function procWeightFor(mode) {
  return mode === 'mux' || mode === 'mp3' ? 0.08 : mode === 'remux' ? 0.02 : 0;
}

function streamExt(f) {
  if (f.container === 'webm') return 'webm';
  return f.type === 'audio' ? 'm4a' : 'mp4';
}

class JobManager extends EventEmitter {
  /**
   * @param {{fetch: Function, library: import('./store').Library, thumbsDir: string}} deps
   */
  constructor({ fetch, library, thumbsDir }) {
    super();
    this.fetch = fetch;
    this.library = library;
    this.thumbsDir = thumbsDir;
    this.jobs = new Map();
  }

  list() {
    return [...this.jobs.values()].map((j) => this.#public(j));
  }

  start({ info, option, outputDir }) {
    const job = {
      id: crypto.randomUUID(),
      videoId: info.videoId,
      title: info.title,
      author: info.author,
      thumbnail: info.thumbnail,
      optionLabel: option.label.toUpperCase() === option.ext.toUpperCase() ? option.label : `${option.label} · ${option.ext.toUpperCase()}`,
      status: 'queued',
      progress: 0,
      speed: 0,
      error: null,
      itemId: null,
      createdAt: Date.now(),
      _controller: new AbortController(),
      _lastEmit: 0,
    };
    this.jobs.set(job.id, job);
    this.#emit(job, true);
    this.#run(job, info, option, outputDir);
    return this.#public(job);
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (job && !['done', 'error', 'canceled'].includes(job.status)) job._controller.abort();
  }

  dismiss(id) {
    const job = this.jobs.get(id);
    if (job && ['done', 'error', 'canceled'].includes(job.status)) this.jobs.delete(id);
  }

  async #run(job, info, option, outputDir) {
    const signal = job._controller.signal;
    const tmpDir = path.join(outputDir, TMP_DIR);
    const tmpFiles = [];
    let mode = option.mode;

    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      job.status = 'downloading';
      this.#emit(job, true);

      // Arquivos de entrada do pós-processamento: [vídeo, áudio] (mux) ou [único].
      let inputs = null;
      if (await this.#directWorks(option, signal)) {
        try {
          inputs = await this.#downloadDirect(job, option, tmpDir, tmpFiles, signal, procWeightFor(mode));
        } catch (e) {
          // O servidor pode cortar no meio (ex.: limite sem PO token): tenta a captura.
          if (signal.aborted || e.status !== 403) throw e;
        }
      }
      if (!inputs) {
        if (!option.capture) throw new Error('Download direto recusado e sem alternativa de captura.');
        // A captura entrega vídeo e áudio separados: o "arquivo único" vira junção.
        if (mode === 'direct') mode = 'mux';
        inputs = await this.#capture(job, info, option, tmpDir, tmpFiles, signal, procWeightFor(mode));
      }

      job.speed = 0;
      const procWeight = procWeightFor(mode);
      const base = sanitizeFilename(info.title);
      const outPath = uniquePath(outputDir, base, option.ext);
      const meta = { title: info.title, artist: info.author, comment: `https://youtu.be/${info.videoId}` };
      const ffOpts = {
        signal,
        durationSec: info.lengthSeconds,
        onProgress: (r) => {
          job.progress = 1 - procWeight + r * procWeight;
          this.#emit(job);
        },
      };

      if (mode !== 'direct') {
        job.status = mode === 'mp3' ? 'converting' : mode === 'remux' ? 'finishing' : 'merging';
        this.#emit(job, true);
      }
      if (mode === 'mux') await ffmpeg.mux(inputs[0], inputs[1], outPath, option.ext, meta, ffOpts);
      else if (mode === 'mp3') await ffmpeg.toMp3(inputs[0], outPath, meta, ffOpts);
      else if (mode === 'remux') await ffmpeg.remuxAudio(inputs[0], outPath, option.ext, meta, ffOpts);
      else fs.renameSync(inputs[0], outPath);

      const thumbPath = await this.#saveThumb(info).catch(() => null);
      const item = this.library.add({
        id: crypto.randomUUID(),
        videoId: info.videoId,
        title: info.title,
        author: info.author,
        lengthSeconds: info.lengthSeconds,
        description: info.description,
        kind: option.kind,
        formatLabel: job.optionLabel,
        detail: option.detail,
        ext: option.ext,
        filePath: outPath,
        thumbPath,
        size: fs.statSync(outPath).size,
        addedAt: Date.now(),
      });
      job.itemId = item.id;
      job.progress = 1;
      job.status = 'done';
      this.emit('library-changed');
    } catch (e) {
      if (signal.aborted) job.status = 'canceled';
      else {
        job.status = 'error';
        job.error = e.message;
        // O player recusou por login (idade, anti-bot, membros): a interface oferece entrar.
        job.needsLogin = /faça login|fazer login|sign in|robô|not a bot|idade|your age|membros|members/i.test(e.message);
      }
    } finally {
      await Promise.all(tmpFiles.map((f) => fs.promises.rm(f, { force: true }).catch(() => {})));
      await fs.promises.rmdir(tmpDir).catch(() => {}); // só remove se estiver vazio (outros jobs podem estar usando)
      job.speed = 0;
      this.#emit(job, true);
    }
  }

  /**
   * Testa se as URLs diretas entregam além do primeiro ~1 MB. Sem PO token o
   * servidor libera só o começo do arquivo e responde 403 ao resto.
   */
  async #directWorks(option, signal) {
    if (!option.streams.every((f) => f.url)) return false;
    for (const f of option.streams) {
      const range = f.size && f.size > 1.2 * 1048576 ? '1048576-1049599' : '0-1023';
      try {
        const u = new URL(f.url);
        u.searchParams.set('range', range);
        const res = await this.fetch(u.toString(), {
          headers: f.userAgent ? { 'User-Agent': f.userAgent } : {},
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        });
        await res.arrayBuffer().catch(() => {});
        if (!res.ok) return false;
      } catch (e) {
        if (signal.aborted) throw e;
        return false;
      }
    }
    return true;
  }

  async #downloadDirect(job, option, tmpDir, tmpFiles, signal, procWeight) {
    const parts = option.streams.map((f) => {
      const file = path.join(tmpDir, `${job.id}-${f.itag}.${streamExt(f)}`);
      tmpFiles.push(file);
      return { f, file, done: 0, total: f.size || 0 };
    });
    let speedWindow = { t: Date.now(), bytes: 0 };
    await Promise.all(
      parts.map((p) =>
        downloadStream(this.fetch, p.f.url, p.file, {
          headers: p.f.userAgent ? { 'User-Agent': p.f.userAgent } : {},
          size: p.f.size,
          signal,
          onProgress: (done, total) => {
            p.done = done;
            if (total) p.total = total;
            const all = parts.reduce((n, x) => n + x.total, 0);
            const got = parts.reduce((n, x) => n + x.done, 0);
            job.progress = all ? (got / all) * (1 - procWeight) : 0;
            const now = Date.now();
            if (now - speedWindow.t >= 1000) {
              job.speed = (got - speedWindow.bytes) / ((now - speedWindow.t) / 1000);
              speedWindow = { t: now, bytes: got };
            }
            job.bytes = got;
            job.totalBytes = all || null;
            this.#emit(job);
          },
        })
      )
    );
    return parts.map((p) => p.file);
  }

  async #capture(job, info, option, tmpDir, tmpFiles, signal, procWeight) {
    const { captureStreams } = require('./youtube/capture');
    const videoFile = path.join(tmpDir, `${job.id}-cap-video`);
    const audioFile = path.join(tmpDir, `${job.id}-cap-audio`);
    tmpFiles.push(videoFile, audioFile);
    job.status = 'capturing';
    job.engine = 'capture';
    job.progress = 0;
    job.totalBytes = null;
    this.#emit(job, true);

    let speedWindow = { t: Date.now(), bytes: 0 };
    const r = await captureStreams({
      videoId: info.videoId,
      height: option.capture.height,
      block: option.capture.block,
      needVideo: option.capture.needVideo,
      videoFile,
      audioFile,
      signal,
      onProgress: ({ ratio, bytes }) => {
        job.progress = ratio * (1 - procWeight);
        const now = Date.now();
        if (bytes < speedWindow.bytes) speedWindow = { t: now, bytes }; // captura recomeçou
        if (now - speedWindow.t >= 1000) {
          job.speed = (bytes - speedWindow.bytes) / ((now - speedWindow.t) / 1000);
          speedWindow = { t: now, bytes };
        }
        job.bytes = bytes;
        this.#emit(job);
      },
    });
    return option.capture.needVideo ? [r.video.file, r.audio.file] : [r.audio.file];
  }

  async #saveThumb(info) {
    fs.mkdirSync(this.thumbsDir, { recursive: true });
    const dest = path.join(this.thumbsDir, `${info.videoId}.jpg`);
    if (fs.existsSync(dest)) return dest;
    for (const url of [info.thumbnailHd, info.thumbnail]) {
      try {
        const res = await this.fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) continue;
        fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
        return dest;
      } catch {
        /* tenta a próxima */
      }
    }
    return null;
  }

  #emit(job, force = false) {
    const now = Date.now();
    if (!force && now - job._lastEmit < 200) return;
    job._lastEmit = now;
    this.emit('update', this.#public(job));
  }

  #public(job) {
    const { _controller, _lastEmit, ...rest } = job;
    return rest;
  }
}

module.exports = { JobManager, TMP_DIR };
