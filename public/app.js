import { fileKey, projectHash, readProject, cacheFile, recallFile, forgetFiles } from './project.mjs';
import { defaultSettings, outputSize, planClips } from './media-tools.mjs';
import { resetFrames, filmstrip, analyseAudio, waveform, findSilences } from './timeline-media.mjs';

const byId = (id) => document.getElementById(id);
const video = byId('preview');
const track = byId('track');
const ruler = byId('ruler');
const timeline = byId('timeline-content');
const scroll = byId('timeline-scroll');
const settings = { ...defaultSettings };
const future = [];
const originals = new Map();
const stored = new Set();
let zoom = 1;
let restoring = false;
let reconnectOnly = false;
let saveTimer;
let lastHash = location.hash;
let repeatingStep = false;
const browserMode = document.querySelector('meta[name="cutroom-runtime"]').content === 'browser';
const browserMedia = () => import('./browser-media.mjs');
const media = new Map();
const history = [];
const uploadQueue = [];
const heldShiftKeys = new Set();
const displayName = (filename) => filename.replace(/\.[^.]+$/, '') || filename;
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
const segmentLength = (clip) => (clip.end - clip.start) / clip.rate;
const clipId = () => crypto.randomUUID();
const startOffset = 13;

let clips = [];
let segments = [];
let total = 0;
let scale = 75;
let selected = null;
let position = 0;
let playing = false;
let active = null;
let loadedAsset = null;
let pendingCue = null;
let cueSerial = 0;
let dragClip = null;
let trimDrag = null;
let scrubbing = false;
let uploading = false;
let exportJob = null;
let toastTimer;

function clock(seconds, decimals = true) {
  const ticks = Math.floor(Math.max(0, seconds) * 100 + .00001);
  const minutes = Math.floor(ticks / 6000);
  const second = Math.floor(ticks / 100) % 60;
  const base = [minutes, second].map((number) => String(number).padStart(2, '0')).join(':');
  return decimals ? `${base}.${String(ticks % 100).padStart(2, '0')}` : base;
}

function secondsInput(value) {
  return String(Number(value.toFixed(4)));
}

function notify(message) {
  const toast = byId('toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}

function saveNow() {
  clearTimeout(saveTimer);
  if (restoring || !media.size) return;
  const hash = projectHash({ media, clips, selected, position, settings });
  if (hash !== location.hash) {
    window.history.replaceState(null, '', hash);
    if (location.hash !== hash) throw new Error('주소를 갱신하지 못했어요.');
  }
  lastHash = hash;
  byId('save-state').textContent = '주소에 저장됨';
  byId('save-state').classList.remove('warning');
}

function persist(immediate = false) {
  if (restoring || !media.size) return;
  // Avoid browser history rate limits during scrubbing and trim gestures.
  if (!immediate && (scrubbing || trimDrag || repeatingStep || (uploading && uploadQueue.length))) {
    clearTimeout(saveTimer);
    byId('save-state').textContent = '저장 중…';
    saveTimer = setTimeout(() => persist(true), 190);
    return;
  }
  try {
    saveNow();
    return true;
  } catch {
    byId('save-state').textContent = '주소 저장 실패';
    notify('주소를 갱신하지 못했어요. 링크 복사로 최신 편집본을 저장하세요.');
    byId('save-state').classList.add('warning');
    return false;
  }
}

function snapshot() {
  return { clips: clips.map((clip) => ({ ...clip })), selected, position, settings: { ...settings } };
}

function remember() {
  history.push(snapshot());
  future.length = 0;
  if (history.length > 60) history.shift();
}

function selectedSegment() {
  return segments.find((segment) => segment.clip.id === selected);
}

function atTime(time) {
  return segments.find((segment) => time < segment.end) || segments.at(-1);
}

function minLength(clip) {
  return Math.min(.04, media.get(clip.assetId).duration);
}

function insideTrim(segment, time) {
  return segment && time >= segment.start - .00001 && time <= segment.end + .00001;
}

function sourcePosition(segment) {
  return clamp(segment.clip.start + (position - segment.start) * segment.clip.rate, segment.clip.start, segment.clip.end);
}

function computeTimeline() {
  total = clips.reduce((sum, clip) => sum + segmentLength(clip), 0);
  const viewportWidth = scroll.clientWidth || 650;
  scale = Math.min(zoom * Math.min(105, Math.max(18, (viewportWidth - 35) / Math.max(total, 10))), 150000 / Math.max(total, 1));
  let start = 0;
  let x = startOffset;
  segments = clips.map((clip) => {
    const duration = segmentLength(clip);
    const width = Math.max(19, duration * scale);
    const segment = { clip, start, end: start + duration, x, width };
    start += duration;
    x += width;
    return segment;
  });
  timeline.style.width = `${Math.max(viewportWidth, Math.ceil(x + startOffset * 2))}px`;
}

function xAt(time) {
  const segment = atTime(time);
  if (!segment) return startOffset + time * scale;
  if (time > total) return segment.x + segment.width + (time - total) * scale;
  return segment.x + segment.width * (time - segment.start) / (segment.end - segment.start);
}

function timeAt(x) {
  if (x <= startOffset) return 0;
  const segment = segments.find((part) => x < part.x + part.width);
  if (!segment) return total;
  return segment.start + (x - segment.x) / segment.width * (segment.end - segment.start);
}

function thumbnail(asset, className) {
  if (!asset.hasThumb) {
    const blank = document.createElement('span');
    blank.className = className;
    return blank;
  }
  const image = document.createElement('img');
  image.className = className;
  image.src = asset.thumbnailUrl;
  image.alt = '';
  image.draggable = false;
  return image;
}

function renderLibrary() {
  const cards = [...media.values()].map((asset) => {
    const button = document.createElement('button');
    button.className = asset.missing ? 'asset missing' : 'asset';
    button.type = 'button';
    button.title = asset.missing ? `${asset.name} 원본 다시 연결` : `${asset.name} 타임라인에 추가`;
    button.append(thumbnail(asset, 'asset-thumb'));
    const info = document.createElement('div');
    info.className = 'asset-text';
    const name = document.createElement('strong');
    name.textContent = asset.name;
    const duration = document.createElement('span');
    duration.textContent = asset.missing ? '원본 다시 연결' : clock(asset.duration);
    info.append(name, duration);
    const plus = document.createElement('span');
    plus.className = 'icon plus';
    plus.setAttribute('aria-hidden', 'true');
    button.append(info, plus);
    button.addEventListener('click', () => asset.missing ? chooseMissing() : appendClip(asset));
    return button;
  });
  byId('assets').replaceChildren(...cards);
  byId('media-count').textContent = cards.length;
  byId('copy-link').disabled = restoring || !cards.length;
  const count = [...media.values()].filter((asset) => asset.missing).length;
  byId('reconnect').hidden = !count || restoring;
  byId('reconnect').textContent = `원본 ${count}개 다시 연결`;
  byId('library-hint').hidden = !cards.length || !!count;
  updateCacheStatus();
}

function renderRuler() {
  const target = 75 / scale;
  const power = 10 ** Math.floor(Math.log10(target));
  const step = ([1, 2, 5, 10].find((multiple) => multiple * power >= target) || 10) * power;
  const subdivision = step / 5;
  const ticks = document.createDocumentFragment();
  const limit = timeline.clientWidth + 1;
  for (let index = 0; xAt(index * subdivision) < limit; index++) {
    const time = index * subdivision;
    const tick = document.createElement('div');
    tick.className = 'tick';
    tick.style.left = `${xAt(time)}px`;
    if (index % 5 === 0) {
      tick.classList.add('major');
      const mark = document.createElement('span');
      mark.textContent = clock(time, step < 1);
      tick.append(mark);
    }
    ticks.append(tick);
  }
  ruler.replaceChildren(ticks);
}

function renderTrack() {
  resetFrames();
  const cards = segments.map((segment) => {
    const { clip, x, width } = segment;
    const asset = media.get(clip.assetId);
    const element = document.createElement('div');
    element.className = `clip${selected === clip.id ? ' selected' : ''}`;
    element.dataset.id = clip.id;
    element.style.left = `${x}px`;
    element.style.width = `${width - 1}px`;
    const click = document.createElement('button');
    click.className = 'clip-main';
    click.type = 'button';
    click.draggable = true;
    click.title = `${asset.name} · ${clock(clip.start)}–${clock(clip.end)} · ${clip.rate}×`;
    click.setAttribute('aria-pressed', String(clip.id === selected));
    const strip = document.createElement('span');
    strip.className = 'clip-strip';
    filmstrip(strip, asset, clip, width);
    if (asset.missing) element.classList.add('missing');
    if (asset.peaks) element.classList.add('has-wave');
    const caption = document.createElement('span');
    caption.className = 'clip-caption';
    const name = document.createElement('strong');
    name.textContent = displayName(asset.name);
    const rate = document.createElement('span');
    rate.textContent = [clip.volume === 0 ? '음소거' : '', clip.rate === 1 ? '' : `${clip.rate}×`].filter(Boolean).join(' · ');
    caption.append(name, rate);
    click.append(strip, caption);
    if (asset.peaks) click.append(waveform(clip, asset.peaks, width));
    click.addEventListener('click', (event) => {
      if (dragClip) return;
      stopPlayback();
      const focused = event.detail === 0;
      const current = focused ? segment.start : Math.min(timeFromPointer(event), segment.end - .00001);
      setPosition(clamp(current, segment.start, segment.end), clip.id);
      if (focused) track.querySelector(`[data-id="${clip.id}"] .clip-main`)?.focus();
    });
    click.addEventListener('dragstart', (event) => {
      dragClip = clip.id;
      element.classList.add('dragged');
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', clip.id);
    });
    click.addEventListener('dragend', clearDrag);
    element.addEventListener('dragover', (event) => {
      if (!dragClip || dragClip === clip.id) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const rect = element.getBoundingClientRect();
      const after = event.clientX > rect.left + rect.width / 2;
      element.classList.toggle('insert-right', after);
      element.classList.toggle('insert-left', !after);
    });
    element.addEventListener('dragleave', (event) => {
      if (!element.contains(event.relatedTarget)) element.classList.remove('insert-left', 'insert-right');
    });
    element.addEventListener('drop', (event) => {
      if (!dragClip || dragClip === clip.id) return;
      event.preventDefault();
      const from = clips.findIndex((item) => item.id === dragClip);
      const target = clips.findIndex((item) => item.id === clip.id);
      const rect = element.getBoundingClientRect();
      const after = event.clientX > rect.left + rect.width / 2;
      const destination = target + Number(after) - Number(from < target);
      clearDrag();
      moveClip(from, destination);
    });
    element.append(click);
    for (const edge of ['left', 'right']) {
      const handle = document.createElement('button');
      handle.className = `trim-handle ${edge}`;
      handle.type = 'button';
      const label = edge === 'left' ? '시작점 조정' : '끝점 조정';
      handle.title = label;
      handle.setAttribute('aria-label', label);
      handle.addEventListener('pointerdown', (event) => startTrim(event, segment, edge));
      handle.addEventListener('keydown', (event) => {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        const change = (event.key === 'ArrowLeft' ? -.1 : .1) * (event.shiftKey ? 10 : 1);
        const field = edge === 'left' ? 'start' : 'end';
        changeTrim(clip, field, clip[field] + change);
        track.querySelector(`[data-id="${clip.id}"] .trim-handle.${edge}`)?.focus();
      });
      element.append(handle);
    }
    return element;
  });
  track.replaceChildren(...cards);
  byId('timeline-empty').hidden = !!clips.length;
  byId('clip-count').textContent = clips.length;
  byId('total-status').textContent = clips.length ? `클립 ${clips.length}개 · ${clock(total)}` : '클립 0개';
}

function renderInspector() {
  const segment = selectedSegment();
  byId('inspector-empty').hidden = !!segment;
  byId('inspector-body').hidden = !segment;
  if (!segment) return;
  const { clip } = segment;
  const asset = media.get(clip.assetId);
  byId('selected-name').textContent = asset.name;
  byId('selected-name').title = asset.name;
  byId('trim-start').value = secondsInput(clip.start);
  byId('trim-end').value = secondsInput(clip.end);
  byId('trim-start').max = secondsInput(clip.end - minLength(clip));
  byId('trim-end').min = secondsInput(clip.start + minLength(clip));
  byId('trim-end').max = secondsInput(asset.duration);
  byId('rate').value = clip.rate;
  for (const button of byId('speeds').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.rate) === clip.rate));
  }
  byId('clip-length').textContent = clock(segmentLength(clip));
  byId('volume').value = Math.round(clip.volume * 100);
  byId('volume-label').textContent = clip.volume ? byId('volume').value + '%' : '음소거';
  byId('volume').disabled = !asset.hasAudio;
  byId('fill').value = clip.fill ? 'fill' : 'fit';
  byId('align').value = clip.align;
  byId('align-label').textContent = clip.align + '%';
  byId('crop-control').hidden = !clip.fill;
  renderAudioHint(asset);
}

function renderAudioHint(asset) {
  byId('silence').hidden = !asset.peaks;
  const hint = byId('audio-hint');
  hint.hidden = !!asset.peaks;
  hint.textContent = asset.missing ? '원본을 연결해 주세요.' : !asset.hasAudio ? '소리가 없는 원본입니다.'
    : asset.analysing ? '파형 분석 중…' : '이 파일은 파형 분석을 지원하지 않아요.';
}

function sizePreview() {
  const asset = media.get(clips[0]?.assetId);
  if (!asset) return;
  const stage = byId('stage');
  const frame = byId('preview-frame');
  const [w, h] = outputSize(asset.width, asset.height, settings);
  const aspect = w / h;
  const width = Math.min(stage.clientWidth, stage.clientHeight * aspect);
  frame.style.width = `${width}px`;
  frame.style.height = `${width / aspect}px`;
}

function render() {
  byId('aspect').value = settings.aspect;
  byId('zoom-fit').textContent = Math.round(zoom * 100) + '%';
  byId('zoom-in').disabled = zoom >= 16;
  byId('zoom-out').disabled = zoom <= .125;
  computeTimeline();
  sizePreview();
  position = clamp(position, 0, total);
  renderRuler();
  renderTrack();
  renderInspector();
  refreshTransport();
}

function canSplit() {
  if (clips.length >= 300) return false;
  const segment = atTime(position);
  if (!insideTrim(segment, position)) return false;
  const point = sourcePosition(segment);
  const min = minLength(segment.clip);
  return point > segment.clip.start + min - .000001 && point < segment.clip.end - min + .000001;
}

function refreshTransport(follow = false) {
  const hasVideo = !!clips.length;
  const missing = media.get(atTime(position)?.clip.assetId)?.missing;
  const segment = selectedSegment();
  const index = clips.findIndex((clip) => clip.id === selected);
  byId('viewer-empty').hidden = hasVideo;
  byId('preview-frame').hidden = !hasVideo;
  byId('playhead').hidden = !hasVideo;
  byId('current-time').textContent = clock(position);
  byId('duration').textContent = clock(total);
  byId('play').disabled = !hasVideo || missing;
  byId('frame-back').disabled = position <= 0;
  byId('frame-forward').disabled = !hasVideo || position >= total;
  byId('play').setAttribute('aria-label', playing ? '일시 정지' : '재생');
  byId('play').querySelector('.play').classList.toggle('pause', playing);
  byId('mute').disabled = !hasVideo;
  byId('mute').setAttribute('aria-label', video.muted ? '미리보기 음소거 해제' : '미리보기 음소거');
  byId('mute').querySelector('.volume').classList.toggle('muted', video.muted);
  byId('export').disabled = !hasVideo || uploading || restoring || clips.some((clip) => media.get(clip.assetId).missing);
  byId('previous').disabled = !hasVideo || position < .001;
  byId('next').disabled = !hasVideo || position > total - .001;
  byId('undo').disabled = !history.length;
  byId('redo').disabled = !future.length;
  byId('split').disabled = !canSplit();
  byId('move-left').disabled = index <= 0;
  byId('move-right').disabled = index < 0 || index >= clips.length - 1;
  byId('remove').disabled = !segment;
  if (segment) {
    const hasPosition = insideTrim(segment, position);
    const point = hasPosition ? sourcePosition(segment) : 0;
    byId('set-start').disabled = !hasPosition || point > segment.clip.end - minLength(segment.clip);
    byId('set-end').disabled = !hasPosition || point < segment.clip.start + minLength(segment.clip);
  }
  const x = xAt(position);
  byId('playhead').style.left = `${x}px`;
  if (follow && (x < scroll.scrollLeft || x > scroll.scrollLeft + scroll.clientWidth - 24)) {
    scroll.scrollLeft = Math.max(0, x - 28);
  }
}

function applyCue() {
  if (!pendingCue || video.readyState < 1) return;
  const { time, rate, serial } = pendingCue;
  pendingCue = null;
  video.playbackRate = heldShiftKeys.size ? 2 : rate;
  if (Math.abs(video.currentTime - time) > .001) video.currentTime = time;
  byId('preview-note').hidden = true;
  if (playing) {
    video.play().catch((error) => {
      if (serial !== cueSerial || !playing || error.name === 'AbortError') return;
      stopPlayback();
      notify('미리보기를 재생할 수 없어요.');
    });
  }
}

function updatePreviewRate() {
  const boosted = heldShiftKeys.size > 0 && clips.length > 0;
  const label = byId('preview-mode');
  label.textContent = boosted ? '미리보기 2×' : '전체 시퀀스';
  label.classList.toggle('boosted', boosted);
  const clip = clips.find((item) => item.id === active);
  if (clip && !pendingCue) video.playbackRate = boosted ? 2 : clip.rate;
}

function cue() {
  const segment = atTime(position);
  if (!segment) {
    video.pause();
    if (loadedAsset) {
      video.removeAttribute('src');
      video.load();
    }
    loadedAsset = active = pendingCue = null;
    byId('preview-note').hidden = true;
    updatePreviewRate();
    return;
  }
  const { assetId, volume, fill, align } = segment.clip;
  const asset = media.get(assetId);
  video.volume = volume;
  video.style.objectFit = fill ? 'cover' : 'contain';
  video.style.objectPosition = `${align}% ${align}%`;
  video.hidden = !!asset.missing;
  if (asset.missing) {
    stopPlayback();
    loadedAsset = active = pendingCue = null;
    video.removeAttribute('src');
    video.load();
    byId('preview-note').textContent = `${asset.name} · 원본을 다시 선택하세요.`;
    byId('preview-note').hidden = false;
    return;
  }
  active = segment.clip.id;
  pendingCue = { time: sourcePosition(segment), rate: segment.clip.rate, serial: ++cueSerial };
  if (assetId !== loadedAsset) {
    loadedAsset = assetId;
    video.pause();
    byId('preview-note').textContent = '영상을 불러오는 중…';
    byId('preview-note').hidden = false;
    video.src = asset.videoUrl;
    video.load();
  }
  applyCue();
}

function setPosition(time, selection, follow = false) {
  position = clamp(time, 0, total);
  const nextSelection = selection === undefined ? atTime(position)?.clip.id ?? null : selection;
  if (nextSelection !== selected) {
    selected = nextSelection;
    renderTrack();
    renderInspector();
  }
  cue();
  refreshTransport(follow);
  persist();
}

function stopPlayback() {
  playing = false;
  video.pause();
  refreshTransport();
}

function togglePlayback() {
  if (!clips.length) return;
  if (playing) {
    stopPlayback();
    persist();
    return;
  }
  if (position >= total - .001) setPosition(0);
  playing = true;
  cue();
  refreshTransport(true);
}

function advance() {
  const index = clips.findIndex((clip) => clip.id === active);
  if (index < 0) return;
  position = segments[index].end;
  if (index < segments.length - 1) {
    selected = segments[index + 1].clip.id;
    renderTrack();
    renderInspector();
    cue();
  } else {
    stopPlayback();
    video.currentTime = Math.max(segments[index].clip.start, segments[index].clip.end - .001);
    persist();
  }
  refreshTransport(true);
}

function playbackFrame() {
  if (playing && !pendingCue && !video.seeking && !video.paused) {
    const segment = segments.find((item) => item.clip.id === active);
    if (segment) {
      if (video.currentTime >= segment.clip.end - .002) {
        advance();
      } else {
        position = segment.start + clamp((video.currentTime - segment.clip.start) / segment.clip.rate, 0, segment.end - segment.start);
        refreshTransport(true);
      }
    }
  }
  requestAnimationFrame(playbackFrame);
}

video.addEventListener('loadedmetadata', applyCue);
video.addEventListener('ended', () => { if (playing) advance(); });
video.addEventListener('error', () => {
  if (!loadedAsset) return;
  stopPlayback();
  byId('preview-note').textContent = '미리보기를 열 수 없어요.';
  byId('preview-note').hidden = false;
});

function commit(anchorId, anchorTime, sampleEnd = false) {
  computeTimeline();
  const anchor = segments.find((segment) => segment.clip.id === anchorId);
  if (anchor) {
    const endOffset = sampleEnd ? .00001 : 0;
    const local = (clamp(anchorTime, anchor.clip.start, anchor.clip.end) - anchor.clip.start) / anchor.clip.rate;
    position = Math.min(anchor.end - endOffset, anchor.start + local);
  }
  render();
  cue();
  refreshTransport(true);
  persist();
}

function appendClip(asset, saveHistory = true) {
  if (clips.length >= 300) {
    notify('타임라인에는 클립을 최대 300개 추가할 수 있어요.');
    return;
  }
  if (saveHistory) remember();
  stopPlayback();
  const clip = { id: clipId(), assetId: asset.id, start: 0, end: asset.duration, rate: 1, volume: 1, fill: false, align: 50 };
  clips.push(clip);
  selected = clip.id;
  commit(clip.id, 0);
}

function moveClip(from, to) {
  if (from < 0 || to < 0 || to >= clips.length || from === to) return;
  remember();
  stopPlayback();
  const [clip] = clips.splice(from, 1);
  clips.splice(to, 0, clip);
  selected = clip.id;
  commit(clip.id, clip.start);
}

function clearDrag() {
  dragClip = null;
  for (const element of track.children) element.classList.remove('dragged', 'insert-left', 'insert-right');
}

function removeClip() {
  const index = clips.findIndex((item) => item.id === selected);
  if (index < 0) return;
  remember();
  stopPlayback();
  clips.splice(index, 1);
  const next = clips[Math.min(index, clips.length - 1)];
  selected = next?.id ?? null;
  commit(selected, next?.start || 0);
}

function splitClip() {
  if (!canSplit()) return;
  const segment = atTime(position);
  const { clip } = segment;
  const time = sourcePosition(segment);
  const index = clips.indexOf(clip);
  remember();
  stopPlayback();
  const right = { ...clip, id: clipId(), start: time };
  clips.splice(index, 1, { ...clip, end: time }, right);
  selected = right.id;
  commit(right.id, time);
}

function changeTrim(clip, field, raw) {
  if (!Number.isFinite(raw)) return renderInspector();
  const duration = media.get(clip.assetId).duration;
  const value = field === 'start'
    ? clamp(raw, 0, clip.end - minLength(clip))
    : clamp(raw, clip.start + minLength(clip), duration);
  if (Math.abs(value - clip[field]) < .00001) return renderInspector();
  remember();
  stopPlayback();
  clip[field] = value;
  commit(clip.id, value, field === 'end');
}

function changeRate(raw) {
  const segment = selectedSegment();
  if (!segment || !Number.isFinite(raw)) return renderInspector();
  const rate = clamp(raw, .25, 4);
  if (rate === segment.clip.rate) return renderInspector();
  const time = insideTrim(segment, position) ? sourcePosition(segment) : segment.clip.start;
  remember();
  stopPlayback();
  segment.clip.rate = rate;
  commit(segment.clip.id, time, true);
}

function travel(from, to) {
  const state = from.pop();
  if (!state) return;
  stopPlayback();
  to.push(snapshot());
  ({ clips, selected, position } = state);
  Object.assign(settings, state.settings);
  commit();
}

const undo = () => travel(history, future);
const redo = () => travel(future, history);

function startTrim(event, segment, edge) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  stopPlayback();
  trimDrag = {
    id: segment.clip.id,
    original: { ...segment.clip },
    pointer: event.pointerId,
    x: event.clientX,
    scroll: scroll.scrollLeft,
    factor: (segment.clip.end - segment.clip.start) / segment.width,
    field: edge === 'left' ? 'start' : 'end',
    started: false,
  };
  timeline.setPointerCapture(event.pointerId);
}

function moveTrim(event) {
  const drag = trimDrag;
  if (!drag || event.pointerId !== drag.pointer) return;
  const clip = clips.find((item) => item.id === drag.id);
  const delta = event.clientX - drag.x + scroll.scrollLeft - drag.scroll;
  if (!drag.started && Math.abs(delta) < 2) return;
  if (!drag.started) {
    remember();
    drag.started = true;
  }
  const raw = drag.original[drag.field] + delta * drag.factor;
  const duration = media.get(clip.assetId).duration;
  clip[drag.field] = drag.field === 'start'
    ? clamp(raw, 0, clip.end - minLength(clip))
    : clamp(raw, clip.start + minLength(clip), duration);
  commit(clip.id, clip[drag.field], drag.field === 'end');
}

timeline.addEventListener('pointermove', moveTrim);
timeline.addEventListener('lostpointercapture', () => { if (trimDrag) persist(true); trimDrag = null; });

function timeFromPointer(event) {
  return timeAt(event.clientX - timeline.getBoundingClientRect().left);
}

ruler.addEventListener('pointerdown', (event) => {
  if (!clips.length || event.button !== 0) return;
  event.preventDefault();
  stopPlayback();
  scrubbing = true;
  ruler.setPointerCapture(event.pointerId);
  setPosition(timeFromPointer(event));
});
ruler.addEventListener('pointermove', (event) => {
  if (scrubbing) setPosition(timeFromPointer(event));
});
ruler.addEventListener('lostpointercapture', () => { scrubbing = false; persist(true); });
track.addEventListener('click', (event) => {
  if (event.target !== track || !clips.length) return;
  stopPlayback();
  setPosition(timeFromPointer(event));
});

function jump(direction) {
  stopPlayback();
  const segment = atTime(position);
  if (!segment) return;
  const index = segments.indexOf(segment);
  const next = direction > 0 ? segments[index + 1]?.start ?? total
    : position - segment.start > .1 ? segment.start : segments[index - 1]?.start ?? 0;
  setPosition(next, undefined, true);
}

async function request(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '요청을 처리하지 못했어요.');
  return data;
}

let cacheFailed = false;
function updateCacheStatus() {
  byId('clear-files').hidden = !stored.size;
  byId('cache-status').textContent = cacheFailed ? '보관 공간이 부족하거나 저장이 차단됐어요. 원본 파일을 따로 보관하세요.'
    : stored.size ? `보관된 원본 ${stored.size}개` : '';
}

async function keepOriginal(id, file) {
  if (!byId('cache-files').checked) return;
  try {
    await cacheFile(id, file);
    stored.add(id);
  } catch {
    cacheFailed = true;
  }
  updateCacheStatus();
}

function chooseMissing() {
  reconnectOnly = true;
  fileInput.click();
}

function analyse(asset, file) {
  if (!asset.hasAudio) return;
  asset.analysing = true;
  analyseAudio(asset, file).then((peaks) => {
    asset.analysing = false;
    asset.peaks = peaks;
    if (selectedSegment()?.clip.assetId === asset.id) renderAudioHint(asset);
    if (!peaks) return;
    for (const segment of segments) {
      if (segment.clip.assetId !== asset.id) continue;
      const node = track.querySelector(`[data-id="${segment.clip.id}"]`);
      if (!node || node.querySelector('.wave')) continue;
      node.classList.add('has-wave');
      node.querySelector('.clip-main').append(waveform(segment.clip, peaks, segment.width));
    }
  });
}

async function connect(file, key, cached = false) {
  const existing = media.get(key);
  if (existing && !existing.missing) {
    if (!cached) appendClip(existing);
    return;
  }
  if (!existing && media.size >= 300) throw new Error('원본은 최대 300개까지 불러올 수 있어요.');
  const cacheKey = 'cutroom-source-' + key;
  let source;
  if (!browserMode) {
    try {
      const previous = JSON.parse(sessionStorage.getItem(cacheKey));
      if (previous && (await request('/api/session')).assets.includes(previous.id)) source = previous;
    } catch { /* Continue with a fresh local import. */ }
  }
  if (!source) {
    source = browserMode ? await (await browserMedia()).addMedia(file) : await request('/api/media', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) },
      body: file,
    });
    if (!browserMode) {
      try { sessionStorage.setItem(cacheKey, JSON.stringify(source)); } catch { /* Optional optimization. */ }
    }
  }
  if (existing && (existing.size !== file.size || Math.abs(existing.duration - source.duration) > .05
    || existing.width !== source.width || existing.height !== source.height)) {
    throw new Error('원본 영상의 정보가 링크와 달라요.');
  }
  const asset = {
    ...source, id: key, sourceId: source.id, size: file.size,
    videoUrl: source.videoUrl ?? `/api/media/${source.id}/video`,
    thumbnailUrl: source.thumbnailUrl ?? `/api/media/${source.id}/thumbnail`,
  };
  media.set(key, asset);
  originals.set(key, file);
  if (cached) stored.add(key);
  analyse(asset, file);
  renderLibrary();
  if (!existing) appendClip(asset);
  else if (!restoring) {
    render();
    cue();
    persist();
  }
  if (!cached) await keepOriginal(key, file);
}

async function addFiles(list, reconnect = false) {
  if (restoring) return;
  for (const file of list) uploadQueue.push({ file, reconnect });
  if (uploading || !uploadQueue.length) return;
  uploading = true;
  const status = byId('upload-status');
  status.hidden = false;
  refreshTransport();
  while (uploadQueue.length) {
    const { file, reconnect } = uploadQueue.shift();
    status.textContent = `${file.name} 불러오는 중…`;
    try {
      const key = await fileKey(file);
      const existing = media.get(key);
      if (!existing?.missing && (reconnect || [...media.values()].some((a) => a.missing && a.name === file.name))) {
        throw new Error('링크의 원본과 일치하지 않아요. 원래 파일을 선택하세요.');
      }
      await connect(file, key);
    } catch (error) {
      notify(`${file.name} · ${error.message}`);
    }
  }
  status.hidden = true;
  uploading = false;
  persist(true);
  refreshTransport();
}

byId('cache-files').addEventListener('change', async (event) => {
  const enabled = event.target.checked;
  try { localStorage.setItem('cutroom-cache', String(enabled)); } catch { /* Private mode. */ }
  if (enabled) {
    cacheFailed = false;
    for (const [key, file] of originals) await keepOriginal(key, file);
  }
});

byId('clear-files').addEventListener('click', async () => {
  if (!window.confirm('이 프로젝트에 쓰인 원본 보관본을 이 브라우저에서 지울까요? 같은 원본을 쓰는 링크도 다음에 파일을 다시 선택해야 합니다.')) return;
  try {
    await forgetFiles([...stored]);
    stored.clear();
    cacheFailed = false;
    updateCacheStatus();
    notify('브라우저 보관본을 지웠어요. 편집 기록은 링크에 남아 있어요.');
  } catch { notify('보관본을 지우지 못했어요.'); }
});

byId('copy-link').addEventListener('click', async () => {
  let url;
  try {
    const hash = projectHash({ media, clips, position, selected, settings });
    url = location.href.split('#')[0] + hash;
    persist(true);
  } catch { notify('편집 링크가 너무 길어요.'); return; }
  try {
    await navigator.clipboard.writeText(url);
    notify('현재 편집 링크를 복사했어요. 다른 기기에서는 원본을 다시 연결하세요.');
  } catch {
    byId('link-text').value = url;
    byId('link-dialog').showModal();
    byId('link-text').select();
  }
});

function exportData() {
  const clean = byId('filename').value.trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\.mp4$/i, '');
  const name = (clean || 'cutroom') + '.mp4';
  return {
    name, settings: { ...settings },
    clips: clips.map(({ assetId, start, end, rate, volume, fill, align }) =>
      ({ assetId: media.get(assetId).sourceId, start, end, rate, volume, fill, align })),
  };
}

function exportSummary() {
  const first = media.get(clips[0].assetId);
  const [w, h] = outputSize(first.width, first.height, settings);
  const duration = planClips(clips, settings.fps).reduce((sum, item) => sum + item.output, 0);
  byId('export-summary').textContent = `${w} × ${h} · ${settings.fps} fps · ${clock(duration)}`
    + (settings.audio && video.muted ? ' · 미리보기 음소거는 적용되지 않아요.' : '')
    + (browserMode && (w * h > 1920 * 1080 || duration > 600) ? ' 긴 영상이나 고해상도 출력은 브라우저 메모리가 부족할 수 있어요.' : '');
}

function showExport() {
  stopPlayback();
  persist();
  const dialog = byId('export-dialog');
  if (!dialog.open) dialog.showModal();
  if (exportJob?.state === 'running') return;
  if (exportJob?.state === 'done' && exportJob.payload === JSON.stringify(exportData())) {
    paintExport('done', 1);
    return;
  }
  showOptions();
}

function showOptions() {
  for (const key of ['fps', 'resolution', 'quality']) byId(key).value = settings[key];
  byId('include-audio').checked = settings.audio;
  exportSummary();
  paintExport('options');
}

byId('export-options').addEventListener('change', (event) => {
  const control = event.target;
  if (control.id === 'include-audio') settings.audio = control.checked;
  else if (['fps', 'resolution', 'quality'].includes(control.id)) {
    settings[control.id] = control.value === 'source' ? 'source' : Number(control.value);
  }
  exportSummary();
  sizePreview();
  persist();
});

function paintExport(state, progress = 0, error = '') {
  const running = state === 'running';
  byId('export-options').hidden = state !== 'options' && state !== 'error';
  byId('export-status').hidden = state === 'options';
  byId('progress-row').hidden = !running;
  byId('cancel-export').hidden = !running;
  byId('export-again').hidden = state !== 'done';
  byId('download').hidden = state !== 'done';
  byId('export-progress').value = Math.round(progress * 100);
  byId('export-percent').textContent = `${Math.round(progress * 100)}%`;
  const status = byId('export-status');
  if (state === 'done') {
    status.textContent = '영상이 준비됐어요.';
    byId('download').href = exportJob.url ?? `/api/export/${exportJob.id}/download`;
    byId('download').download = exportJob.name;
    if (!byId('export-dialog').open) notify('MP4가 준비됐어요. 내보내기 버튼에서 다운로드할 수 있어요.');
  } else if (running) {
    const seconds = (performance.now() - exportJob.started) / 1000;
    const estimate = progress > .03 && progress < .96 && seconds > 2
      ? ` · 약 ${Math.ceil(seconds * (1 - progress) / progress)}초 남음` : '';
    status.textContent = (progress >= .96 ? 'MP4를 완성하고 있어요.' : '클립을 처리하고 있어요.') + estimate;
  } else {
    status.textContent = error;
  }
}

async function cancelLocal(job) {
  try {
    await request(`/api/export/${job.id}`, { method: 'DELETE' });
  } catch {
    notify('서버에서 작업이 취소됐는지 확인하지 못했어요.');
  }
}

async function runExport() {
  if (!clips.length || exportJob?.state === 'running') return;
  const data = exportData();
  if (exportJob?.url) URL.revokeObjectURL(exportJob.url);
  const job = {
    payload: JSON.stringify(data), name: data.name, state: 'running',
    controller: new AbortController(), started: performance.now(),
  };
  exportJob = job;
  const { signal } = job.controller;
  paintExport('running');
  try {
    if (browserMode) {
      const { renderMovie } = await browserMedia();
      const url = await renderMovie(data.clips, data.settings, (progress) => {
        if (!signal.aborted) paintExport('running', progress);
      }, signal);
      if (signal.aborted) return URL.revokeObjectURL(url);
      job.url = url;
      job.state = 'done';
      paintExport('done', 1);
      return;
    }
    const { id } = await request('/api/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: job.payload,
    });
    job.id = id;
    if (signal.aborted) return cancelLocal(job);
    while (job.state === 'running') {
      const result = await request(`/api/export/${id}`);
      if (signal.aborted) return;
      job.state = result.state;
      paintExport(result.state, result.progress, result.error);
      if (result.state === 'running') await new Promise((resolve) => setTimeout(resolve, 350));
    }
  } catch (error) {
    if (signal.aborted) return;
    job.state = 'error';
    paintExport('error', 0, error.message || '영상을 만들지 못했어요. 해상도를 낮춰 다시 시도해 주세요.');
  }
}

byId('cancel-export').addEventListener('click', async () => {
  const job = exportJob;
  if (job?.state !== 'running') return;
  job.state = 'cancelled';
  job.controller.abort();
  if (job.id) await cancelLocal(job);
  if (job !== exportJob) return;
  showOptions();
  paintExport('error', 0, '내보내기를 취소했어요.');
});
byId('start-export').addEventListener('click', runExport);
byId('export-again').addEventListener('click', showOptions);

function stepFrame(direction) {
  if (!clips.length) return;
  stopPlayback();
  const fps = settings.fps;
  const current = position * fps;
  const next = direction < 0 ? Math.ceil(current - .00001) - 1 : Math.floor(current + .00001) + 1;
  setPosition(next / fps, undefined, true);
}

function changeZoom(amount) {
  zoom = clamp(amount, .125, 16);
  render();
  scroll.scrollLeft = Math.max(0, xAt(position) - scroll.clientWidth / 2);
}

byId('zoom-in').addEventListener('click', () => changeZoom(zoom * 2));
byId('zoom-out').addEventListener('click', () => changeZoom(zoom / 2));
byId('zoom-fit').addEventListener('click', () => changeZoom(1));
byId('frame-back').addEventListener('click', () => stepFrame(-1));
byId('frame-forward').addEventListener('click', () => stepFrame(1));
byId('aspect').addEventListener('change', (event) => {
  remember();
  settings.aspect = event.target.value;
  sizePreview();
  refreshTransport();
  persist();
});

byId('fill').addEventListener('change', (event) => {
  const { clip } = selectedSegment();
  remember();
  stopPlayback();
  clip.fill = event.target.value === 'fill';
  commit();
});

for (const field of ['align', 'volume']) {
  const input = byId(field);
  let changed = false;
  input.addEventListener('input', () => {
    const { clip } = selectedSegment();
    if (!changed) remember();
    changed = true;
    stopPlayback();
    const n = input.valueAsNumber;
    clip[field] = field === 'volume' ? n / 100 : n;
    byId(field + '-label').textContent = n === 0 && field === 'volume' ? '음소거' : n + '%';
    cue();
  });
  input.addEventListener('change', () => {
    changed = false;
    renderTrack();
    persist(true);
  });
}

let silences = [];
function detectSilences() {
  const { clip } = selectedSegment();
  const peaks = media.get(clip.assetId).peaks;
  silences = findSilences(clip, peaks, Number(byId('threshold').value), Number(byId('pause-length').value));
  const seconds = silences.reduce((sum, [a, b]) => sum + (b - a) / clip.rate, 0);
  const tooMany = clips.length + silences.length > 300;
  byId('silence-summary').textContent = tooMany ? '분할 후 클립이 300개를 넘어요. 최소 길이를 늘려 주세요.'
    : silences.length ? `${silences.length}곳 · ${seconds.toFixed(2)}초 단축` : '해당하는 무음 구간이 없어요.';
  byId('apply-silence').disabled = !silences.length || tooMany;
}

byId('silence').addEventListener('click', () => {
  stopPlayback();
  detectSilences();
  byId('silence-dialog').showModal();
});
byId('silence-dialog').addEventListener('change', detectSilences);
byId('close-silence').addEventListener('click', () => byId('silence-dialog').close());
byId('apply-silence').addEventListener('click', () => {
  const { clip } = selectedSegment();
  const kept = [];
  let start = clip.start;
  for (const [a, b] of silences) {
    kept.push({ ...clip, id: clipId(), start, end: a });
    start = b;
  }
  kept.push({ ...clip, id: clipId(), start });
  remember();
  clips.splice(clips.indexOf(clip), 1, ...kept);
  selected = kept[0].id;
  byId('silence-dialog').close();
  commit(selected, clip.start);
});

const fileInput = byId('files');
const dropzone = byId('dropzone');
for (const id of ['import', 'hero-import', 'dropzone']) byId(id).addEventListener('click', () => {
  reconnectOnly = false;
  fileInput.click();
});
byId('reconnect').addEventListener('click', chooseMissing);
fileInput.addEventListener('cancel', () => { reconnectOnly = false; });
fileInput.addEventListener('change', () => {
  void addFiles(fileInput.files, reconnectOnly);
  reconnectOnly = false;
  fileInput.value = '';
});
document.addEventListener('dragover', (event) => {
  if (event.dataTransfer.types.includes('Files')) {
    event.preventDefault();
    dropzone.classList.add('drag-over');
  }
});
document.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) dropzone.classList.remove('drag-over');
});
document.addEventListener('drop', (event) => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  dropzone.classList.remove('drag-over');
  void addFiles(event.dataTransfer.files);
});

byId('play').addEventListener('click', togglePlayback);
byId('previous').addEventListener('click', () => jump(-1));
byId('next').addEventListener('click', () => jump(1));
byId('mute').addEventListener('click', () => { video.muted = !video.muted; refreshTransport(); });
byId('undo').addEventListener('click', undo);
byId('redo').addEventListener('click', redo);
byId('split').addEventListener('click', splitClip);
byId('remove').addEventListener('click', removeClip);
byId('move-left').addEventListener('click', () => {
  const index = clips.findIndex((clip) => clip.id === selected);
  moveClip(index, index - 1);
});
byId('move-right').addEventListener('click', () => {
  const index = clips.findIndex((clip) => clip.id === selected);
  moveClip(index, index + 1);
});
for (const [id, field] of [['trim-start', 'start'], ['trim-end', 'end']]) {
  byId(id).addEventListener('change', (event) => {
    const segment = selectedSegment();
    if (segment) changeTrim(segment.clip, field, event.target.valueAsNumber);
  });
}
for (const [id, field] of [['set-start', 'start'], ['set-end', 'end']]) {
  byId(id).addEventListener('click', () => {
    const segment = selectedSegment();
    if (insideTrim(segment, position)) changeTrim(segment.clip, field, sourcePosition(segment));
  });
}
byId('rate').addEventListener('change', (event) => changeRate(event.target.valueAsNumber));
byId('speeds').addEventListener('click', (event) => {
  const button = event.target.closest('[data-rate]');
  if (button) changeRate(Number(button.dataset.rate));
});
byId('export').addEventListener('click', showExport);
byId('close-export').addEventListener('click', () => byId('export-dialog').close());
document.addEventListener('keydown', (event) => {
  if (restoring || event.defaultPrevented || event.target.closest('input, textarea, [contenteditable], dialog')
      || document.querySelector('dialog[open]')) return;
  if (!event.metaKey && !event.ctrlKey && !event.altKey && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
    if (event.target.closest('select')) return;
    event.preventDefault();
    repeatingStep = event.repeat;
    stepFrame(event.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  if (event.key === 'Shift' && !event.metaKey && !event.ctrlKey && !event.altKey && clips.length) {
    heldShiftKeys.add(event.code);
    updatePreviewRate();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && (event.code === 'KeyZ' || event.key.toLowerCase() === 'z')) {
    event.preventDefault();
    if (event.shiftKey) redo();
    else undo();
  } else if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.repeat) {
    if (event.code === 'Space' && (!event.target.closest('button, a') || event.target.closest('.clip-main'))) {
      event.preventDefault();
      togglePlayback();
    } else if ((event.code === 'KeyS' || event.key.toLowerCase() === 's') && canSplit()) {
      event.preventDefault();
      splitClip();
    } else if (['Delete', 'Backspace'].includes(event.key) && selected) {
      event.preventDefault();
      removeClip();
    }
  }
});
document.addEventListener('keyup', (event) => {
  if (repeatingStep && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
    repeatingStep = false;
    persist(true);
  }
  if (heldShiftKeys.delete(event.code)) updatePreviewRate();
});
window.addEventListener('blur', () => {
  if (repeatingStep) { repeatingStep = false; persist(true); }
  if (!heldShiftKeys.size) return;
  heldShiftKeys.clear();
  updatePreviewRate();
});

async function restore() {
  try { byId('cache-files').checked = localStorage.getItem('cutroom-cache') !== 'false'; } catch { /* Optional. */ }
  if (!location.hash) {
    renderLibrary();
    render();
    return;
  }
  restoring = true;
  const status = byId('upload-status');
  const workspace = document.querySelector('.workspace');
  workspace.inert = true;
  try {
    const saved = readProject(location.hash);
    for (const asset of saved.assets) media.set(asset.id, asset);
    ({ clips, selected, position } = saved);
    Object.assign(settings, saved.settings);
    renderLibrary();
    render();
    byId('save-state').textContent = '원본 확인 중…';
    status.hidden = false;
    for (const asset of saved.assets) {
      status.textContent = `${asset.name} 복원 중…`;
      try {
        const file = await recallFile(asset.id);
        if (file && await fileKey(file) === asset.id) await connect(file, asset.id, true);
      } catch {
        // Preserve the timeline even if storage is unavailable or the file can't be opened.
      }
    }
    byId('save-state').textContent = '주소에 저장됨';
    if ([...media.values()].some((a) => a.missing)) notify('편집 기록을 복원했어요. 원본 영상을 다시 연결하세요.');
  } catch {
    byId('save-state').textContent = '편집 링크 오류';
    byId('save-state').classList.add('warning');
    notify('편집 링크를 읽을 수 없어요. 주소를 빠짐없이 복사했는지 확인해 주세요.');
  } finally {
    restoring = false;
    workspace.inert = false;
    status.hidden = true;
    renderLibrary();
    render();
    cue();
    refreshTransport(true);
  }
}

window.addEventListener('hashchange', () => {
  if (location.hash === lastHash) return;
  clearTimeout(saveTimer);
  restoring = true;
  location.reload();
});
function flush() {
  if (location.hash === lastHash && media.size && !restoring) persist(true);
}
window.addEventListener('pagehide', flush);
document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
new ResizeObserver(render).observe(scroll);
new ResizeObserver(sizePreview).observe(byId('stage'));
void restore();
requestAnimationFrame(playbackFrame);
