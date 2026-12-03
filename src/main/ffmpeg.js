'use strict';
/**
 * FFmpeg local (binário empacotado via ffmpeg-static), usado só para juntar
 * vídeo+áudio sem recodificar e para converter em MP3. Nada sai da máquina.
 */
const fs = require('node:fs');
const { spawn } = require('node:child_process');

let ffmpegPath = null;
try {
  ffmpegPath = require('ffmpeg-static');
  if (ffmpegPath) ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) ffmpegPath = null;
} catch {
  ffmpegPath = null;
}

const available = () => !!ffmpegPath;

/**
 * @param {string[]} args
 * @param {{signal?: AbortSignal, durationSec?: number, onProgress?: (ratio:number)=>void}} opts
 */
function run(args, { signal, durationSec, onProgress } = {}) {
  if (!ffmpegPath) return Promise.reject(new Error('FFmpeg não está disponível'));
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ['-hide_banner', '-nostdin', '-y', ...args], { windowsHide: true });
    let tail = '';
    const onAbort = () => proc.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort, { once: true });

    proc.stderr.on('data', (d) => {
      const s = d.toString();
      tail = (tail + s).slice(-4000);
      const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s);
      if (m && durationSec && onProgress) {
        const t = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        onProgress(Math.min(1, t / durationSec));
      }
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(Object.assign(new Error('cancelado'), { name: 'AbortError' }));
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg falhou (código ${code}): ${tail.trim().split('\n').slice(-3).join(' | ')}`));
    });
  });
}

function metadataArgs(meta) {
  const out = [];
  if (meta.title) out.push('-metadata', `title=${meta.title}`);
  if (meta.artist) out.push('-metadata', `artist=${meta.artist}`);
  if (meta.comment) out.push('-metadata', `comment=${meta.comment}`);
  return out;
}

function mux(videoPath, audioPath, outPath, ext, meta, opts) {
  return run(
    [
      '-i', videoPath,
      '-i', audioPath,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c', 'copy',
      ...metadataArgs(meta),
      ...(ext === 'mp4' ? ['-movflags', '+faststart'] : []),
      outPath,
    ],
    opts
  );
}

function remuxAudio(inPath, outPath, ext, meta, opts) {
  return run(
    ['-i', inPath, '-vn', '-c:a', 'copy', ...metadataArgs(meta), ...(ext === 'm4a' ? ['-movflags', '+faststart'] : []), outPath],
    opts
  );
}

function toMp3(inPath, outPath, meta, opts) {
  return run(['-i', inPath, '-vn', '-c:a', 'libmp3lame', '-q:a', '0', '-id3v2_version', '3', ...metadataArgs(meta), outPath], opts);
}

module.exports = { available, mux, remuxAudio, toMp3 };
