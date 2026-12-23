const byId = (id) => document.getElementById(id);
const video = byId('preview');
const track = byId('track');
const ruler = byId('ruler');
const timeline = byId('timeline-content');
const scroll = byId('timeline-scroll');
const projectKey = 'cutroom-project-v1';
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

function persist() {
  if (browserMode) return;
  try {
    sessionStorage.setItem(projectKey, JSON.stringify({ assets: [...media.values()], clips, selected, position }));
  } catch {
    // Editing remains usable if browser storage is disabled.
  }
}

function remember() {
  history.push({ clips: clips.map((clip) => ({ ...clip })), selected, position });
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
  scale = Math.min(105, Math.max(18, (viewportWidth - 35) / Math.max(total, 10)), 150000 / Math.max(total, 1));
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
  image.src = asset.thumbnailUrl ?? `/api/media/${asset.id}/thumbnail`;
  image.alt = '';
  image.draggable = false;
  return image;
}

function renderLibrary() {
  const cards = [...media.values()].map((asset) => {
    const button = document.createElement('button');
    button.className = 'asset';
    button.type = 'button';
    button.title = `${asset.name} 타임라인에 추가`;
    button.append(thumbnail(asset, 'asset-thumb'));
    const info = document.createElement('div');
    info.className = 'asset-text';
    const name = document.createElement('strong');
    name.textContent = asset.name;
    const duration = document.createElement('span');
    duration.textContent = clock(asset.duration);
    info.append(name, duration);
    const plus = document.createElement('span');
    plus.className = 'icon plus';
    plus.setAttribute('aria-hidden', 'true');
    button.append(info, plus);
    button.addEventListener('click', () => appendClip(asset));
    return button;
  });
  byId('assets').replaceChildren(...cards);
  byId('library-hint').hidden = !cards.length;
  byId('media-count').textContent = cards.length;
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
      mark.textContent = clock(time, false);
      tick.append(mark);
    }
    ticks.append(tick);
  }
  ruler.replaceChildren(ticks);
}

function renderTrack() {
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
    if (asset.hasThumb) {
      for (let index = 0; index < Math.min(24, Math.ceil(width / 80)); index++) {
        strip.append(thumbnail(asset, ''));
      }
    }
    const caption = document.createElement('span');
    caption.className = 'clip-caption';
    const name = document.createElement('strong');
    name.textContent = displayName(asset.name);
    const rate = document.createElement('span');
    rate.textContent = clip.rate === 1 ? '' : `${clip.rate}×`;
    caption.append(name, rate);
    click.append(strip, caption);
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
}

function sizePreview() {
  const asset = media.get(clips[0]?.assetId);
  if (!asset) return;
  const stage = byId('stage');
  const frame = byId('preview-frame');
  const aspect = asset.width / asset.height;
  const width = Math.min(stage.clientWidth, stage.clientHeight * aspect);
  frame.style.width = `${width}px`;
  frame.style.height = `${width / aspect}px`;
}

function render() {
  computeTimeline();
  sizePreview();
  position = clamp(position, 0, total);
  renderRuler();
  renderTrack();
  renderInspector();
  refreshTransport();
}

function canSplit() {
  const segment = atTime(position);
  if (!insideTrim(segment, position)) return false;
  const point = sourcePosition(segment);
  const min = minLength(segment.clip);
  return point > segment.clip.start + min - .000001 && point < segment.clip.end - min + .000001;
}

function refreshTransport(follow = false) {
  const hasVideo = !!clips.length;
  const segment = selectedSegment();
  const index = clips.findIndex((clip) => clip.id === selected);
  byId('viewer-empty').hidden = hasVideo;
  byId('preview-frame').hidden = !hasVideo;
  byId('playhead').hidden = !hasVideo;
  byId('current-time').textContent = clock(position);
  byId('duration').textContent = clock(total);
  byId('play').disabled = !hasVideo;
  byId('play').setAttribute('aria-label', playing ? '일시 정지' : '재생');
  byId('play').querySelector('.play').classList.toggle('pause', playing);
  byId('mute').disabled = !hasVideo;
  byId('mute').setAttribute('aria-label', video.muted ? '음소거 해제' : '음소거');
  byId('mute').querySelector('.volume').classList.toggle('muted', video.muted);
  byId('export').disabled = !hasVideo;
  byId('previous').disabled = !hasVideo || position < .001;
  byId('next').disabled = !hasVideo || position > total - .001;
  byId('undo').disabled = !history.length;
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
  const assetId = segment.clip.assetId;
  active = segment.clip.id;
  pendingCue = { time: sourcePosition(segment), rate: segment.clip.rate, serial: ++cueSerial };
  if (assetId !== loadedAsset) {
    loadedAsset = assetId;
    video.pause();
    byId('preview-note').textContent = '영상을 불러오는 중…';
    byId('preview-note').hidden = false;
    video.src = media.get(assetId).videoUrl ?? `/api/media/${assetId}/video`;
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
  if (position >= total - .001) position = 0;
  playing = true;
  cue();
  refreshTransport(true);
}

function advance() {
  const index = clips.findIndex((clip) => clip.id === active);
  if (index < 0) return;
  position = segments[index].end;
  if (index < segments.length - 1) {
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
  const clip = { id: clipId(), assetId: asset.id, start: 0, end: asset.duration, rate: 1 };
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

function undo() {
  const previous = history.pop();
  if (!previous) return;
  stopPlayback();
  ({ clips, selected, position } = previous);
  commit();
}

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
timeline.addEventListener('lostpointercapture', () => { trimDrag = null; });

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
ruler.addEventListener('lostpointercapture', () => { scrubbing = false; });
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

async function addFiles(list) {
  uploadQueue.push(...list);
  if (uploading || !uploadQueue.length) return;
  uploading = true;
  const status = byId('upload-status');
  status.hidden = false;
  while (uploadQueue.length) {
    const file = uploadQueue.shift();
    status.textContent = `${file.name} 불러오는 중…`;
    try {
      const asset = browserMode ? await (await browserMedia()).addMedia(file) : await request('/api/media', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) },
        body: file,
      });
      media.set(asset.id, asset);
      renderLibrary();
      appendClip(asset);
      persist();
    } catch (error) {
      notify(`${file.name} · ${error.message}`);
    }
  }
  status.hidden = true;
  uploading = false;
}

function showExport() {
  const dialog = byId('export-dialog');
  if (!dialog.open) dialog.showModal();
}

function paintExport(state, progress = 0, error = '') {
  byId('progress-row').hidden = state !== 'running';
  byId('download').hidden = state !== 'done';
  byId('export-progress').value = Math.round(progress * 100);
  byId('export-percent').textContent = `${Math.round(progress * 100)}%`;
  const status = byId('export-status');
  if (state === 'done') {
    status.textContent = '영상이 준비됐어요.';
    byId('download').href = exportJob.url ?? `/api/export/${exportJob.id}/download`;
    if (!byId('export-dialog').open) notify('MP4가 준비됐어요. 내보내기 버튼에서 다운로드할 수 있어요.');
  } else {
    status.textContent = state === 'error' ? error : '클립을 연결하는 중이에요.';
  }
}

async function runExport() {
  if (!clips.length) return;
  const payload = JSON.stringify({ clips });
  if (exportJob?.state === 'running' || (exportJob?.state === 'done' && exportJob.payload === payload)) {
    showExport();
    return;
  }
  if (exportJob?.url) URL.revokeObjectURL(exportJob.url);
  exportJob = { payload, state: 'running' };
  showExport();
  paintExport('running');
  try {
    if (browserMode) {
      const { renderMovie } = await browserMedia();
      exportJob.url = await renderMovie(JSON.parse(payload).clips, (progress) => paintExport('running', progress));
      exportJob.state = 'done';
      paintExport('done', 1);
      return;
    }
    const { id } = await request('/api/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload,
    });
    exportJob.id = id;
    while (exportJob.state === 'running') {
      const result = await request(`/api/export/${id}`);
      exportJob.state = result.state;
      paintExport(result.state, result.progress, result.error);
      if (result.state === 'running') await new Promise((resolve) => setTimeout(resolve, 400));
    }
  } catch (error) {
    exportJob.state = 'error';
    paintExport('error', 0, error.message);
  }
}

const fileInput = byId('files');
const dropzone = byId('dropzone');
for (const id of ['import', 'hero-import', 'dropzone']) byId(id).addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  void addFiles(fileInput.files);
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
byId('export').addEventListener('click', runExport);
byId('close-export').addEventListener('click', () => byId('export-dialog').close());
document.addEventListener('keydown', (event) => {
  if (event.target.closest('input, textarea, [contenteditable], dialog') || byId('export-dialog').open) return;
  if (event.key === 'Shift' && !event.metaKey && !event.ctrlKey && !event.altKey && clips.length) {
    heldShiftKeys.add(event.code);
    updatePreviewRate();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'z') {
    if (!history.length) return;
    event.preventDefault();
    undo();
  } else if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.repeat) {
    if (event.code === 'Space' && (!event.target.closest('button, a') || event.target.closest('.clip-main'))) {
      event.preventDefault();
      togglePlayback();
    } else if (event.key.toLowerCase() === 's' && canSplit()) {
      event.preventDefault();
      splitClip();
    } else if (['Delete', 'Backspace'].includes(event.key) && selected) {
      event.preventDefault();
      removeClip();
    }
  }
});
document.addEventListener('keyup', (event) => {
  if (heldShiftKeys.delete(event.code)) updatePreviewRate();
});
window.addEventListener('blur', () => {
  if (!heldShiftKeys.size) return;
  heldShiftKeys.clear();
  updatePreviewRate();
});

async function restore() {
  try {
    if (browserMode) return;
    const saved = JSON.parse(sessionStorage.getItem(projectKey) || 'null');
    if (!saved) return;
    const session = await request('/api/session');
    for (const asset of saved.assets) if (session.assets.includes(asset.id)) media.set(asset.id, asset);
    clips = saved.clips.filter((clip) => media.has(clip.assetId));
    selected = clips.some((clip) => clip.id === saved.selected) ? saved.selected : clips[0]?.id ?? null;
    position = Number.isFinite(saved.position) ? saved.position : 0;
  } catch {
    notify('이전 편집을 불러올 수 없어요.');
  } finally {
    renderLibrary();
    render();
    cue();
  }
}

new ResizeObserver(render).observe(scroll);
new ResizeObserver(sizePreview).observe(byId('stage'));
void restore();
requestAnimationFrame(playbackFrame);
