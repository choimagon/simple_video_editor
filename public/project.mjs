import { settingsFor } from './media-tools.mjs';

import { fullBox, validLayer } from './composition.mjs';
const maxLength = 512 * 1024;
const safeName = (name) => typeof name === 'string' && name.length > 0 && name.length <= 512 && !/[\x00-\x1f]/.test(name);
const round = (v) => Number(v.toFixed(8));

function base64url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// Sample the file so reopening a large video doesn't require reading it all into RAM.
export async function fileKey(file) {
  const size = 64 * 1024;
  const limit = Math.max(0, file.size - size);
  const pieces = [String(file.size), ...[0, Math.floor(limit / 2), limit].map((start) => file.slice(start, start + size))];
  const digest = await crypto.subtle.digest('SHA-256', await new Blob(pieces).arrayBuffer());
  return base64url(new Uint8Array(digest, 0, 18));
}

export function projectHash({ media, clips, position, selected, settings }) {
  if (!media.size && !clips.length && !settings.tracks) return '';
  const unlocked = clips.flatMap((c, i) => c.lockRatio === false ? [i] : []);
  const multi = settings.tracks || unlocked.length || clips.some(c => c.shape || c.lane || c.offset != null
    || Object.keys(fullBox).some(k => c[k] != null && c[k] !== fullBox[k]));
  const prefix = multi ? '#cutroom=2.' : '#cutroom=1.';
  const indices = new Map();
  const sources = Array.from(media.values(), ({ id, name, size, duration, width, height }, i) => {
    indices.set(id, i);
    return [id, name, size, duration, width, height];
  });
  const edits = clips.map((c) => [
    c.shape ? -1 : indices.get(c.assetId), round(c.start), round(c.end), c.rate, c.volume, Number(c.fill), c.align,
    ...(multi ? [c.lane ?? 0, c.offset == null ? null : round(c.offset),
      ...Object.keys(fullBox).map(k => c[k] ?? fullBox[k])] : []),
    ...(c.shape ? [c.shape, c.text, c.color, c.ink, c.font] : []),
  ]);
  const data = [sources, edits, round(position), clips.findIndex((clip) => clip.id === selected), settings];
  if (unlocked.length) data.push(unlocked);
  const hash = prefix + base64url(new TextEncoder().encode(JSON.stringify(data)));
  if (hash.length > maxLength) throw new Error('편집 링크가 너무 길어요.');
  return hash;
}

export function readProject(hash) {
  function check(condition) {
    if (!condition) throw new Error('올바른 편집 링크가 아니에요.');
  }
  const prefix = hash.startsWith('#cutroom=2.') ? '#cutroom=2.' : '#cutroom=1.';
  check(hash.startsWith(prefix) && hash.length <= maxLength);
  const payload = hash.slice(prefix.length);
  check(/^[a-zA-Z0-9_-]+$/.test(payload));
  const bytes = Uint8Array.from(atob(payload.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  check(Array.isArray(data));
  const [sources, edits, position, selectedIndex, output, unlocked = []] = data;
  check(Array.isArray(sources) && (sources.length || prefix === '#cutroom=2.') && sources.length <= 300);
  check(Array.isArray(edits) && edits.length <= 300);
  check(Array.isArray(unlocked) && unlocked.length <= edits.length && unlocked.every(i => Number.isInteger(i) && i >= 0 && i < edits.length));
  const ids = new Set();
  const assets = sources.map((entry) => {
    check(Array.isArray(entry));
    const [id, name, size, duration, width, height] = entry;
    check(typeof id === 'string' && /^[\w-]{24}$/.test(id) && !ids.has(id));
    check(safeName(name) && Number.isSafeInteger(size) && size > 0);
    check(Number.isFinite(duration) && duration > 0 && duration < 1e8);
    check([width, height].every((v) => Number.isInteger(v) && v >= 1 && v <= 65536));
    ids.add(id);
    return { id, name, size, duration, width, height, missing: true };
  });
  const clips = edits.map((entry) => {
    check(Array.isArray(entry));
    const [i, start, end, rate, volume, fill, align, lane = 0, offset = null,
      x = 0, y = 0, w = 1, h = 1, opacity = 1, shape, text, color, ink, font] = entry;
    check(Number.isInteger(i) && (i === -1 ? !!shape : assets[i] && !shape) && [0, 1].includes(fill));
    const clip = { id: crypto.randomUUID(), assetId: assets[i]?.id, start, end, rate, volume,
      fill: Boolean(fill), align, lane, offset, x, y, w, h, opacity };
    if (shape) Object.assign(clip, { shape, text, color, ink, font });
    check(validLayer(clip, assets[i]?.duration));
    return clip;
  });
  for (const index of unlocked) clips[index].lockRatio = false;
  check(Number.isInteger(selectedIndex) && selectedIndex >= -1 && selectedIndex < clips.length);
  check(Number.isFinite(position) && position >= 0);
  return { assets, clips, selected: clips[selectedIndex]?.id ?? null, position, settings: settingsFor(output) };
}

let database;
async function transact(mode, action) {
  database ??= new Promise((resolve, reject) => {
    const open = indexedDB.open('cutroom-originals-v1', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('videos');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('videos', mode);
    const request = action(tx.objectStore('videos'));
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = () => reject(tx.error);
  });
}

export const recallFile = (id) => transact('readonly', (store) => store.get(id));
export const cacheFile = (id, file) => transact('readwrite', (store) => store.put(file, id));
export const forgetFiles = (ids) => transact('readwrite', (store) => { for (const id of ids) store.delete(id); });
