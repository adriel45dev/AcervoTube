'use strict';
/**
 * Download de um stream googlevideo usando a pilha de rede do Chromium.
 *
 * Os servidores limitam a velocidade de downloads feitos numa única requisição
 * longa; baixar em blocos de ~10 MB via parâmetro `range` mantém a velocidade
 * máxima. Cada bloco tem retentativas e retoma de onde parou.
 */
const fs = require('node:fs');

const CHUNK = 10 * 1024 * 1024;
const MAX_RETRIES = 5;

async function probeSize(fetchFn, url, headers, signal) {
  const res = await fetchFn(withRange(url, 0, 0), { headers, signal });
  await res.arrayBuffer().catch(() => {});
  if (!res.ok) throw httpError(res.status);
  const cr = res.headers.get('content-range');
  const m = cr && /\/(\d+)$/.exec(cr);
  return m ? Number(m[1]) : null;
}

function withRange(url, start, end) {
  const u = new URL(url);
  u.searchParams.set('range', `${start}-${end}`);
  return u.toString();
}

function httpError(status) {
  const e = new Error(status === 403 ? 'Acesso negado pelo servidor (HTTP 403). Analise o link novamente.' : `HTTP ${status}`);
  e.status = status;
  return e;
}

/**
 * @param {(url: string, init: object) => Promise<Response>} fetchFn  session.fetch
 * @param {string} url
 * @param {string} dest
 * @param {{headers?: object, size?: number|null, signal?: AbortSignal, onProgress?: (done:number,total:number|null)=>void}} opts
 */
async function downloadStream(fetchFn, url, dest, opts = {}) {
  const { headers = {}, signal, onProgress = () => {} } = opts;
  let total = opts.size || (await probeSize(fetchFn, url, headers, signal));
  const fh = await fs.promises.open(dest, 'w');
  let done = 0;
  try {
    if (!total) {
      // Tamanho desconhecido: requisição única.
      const res = await fetchFn(url, { headers, signal });
      if (!res.ok) throw httpError(res.status);
      for await (const chunk of iterate(res.body)) {
        await fh.write(chunk);
        done += chunk.length;
        onProgress(done, null);
      }
      return done;
    }

    while (done < total) {
      const end = Math.min(done + CHUNK, total) - 1;
      let attempt = 0;
      for (;;) {
        try {
          const res = await fetchFn(withRange(url, done, end), { headers, signal });
          if (!res.ok) throw httpError(res.status);
          for await (const chunk of iterate(res.body)) {
            await fh.write(chunk, 0, chunk.length, done);
            done += chunk.length;
            onProgress(done, total);
          }
          if (done < end + 1) throw new Error('bloco incompleto');
          break;
        } catch (e) {
          if (signal?.aborted) throw e;
          if (e.status && e.status >= 400 && e.status < 500 && e.status !== 429) throw e;
          if (++attempt > MAX_RETRIES) throw e;
          await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
      }
    }
    return done;
  } finally {
    await fh.close();
  }
}

async function* iterate(body) {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
  } finally {
    reader.releaseLock();
  }
}

module.exports = { downloadStream };
