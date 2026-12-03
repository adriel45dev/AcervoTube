'use strict';
/**
 * Reorganiza um stream capturado do player (MP4 fragmentado ou WebM).
 *
 * O player pode reenviar pedaços, recomeçar do início ou entregar o último
 * fragmento duas vezes. Gravar na ordem de chegada gera arquivos com
 * carimbos de tempo fora de ordem (duração errada, saltos). Aqui cada
 * fragmento é indexado pelo próprio carimbo de tempo: os duplicados são
 * descartados e o resto é reescrito em ordem, depois do cabeçalho.
 */
const fs = require('node:fs');

// --------------------------------------------------------------------------
// MP4 fragmentado: ftyp + moov (init) e pares moof+mdat (fragmentos)

function mp4Boxes(b, start, end) {
  const out = [];
  let o = start;
  while (o + 8 <= end) {
    let size = b.readUInt32BE(o);
    const type = b.toString('latin1', o + 4, o + 8);
    let header = 8;
    if (size === 1) {
      size = Number(b.readBigUInt64BE(o + 8));
      header = 16;
    } else if (size === 0) size = end - o;
    if (size < header || o + size > end) throw new Error(`caixa MP4 inválida em ${o}`);
    out.push({ type, start: o, end: o + size, header });
    o += size;
  }
  return out;
}

function fragmentTime(b, moof) {
  for (const traf of mp4Boxes(b, moof.start + moof.header, moof.end)) {
    if (traf.type !== 'traf') continue;
    for (const k of mp4Boxes(b, traf.start + traf.header, traf.end)) {
      if (k.type !== 'tfdt') continue;
      const version = b[k.start + 8];
      return version === 1 ? Number(b.readBigUInt64BE(k.start + 12)) : b.readUInt32BE(k.start + 12);
    }
  }
  return null;
}

function repairMp4(b) {
  const top = mp4Boxes(b, 0, b.length);
  const init = [];
  const frags = new Map();
  let sawMoov = false;
  for (let i = 0; i < top.length; i++) {
    const box = top[i];
    if (box.type === 'ftyp' || box.type === 'moov') {
      // Só o primeiro cabeçalho; reinícios do player repetem o mesmo init.
      if (!sawMoov) init.push(b.subarray(box.start, box.end));
      if (box.type === 'moov') sawMoov = true;
    } else if (box.type === 'moof') {
      const mdat = top[i + 1];
      if (!mdat || mdat.type !== 'mdat') continue;
      const t = fragmentTime(b, box);
      if (t === null) throw new Error('fragmento sem tfdt');
      if (!frags.has(t)) frags.set(t, b.subarray(box.start, mdat.end));
      i++;
    }
    // sidx/emsg/etc. são descartados: índices antigos não valem após reordenar.
  }
  if (!sawMoov || !frags.size) throw new Error('MP4 sem cabeçalho ou fragmentos');
  const sorted = [...frags.entries()].sort((a, c) => a[0] - c[0]).map(([, buf]) => buf);
  return { data: Buffer.concat([...init, ...sorted]), fragments: frags.size };
}

// --------------------------------------------------------------------------
// WebM (EBML): cabeçalho EBML + Segment { Info, Tracks, Cluster... }

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_CLUSTER = 0x1f43b675;
const ID_TIMECODE = 0xe7;
const ID_SEEKHEAD = 0x114d9b74;
const ID_CUES = 0x1c53bb6b;
const ID_VOID = 0xec;
const ID_TRACKS = 0x1654ae6b;

function readId(b, o) {
  const first = b[o];
  let len = 1;
  while (len <= 4 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 4) throw new Error(`ID EBML inválido em ${o}`);
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + b[o + i];
  return { id, len };
}

function readSize(b, o) {
  const first = b[o];
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8) throw new Error(`tamanho EBML inválido em ${o}`);
  let value = first & (0xff >> len);
  let allOnes = value === 0xff >> len;
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[o + i];
    if (b[o + i] !== 0xff) allOnes = false;
  }
  return { size: allOnes ? null : value, len };
}

function readElement(b, o) {
  const { id, len: idLen } = readId(b, o);
  const { size, len: sizeLen } = readSize(b, o + idLen);
  const dataStart = o + idLen + sizeLen;
  return { id, start: o, dataStart, end: size === null ? null : dataStart + size };
}

function clusterTime(b, cluster) {
  let o = cluster.dataStart;
  while (o < cluster.end) {
    const el = readElement(b, o);
    if (el.end === null) break;
    if (el.id === ID_TIMECODE) {
      let v = 0;
      for (let i = el.dataStart; i < el.end; i++) v = v * 256 + b[i];
      return v;
    }
    o = el.end;
  }
  return null;
}

function repairWebm(b) {
  const head = readElement(b, 0);
  if (head.id !== ID_EBML || head.end === null) throw new Error('WebM sem cabeçalho EBML');
  const ebmlHeader = b.subarray(0, head.end);

  const init = [];
  const clusters = new Map();
  let sawTracks = false;
  let o = head.end;
  while (o < b.length) {
    const el = readElement(b, o);
    if (el.id === ID_SEGMENT) {
      o = el.dataStart; // entra no Segment (pode haver mais de um após reinícios)
      continue;
    }
    if (el.id === ID_EBML) {
      if (el.end === null) throw new Error('cabeçalho EBML repetido sem tamanho');
      o = el.end;
      continue;
    }
    if (el.end === null) throw new Error('elemento WebM sem tamanho');
    if (el.end > b.length) break; // final truncado
    if (el.id === ID_CLUSTER) {
      const t = clusterTime(b, el);
      if (t === null) throw new Error('cluster sem Timecode');
      if (!clusters.has(t)) clusters.set(t, b.subarray(el.start, el.end));
    } else {
      // Cabeçalho (Info, Tracks...) só até o primeiro Tracks: reinícios repetem o mesmo.
      // Índices (SeekHead, Cues) apontam posições antigas e são descartados.
      if (!sawTracks && el.id !== ID_SEEKHEAD && el.id !== ID_CUES && el.id !== ID_VOID) {
        init.push(b.subarray(el.start, el.end));
      }
      if (el.id === ID_TRACKS) sawTracks = true;
    }
    o = el.end;
  }
  if (!sawTracks || !clusters.size) throw new Error('WebM sem Tracks ou clusters');
  const segmentHeader = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]); // tamanho desconhecido
  const sorted = [...clusters.entries()].sort((a, c) => a[0] - c[0]).map(([, buf]) => buf);
  return { data: Buffer.concat([ebmlHeader, segmentHeader, ...init, ...sorted]), fragments: clusters.size };
}

// --------------------------------------------------------------------------

/** Reorganiza o arquivo no lugar. Devolve o número de fragmentos mantidos. */
function repairFile(file) {
  const b = fs.readFileSync(file);
  let r;
  if (b.length >= 8 && b.toString('latin1', 4, 8) === 'ftyp') r = repairMp4(b);
  else if (b.length >= 4 && b.readUInt32BE(0) === ID_EBML) r = repairWebm(b);
  else throw new Error('formato de mídia desconhecido');
  fs.writeFileSync(file, r.data);
  return r.fragments;
}

module.exports = { repairFile, repairMp4, repairWebm, _internal: { mp4Boxes, readElement } };
