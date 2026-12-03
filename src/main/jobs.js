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
      optionLabel: `${option.label} · ${option.ext.toUpperCase()}`,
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
    const parts = option.streams.map((f) => ({
      f,
      file: path.join(tmpDir, `${job.id}-${f.itag}.${streamExt(f)}`),
      done: 0,
      total: f.size || 0,
    }));
    // Peso do processamento (FFmpeg) na barra de progresso.
    const procWeight = option.mode === 'mux' || option.mode === 'mp3' ? 0.08 : option.mode === 'remux' ? 0.02 : 0;
    let speedWindow = { t: Date.now(), bytes: 0 };

    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      job.status = 'downloading';
      this.#emit(job, true);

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

      job.speed = 0;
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

      if (option.mode !== 'direct') {
        job.status = option.mode === 'mp3' ? 'converting' : 'merging';
        this.#emit(job, true);
      }
      if (option.mode === 'mux') await ffmpeg.mux(parts[0].file, parts[1].file, outPath, option.ext, meta, ffOpts);
      else if (option.mode === 'mp3') await ffmpeg.toMp3(parts[0].file, outPath, meta, ffOpts);
      else if (option.mode === 'remux') await ffmpeg.remuxAudio(parts[0].file, outPath, option.ext, meta, ffOpts);
      else fs.renameSync(parts[0].file, outPath);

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
      }
    } finally {
      await Promise.all(parts.map((p) => fs.promises.rm(p.file, { force: true }).catch(() => {})));
      await fs.promises.rmdir(tmpDir).catch(() => {}); // só remove se estiver vazio (outros jobs podem estar usando)
      job.speed = 0;
      this.#emit(job, true);
    }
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
