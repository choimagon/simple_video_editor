import { boxPixels, canvasSize, fullBox, layout, maxTracks, planMovie, resizeBox, shapeLimit, shapes, sourceRatioBox } from './composition.mjs';
import { createScene, graphicPng } from './scene.mjs';
import { fileKey, projectHash, readProject, cacheFile, recallFile, forgetFiles } from './project.mjs';
import { defaultSettings } from './media-tools.mjs';
import { resetFrames, filmstrip, analyseAudio, waveform, findSilences } from './timeline-media.mjs';

const byId = (id) => document.getElementById(id);
const scene = createScene(byId('preview-frame'), message => { stopPlayback(); notify(message); });
const rowHeight = 68;
let muted = false;
let targetLane = 0;
let lastTick = 0;
let synchronized = false;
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
  if (restoring) return;
  const hash = projectHash({ media, clips, selected, position, settings });
  if (hash !== location.hash) {
    window.history.replaceState(null, '', hash || location.pathname + location.search);
    if (location.hash !== hash) throw new Error('주소를 갱신하지 못했어요.');
  }
  lastHash = hash;
  byId('save-state').textContent = hash ? '주소에 저장됨' : '새 프로젝트';
  byId('save-state').classList.remove('warning');
}

function persist(immediate = false) {
  if (restoring) return;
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
  return { clips: clips.map((clip) => ({ ...clip })), selected, position, targetLane, settings: { ...settings } };
}

function remember() {
  history.push(snapshot());
  future.length = 0;
  if (history.length > 60) history.shift();
}

function selectedSegment() {
  return segments.find((segment) => segment.clip.id === selected);
}

function inView(time) {
  const t = time >= total ? Math.max(0, total - .000001) : time;
  return segments.filter(s => t >= s.start && t < s.end);
}

function atTime(time) {
  const visible = inView(time);
  return visible.find(s => s.clip.id === selected) || visible.sort((a, b) => b.lane - a.lane)[0];
}

function sourceDuration(clip) {
  return clip.shape ? shapeLimit : media.get(clip.assetId).duration;
}

function minLength(clip) {
  return Math.min(.04, sourceDuration(clip));
}

function insideTrim(segment, time) {
  return segment && time >= segment.start - .00001 && time <= segment.end + .00001;
}

function sourcePosition(segment) {
  return clamp(segment.clip.start + (position - segment.start) * segment.clip.rate, segment.clip.start, segment.clip.end);
}

function trackCount() {
  return Math.max(settings.tracks || 1, ...clips.map(c => c.lane + 1));
}

function dimensions() {
  return canvasSize(clips, settings, c => media.get(c.assetId));
}

function computeTimeline() {
  segments = layout(clips);
  total = Math.max(0, ...segments.map(s => s.end));
  const viewportWidth = scroll.clientWidth || 650;
  scale = Math.min(zoom * Math.min(105, Math.max(18, (viewportWidth - 35) / Math.max(total, 10))), 150000 / Math.max(total, 1));
  for (const s of segments) {
    s.x = xAt(s.start);
    s.width = Math.max(3, (s.end - s.start) * scale);
  }
  timeline.style.width = `${Math.max(viewportWidth, Math.ceil(xAt(total) + 2 * startOffset))}px`;
  const count = trackCount();
  targetLane = clamp(targetLane, 0, count - 1);
  timeline.style.height = 32 + count * rowHeight + 'px';
  track.style.height = count * rowHeight + 'px';
  byId('lane-labels').style.height = count * rowHeight + 'px';
  document.querySelector('.workspace').classList.toggle('multiple', count > 1);
}

const xAt = time => startOffset + time * scale;
const timeAt = x => clamp((x - startOffset) / scale, 0, total);
const laneTop = lane => (trackCount() - 1 - lane) * rowHeight;

function revealLane(lane) {
  const top = laneTop(lane);
  if (top < scroll.scrollTop) scroll.scrollTop = top;
  else if (top + rowHeight + 32 > scroll.scrollTop + scroll.clientHeight) {
    scroll.scrollTop = top + rowHeight + 32 - scroll.clientHeight;
  }
}

function renderLanes() {
  const labels = [];
  const lanes = [];
  const options = [];
  const count = trackCount();
  for (let lane = count - 1; lane >= 0; lane--) {
    const row = document.createElement('div');
    row.className = 'lane';
    row.dataset.lane = lane;
    if (lane === targetLane) row.classList.add('target');
    const label = document.createElement('div');
    label.className = 'lane-label' + (targetLane === lane ? ' target' : '');
    const button = (name, title, fn, disabled = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = name;
      b.title = title;
      b.setAttribute('aria-label', title);
      b.disabled = disabled;
      b.addEventListener('click', fn);
      label.append(b);
      return b;
    };
    const used = segments.some(s => s.lane === lane);
    button('V' + (lane + 1), `트랙 ${lane + 1}에 추가하기`, () => {
      targetLane = lane;
      renderTrack();
      notify(`원본 영상을 누르면 V${lane + 1}에 추가돼요.`);
    }).className = 'lane-name';
    button('↑', '트랙을 위로', () => swapLanes(lane, lane + 1), lane === count - 1);
    button('↓', '트랙을 아래로', () => swapLanes(lane, lane - 1), lane === 0);
    if (!used && count > 1) {
      button('×', '빈 트랙 삭제', () => deleteLane(lane));
      row.textContent = '클립을 이곳으로 드래그하세요';
    }
    labels.push(label);
    lanes.push(row);
    options.push(new Option('V' + (lane + 1), String(lane)));
  }
  if (count < maxTracks) options.push(new Option('＋ 새 트랙', String(count)));
  byId('library-hint').textContent = `원본을 누르면 V${targetLane + 1}에 추가돼요. 원하는 트랙에 직접 끌어 놓을 수도 있어요.`;
  byId('lane').replaceChildren(...options);
  byId('lane').value = selectedSegment()?.lane ?? targetLane;
  byId('lane-labels').replaceChildren(...labels);
  byId('add-track').disabled = count >= maxTracks;
  track.replaceChildren(...lanes);
}

scroll.addEventListener('scroll', () => {
  byId('lane-labels').style.transform = `translateY(${-scroll.scrollTop}px)`;
});

function dropPoint(event) {
  const rect = track.getBoundingClientRect();
  const lane = clamp(trackCount() - 1 - Math.floor((event.clientY - rect.top) / rowHeight), 0, trackCount() - 1);
  const offset = Math.max(0, (event.clientX - rect.left - startOffset) / scale - dragClip.grab);
  const marks = [0, position, ...segments.filter(s => s.clip.id !== dragClip.id).flatMap(s => [s.start, s.end])];
  const closest = marks.reduce((a, b) => Math.abs(b - offset) < Math.abs(a - offset) ? b : a);
  return { lane, offset: Math.abs(closest - offset) * scale < 8 ? closest : Math.round(offset * settings.fps) / settings.fps };
}

track.addEventListener('dragover', event => {
  if (!dragClip) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = dragClip.asset ? 'copy' : 'move';
  const { lane, offset } = dropPoint(event);
  let hint = byId('drop-hint');
  if (!hint) {
    hint = document.createElement('div');
    hint.id = 'drop-hint';
    track.append(hint);
  }
  hint.style.left = xAt(offset) + 'px';
  hint.style.top = laneTop(lane) + 'px';
  hint.textContent = 'V' + (lane + 1) + ' · ' + clock(offset);
});

track.addEventListener('drop', event => {
  if (!dragClip) return;
  event.preventDefault();
  const { lane, offset } = dropPoint(event);
  const { id, asset } = dragClip;
  const target = event.target.closest('.clip');
  const from = clips.findIndex(c => c.id === id);
  clearDrag();
  if (asset) return appendClip(asset, lane, offset);
  if (from < 0) return;
  if (lane === 0 && clips[from].lane === 0 && target && target.dataset.id !== id) {
    const index = clips.findIndex(c => c.id === target.dataset.id);
    const rect = target.getBoundingClientRect();
    const after = event.clientX > rect.left + rect.width / 2;
    const to = index + Number(after) - Number(from < index);
    return moveClip(from, to);
  }
  placeClip(clips[from], lane, offset);
});

function clearDrag() {
  dragClip = null;
  byId('drop-hint')?.remove();
  track.querySelector('.dragged')?.classList.remove('dragged');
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
    if (!asset.missing) {
      button.draggable = true;
      button.addEventListener('dragstart', event => {
        dragClip = { asset, grab: 0 };
        event.dataTransfer.effectAllowed = 'copy';
        event.dataTransfer.setData('text/plain', asset.name);
      });
      button.addEventListener('dragend', clearDrag);
    }
    button.addEventListener('click', () => asset.missing ? chooseMissing() : appendClip(asset));
    return button;
  });
  byId('assets').replaceChildren(...cards);
  byId('media-count').textContent = cards.length;
  byId('copy-link').disabled = restoring || (!media.size && !clips.length);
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
  renderLanes();
  const cards = segments.map((segment) => {
    const { clip, x, width } = segment;
    const asset = clip.shape ? { name: clip.text || shapes[clip.shape] } : media.get(clip.assetId);
    const element = document.createElement('div');
    element.className = `clip${selected === clip.id ? ' selected' : ''}`;
    element.dataset.id = clip.id;
    element.dataset.track = segment.lane;
    element.style.top = laneTop(segment.lane) + 5 + 'px';
    if (clip.shape) {
      element.classList.add('graphic');
      element.style.setProperty('--graphic', clip.shape === 'text' ? '#315984' : clip.color);
    }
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
    if (clip.shape) strip.textContent = shapes[clip.shape];
    else filmstrip(strip, asset, clip, width);
    if (asset.missing) element.classList.add('missing');
    if (asset.peaks) element.classList.add('has-wave');
    const caption = document.createElement('span');
    caption.className = 'clip-caption';
    const name = document.createElement('strong');
    name.textContent = clip.shape ? asset.name : displayName(asset.name);
    const rate = document.createElement('span');
    rate.textContent = clip.shape ? '' : [clip.volume === 0 ? '음소거' : '', clip.rate === 1 ? '' : `${clip.rate}×`].filter(Boolean).join(' · ');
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
      stopPlayback();
      dragClip = { id: clip.id, grab: (event.clientX - element.getBoundingClientRect().left) / scale };
      element.classList.add('dragged');
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', clip.id);
    });
    click.addEventListener('dragend', clearDrag);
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
  track.append(...cards);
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
  if (byId('geometry').dataset.clip !== clip.id) {
    byId('geometry').dataset.clip = clip.id;
    document.querySelector('.inspector').scrollTop = 0;
  }
  placementControls(segment);
  byId('clip-length').textContent = clock(segmentLength(clip));
  if (clip.shape) {
    byId('selected-name').textContent = shapes[clip.shape];
    byId('selected-name').title = shapes[clip.shape];
    return;
  }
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
  if (!clips.length) return;
  const stage = byId('stage');
  const frame = byId('preview-frame');
  const [w, h] = dimensions();
  const current = selectedSegment();
  if (current) showGeometry(current.clip);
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
  const missing = inView(position).some(s => media.get(s.clip.assetId)?.missing);
  const segment = selectedSegment();
  const row = segments.filter(s => s.lane === segment?.lane);
  const index = row.indexOf(segment);
  byId('copy-link').disabled = restoring || (!media.size && !clips.length && !settings.tracks);
  byId('overlay').disabled = !segment || !!segment.clip.shape || !segments.some(s => !s.clip.shape && s !== segment);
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
  byId('mute').setAttribute('aria-label', muted ? '미리보기 음소거 해제' : '미리보기 음소거');
  byId('mute').querySelector('.volume').classList.toggle('muted', muted);
  byId('export').disabled = !hasVideo || uploading || restoring || clips.some((clip) => media.get(clip.assetId)?.missing);
  byId('previous').disabled = !hasVideo || position < .001;
  byId('next').disabled = !hasVideo || position > total - .001;
  byId('undo').disabled = !history.length;
  byId('redo').disabled = !future.length;
  byId('split').disabled = !canSplit();
  byId('move-left').disabled = index <= 0;
  byId('move-right').disabled = index < 0 || index >= row.length - 1;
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

function updatePreviewRate() {
  const boosted = heldShiftKeys.size > 0 && clips.length > 0;
  const label = byId('preview-mode');
  label.textContent = boosted ? '미리보기 2×' : '전체 시퀀스';
  label.classList.toggle('boosted', boosted);
  cue();
}

function cue(seek = true) {
  const layers = inView(position);
  const missing = layers.map(s => media.get(s.clip.assetId)).find(asset => asset?.missing);
  if (missing && playing) stopPlayback();
  const note = byId('preview-note');
  note.hidden = !missing;
  if (missing) note.textContent = `${missing.name} · 원본을 다시 선택하세요.`;
  const ready = scene.sync({
    layers, media, size: dimensions(), position, selected, playing, muted, seek,
    speed: heldShiftKeys.size ? 2 : 1,
  });
  if (seek) {
    lastTick = performance.now();
    synchronized = ready;
  }
  return ready;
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
  scene.pause();
  byId('preview-frame').querySelectorAll('.scene-layer').forEach(node =>
    node.classList.toggle('editable', node.dataset.layer === selected));
  refreshTransport();
}

function togglePlayback() {
  if (!clips.length || byId('play').disabled) return;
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

function playbackFrame(now) {
  if (playing) {
    if (synchronized) position = clamp(position + Math.max(0, now - lastTick) / 1000 * (heldShiftKeys.size ? 2 : 1), 0, total);
    lastTick = now;
    const next = atTime(position)?.clip.id ?? null;
    if (next !== selected) {
      selected = next;
      renderTrack();
      renderInspector();
    }
    synchronized = cue(false);
    if (position >= total) {
      stopPlayback();
      cue();
      persist();
    }
    refreshTransport(true);
  }
  requestAnimationFrame(playbackFrame);
}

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

function createLane() {
  if (trackCount() >= maxTracks) return notify('트랙은 최대 300개까지 추가할 수 있어요.');
  stopPlayback();
  remember();
  targetLane = trackCount();
  settings.tracks = targetLane + 1;
  commit();
  revealLane(targetLane);
  notify(`V${targetLane + 1}을 추가했어요. 클립을 옮기거나 원본 영상을 누르세요.`);
}

function swapLanes(a, b) {
  stopPlayback();
  remember();
  for (const clip of clips) {
    if (clip.lane === a) clip.lane = b;
    else if (clip.lane === b) clip.lane = a;
  }
  if (targetLane === a) targetLane = b;
  else if (targetLane === b) targetLane = a;
  commit();
  revealLane(b);
}

function deleteLane(lane) {
  if (clips.some(c => c.lane === lane) || trackCount() <= 1) return;
  stopPlayback();
  remember();
  settings.tracks = trackCount() - 1;
  for (const clip of clips) if (clip.lane > lane) clip.lane--;
  if (targetLane >= lane) targetLane = Math.max(0, targetLane - 1);
  commit();
}

function insertAt(clip, lane, offset) {
  const before = segments.find(s => s.lane === lane && s.clip !== clip && offset != null && s.start >= offset - .000001);
  const index = clips.indexOf(clip);
  if (index >= 0) clips.splice(index, 1);
  clip.lane = lane;
  clip.offset = offset;
  clips.splice(before ? clips.indexOf(before.clip) : clips.length, 0, clip);
  if (lane >= (settings.tracks || 1)) settings.tracks = lane + 1;
  selected = clip.id;
}

function pip(clip) {
  const asset = media.get(clip.assetId);
  const [w, h] = dimensions();
  const ratio = asset ? asset.width * h / (asset.height * w) : clip.w / clip.h;
  clip.w = clamp(Math.min(.36, .43 * ratio), .02, 1);
  clip.h = clamp(clip.w / ratio, .02, .43);
  clip.x = .965 - clip.w;
  clip.y = .945 - clip.h;
  clip.fill = false;
}

function placeClip(clip, lane, offset, small = true) {
  if (lane < 0 || lane >= maxTracks) return;
  stopPlayback();
  remember();
  const wasBase = clip.lane === 0;
  insertAt(clip, lane, offset);
  if (small && wasBase && lane > 0 && !clip.shape && clip.w === 1 && clip.h === 1) pip(clip);
  commit(clip.id, clip.start);
  revealLane(lane);
}

function appendClip(asset, lane = targetLane, offset = lane === 0 ? null : position) {
  if (clips.length >= 300) return notify('타임라인에는 클립을 최대 300개 추가할 수 있어요.');
  remember();
  stopPlayback();
  const clip = { id: clipId(), assetId: asset.id, start: 0, end: asset.duration, rate: 1, volume: 1, fill: false, align: 50, ...fullBox };
  insertAt(clip, lane, offset);
  if (lane > 0 && clips.length > 1) pip(clip);
  commit(clip.id, 0);
  revealLane(lane);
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

function shiftClip(direction) {
  const segment = selectedSegment();
  const lane = segments.filter(s => s.lane === segment.lane);
  const other = lane[lane.indexOf(segment) + direction];
  if (!other) return;
  const a = clips.indexOf(segment.clip);
  const b = clips.indexOf(other.clip);
  remember();
  stopPlayback();
  [clips[a], clips[b]] = [clips[b], clips[a]];
  [clips[a].offset, clips[b].offset] = [clips[b].offset, clips[a].offset];
  commit(selected, segment.clip.start);
}

function removeClip() {
  const index = clips.findIndex(item => item.id === selected);
  if (index < 0) return;
  remember();
  stopPlayback();
  const lane = clips[index].lane;
  clips.splice(index, 1);
  computeTimeline();
  position = clamp(position, 0, total);
  const next = atTime(position) ?? segments.find(s => s.lane === lane) ?? segments[0];
  selected = next?.clip.id ?? null;
  if (next && !insideTrim(next, position)) position = next.start;
  commit();
}

function freeLane(from, start, duration, ignore = null) {
  let lane = from;
  while (lane < maxTracks && segments.some(s => s.clip !== ignore && s.lane === lane && s.start < start + duration && start < s.end)) lane++;
  return lane;
}

function underlay(segment) {
  const others = segments.filter(s => !s.clip.shape && s !== segment);
  const below = others.filter(s => s.lane < segment.lane && s.start <= segment.start && segment.start < s.end);
  return below.sort((a, b) => b.lane - a.lane)[0] ?? others.filter(s => s.start < segment.start).at(-1) ?? others[0];
}

function overlap() {
  const segment = selectedSegment();
  const base = underlay(segment);
  if (!base) return;
  const at = base.start > segment.start && base.lane === segment.lane ? segment.start : base.start;
  const lane = freeLane(base.lane + 1, at, segmentLength(segment.clip), segment.clip);
  if (lane >= maxTracks) return notify('사용 가능한 트랙이 없어요.');
  stopPlayback();
  remember();
  insertAt(segment.clip, lane, at);
  pip(segment.clip);
  commit(selected, segment.clip.start);
  revealLane(lane);
}

function applyLayout(mode) {
  const segment = selectedSegment();
  if (!segment || mode === 'manual') return;
  const { clip } = segment;
  if (mode === 'pip' && !clip.shape && underlay(segment) &&
    !segments.some(s => s.lane < clip.lane && !s.clip.shape && s.start < segment.end && s.end > segment.start)) {
    return overlap();
  }
  const pair = mode === 'side' || mode === 'stack';
  const base = pair ? underlay(segment) : null;
  if (pair && !base) {
    byId('layout').value = 'manual';
    return notify('분할할 영상을 하나 더 추가해 주세요.');
  }
  stopPlayback();
  const activeTogether = base && base.lane !== clip.lane && segment.start < base.end && base.start < segment.end;
  let lane = clip.lane;
  if (pair && !activeTogether) {
    lane = freeLane(base.lane + 1, Math.min(base.start, segment.start), segmentLength(clip), clip);
    if (lane >= maxTracks) return notify('사용 가능한 트랙이 없어요.');
  }
  remember();
  if (mode === 'full') Object.assign(clip, { x: 0, y: 0, w: 1, h: 1 });
  if (mode === 'center') Object.assign(clip, { x: (1 - clip.w) / 2, y: (1 - clip.h) / 2 });
  if (mode === 'bottom') Object.assign(clip, { x: .12, y: .76, w: .76, h: .15 });
  if (mode === 'pip') pip(clip);
  if (pair) {
    if (!activeTogether) insertAt(clip, lane, Math.min(base.start, segment.start));
    const w = mode === 'side' ? .5 : 1;
    const h = mode === 'stack' ? .5 : 1;
    Object.assign(base.clip, { x: 0, y: 0, w, h, fill: true });
    Object.assign(clip, { x: 1 - w, y: 1 - h, w, h, fill: true });
    commit(clip.id, clip.start);
    revealLane(clip.lane);
  } else commit();
}

let usePixels = true;
const boxFields = ['x', 'y', 'w', 'h'];
let editingBox = null;

function showGeometry(clip) {
  const size = dimensions();
  const pixels = boxPixels(clip, ...size);
  const locked = clip.lockRatio !== false;
  byId('lock-ratio').setAttribute('aria-pressed', String(locked));
  byId('lock-ratio').title = locked ? '비율 맞춤 끄기 · 너비와 높이를 따로 조절합니다' : '비율 맞춤 켜기 · 현재 가로세로 비율을 유지합니다';
  byId('ratio-state').textContent = locked ? '켜짐' : '꺼짐';
  byId('source-ratio').hidden = !!clip.shape;
  if (clip.shape && document.activeElement !== byId('font')) byId('font').value = Number(clip.font.toFixed(2));
  byId('box-size').textContent = `${pixels[2]} × ${pixels[3]} px`;
  byId('canvas-size').textContent = `화면 ${size[0]} × ${size[1]}`;
  for (const [i, key] of boxFields.entries()) {
    const input = byId('box-' + key);
    if (editingBox?.id === clip.id && editingBox.field === key) continue;
    const extent = size[i % 2];
    const max = i < 2 ? 1 - (i === 0 ? clip.w : clip.h) : 1;
    const min = i < 2 ? 0 : 2;
    input.min = usePixels ? min : Number((min * 100 / extent).toFixed(3));
    input.max = usePixels ? (i < 2 ? extent - pixels[i + 2] : extent) : Number((max * 100).toFixed(3));
    input.step = usePixels ? '1' : 'any';
    input.value = usePixels ? pixels[i] : Number((clip[key] * 100).toFixed(3));
  }
}

function setGeometryUnit(pixels) {
  usePixels = pixels;
  byId('unit-px').setAttribute('aria-pressed', String(pixels));
  byId('unit-percent').setAttribute('aria-pressed', String(!pixels));
  showGeometry(selectedSegment().clip);
}

byId('unit-px').addEventListener('click', () => setGeometryUnit(true));
byId('unit-percent').addEventListener('click', () => setGeometryUnit(false));
byId('center-box').addEventListener('click', () => applyLayout('center'));
byId('lock-ratio').addEventListener('click', () => {
  const { clip } = selectedSegment();
  stopPlayback();
  remember();
  clip.lockRatio = clip.lockRatio === false;
  showGeometry(clip);
  refreshTransport();
  persist(true);
});
byId('source-ratio').addEventListener('click', () => {
  const { clip } = selectedSegment();
  const source = media.get(clip.assetId);
  if (!source) return;
  stopPlayback();
  remember();
  Object.assign(clip, sourceRatioBox(clip, dimensions(), source));
  commit();
  notify('원본 비율로 맞췄어요.');
});

function placementControls(segment) {
  const { clip, lane, start } = segment;
  byId('lane').value = lane;
  byId('offset').value = secondsInput(start);
  byId('opacity').value = Math.round(clip.opacity * 100);
  byId('opacity-label').textContent = byId('opacity').value + '%';
  byId('layout').value = 'manual';
  showGeometry(clip);
  byId('video-options').hidden = !!clip.shape;
  byId('shape-options').hidden = !clip.shape;
  byId('caption-field').hidden = !clip.shape;
  for (const name of ['side', 'stack']) byId('layout').querySelector('[value="' + name + '"]').disabled = !!clip.shape;
  if (!clip.shape) return;
  byId('shape-type').value = clip.shape;
  byId('shape-color').value = clip.color;
  byId('shape-color').disabled = clip.shape === 'text';
  byId('ink').value = clip.ink;
  byId('caption').value = clip.text;
  byId('shape-duration').value = secondsInput(segmentLength(clip));
}

function addShape(shape) {
  byId('shape-dialog').close();
  if (clips.length >= 300) return notify('클립은 최대 300개까지 추가할 수 있어요.');
  const at = total && position >= total - .001 ? Math.max(0, total - 4) : position;
  const duration = Math.max(.04, total > at ? Math.min(4, total - at) : 4);
  const videoLanes = segments.filter(s => !s.clip.shape && s.start < at + duration && s.end > at).map(s => s.lane);
  const startLane = Math.max(targetLane, 0, ...videoLanes.map(n => n + 1));
  const lane = freeLane(startLane, at, duration);
  if (lane >= maxTracks) return notify('사용 가능한 트랙이 없어요.');
  remember();
  const clip = {
    id: clipId(), start: 0, end: duration, rate: 1, volume: 0, fill: false, align: 50,
    x: .2, y: .66, w: .6, h: .18, opacity: 1, shape, text: '자막 입력', color: '#6244c7', ink: '#ffffff', font: 44,
  };
  if (shape === 'text') Object.assign(clip, { x: .12, y: .76, w: .76, h: .15 });
  if (shape === 'bubble' || shape === 'oval') Object.assign(clip, { x: .25, y: .42, w: .5, h: .29 });
  insertAt(clip, lane, at);
  commit(clip.id, 0);
  revealLane(lane);
  document.querySelector('.inspector').scrollTop = 0;
  byId('caption').focus({ preventScroll: true });
  byId('caption').select();
}

for (const [type, label] of Object.entries(shapes)) {
  const b = document.createElement('button');
  b.className = 'shape-choice';
  b.dataset.shape = type;
  const sample = document.createElement('span');
  sample.textContent = type === 'text' ? '가' : '';
  b.append(sample, label);
  b.addEventListener('click', () => addShape(type));
  byId('shape-list').append(b);
  byId('shape-type').append(new Option(label, type));
}

byId('add-track').addEventListener('click', createLane);
byId('overlay').addEventListener('click', overlap);
byId('add-shape').addEventListener('click', () => {
  stopPlayback();
  byId('shape-dialog').showModal();
});
byId('close-shape').addEventListener('click', () => byId('shape-dialog').close());
byId('lane').addEventListener('change', event => {
  const segment = selectedSegment();
  placeClip(segment.clip, Number(event.target.value), segment.start);
});
byId('offset').addEventListener('change', event => {
  const { clip } = selectedSegment();
  const n = event.target.valueAsNumber;
  if (Number.isFinite(n)) placeClip(clip, clip.lane, clamp(n, 0, 1e8), false);
  else renderInspector();
});
byId('layout').addEventListener('change', event => applyLayout(event.target.value));
byId('shape-duration').addEventListener('change', event => {
  const { clip } = selectedSegment();
  const n = event.target.valueAsNumber;
  if (!Number.isFinite(n)) return renderInspector();
  stopPlayback();
  remember();
  clip.start = 0;
  clip.end = clamp(n, .04, shapeLimit);
  commit(clip.id, 0);
});

for (const [id, field] of Object.entries({
  caption: 'text', 'shape-type': 'shape', 'shape-color': 'color', ink: 'ink', font: 'font', opacity: 'opacity',
})) {
  const input = byId(id);
  let editing = null;
  input.addEventListener('input', () => {
    const { clip } = selectedSegment();
    stopPlayback();
    if (editing !== clip.id) remember();
    editing = clip.id;
    if (field === 'opacity') {
      clip.opacity = input.valueAsNumber / 100;
      byId('opacity-label').textContent = input.value + '%';
    } else if (field === 'font') clip.font = clamp(Number(input.value), 1, 720);
    else clip[field] = input.value;
    byId('shape-color').disabled = clip.shape === 'text';
    cue(false);
    refreshTransport();
    if (field === 'text') {
      const title = track.querySelector('.selected .clip-caption strong');
      if (title) title.textContent = clip.text || shapes[clip.shape];
    }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => persist(true), 250);
  });
  input.addEventListener('change', () => {
    editing = null;
    if (field === 'font') input.value = Number((selectedSegment()?.clip.font ?? 44).toFixed(2));
    renderTrack();
    persist(true);
  });
}

for (const field of boxFields) {
  const input = byId('box-' + field);
  input.addEventListener('focus', stopPlayback);
  input.addEventListener('input', () => {
    const { clip } = selectedSegment();
    const n = input.valueAsNumber;
    if (!Number.isFinite(n)) return;
    if (editingBox?.id !== clip.id || editingBox.field !== field) {
      editingBox = { id: clip.id, field, before: { ...clip } };
      remember();
    }
    const size = dimensions();
    const extent = field === 'w' || field === 'x' ? size[0] : size[1];
    const fraction = usePixels ? Math.round(n) / extent : n / 100;
    // Always use the box from the beginning of this edit, not intermediate
    // digits. A temporary oversized value must not permanently move the clip.
    Object.assign(clip, resizeBox(editingBox.before, size, { [field]: fraction }));
    showGeometry(clip);
    cue(false);
    refreshTransport();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => persist(true), 200);
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape' && editingBox) {
      event.preventDefault();
      editingBox = null;
      undo();
      input.blur();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      input.blur();
    }
  });
  input.addEventListener('blur', () => {
    const clip = selectedSegment()?.clip;
    if (editingBox && clip?.id === editingBox.id && !Number.isFinite(input.valueAsNumber)) {
      Object.assign(clip, editingBox.before);
      cue(false);
    }
    editingBox = null;
    if (clip) showGeometry(clip);
    persist(true);
  });
}

const stageFrame = byId('preview-frame');
let transform;
stageFrame.addEventListener('pointerdown', event => {
  const layer = event.target.closest('.scene-layer');
  if (!layer || event.button !== 0 || transform) return;
  event.preventDefault();
  if (editingBox) document.activeElement.blur();
  stopPlayback();
  const clip = clips.find(c => c.id === layer.dataset.layer);
  setPosition(position, clip.id);
  revealLane(clip.lane);
  const bounds = stageFrame.getBoundingClientRect();
  transform = {
    clip, before: { ...clip }, corner: event.target.closest('.resize-layer')?.dataset.corner,
    x: event.clientX, y: event.clientY, width: bounds.width, height: bounds.height, pointer: event.pointerId,
  };
  stageFrame.setPointerCapture(event.pointerId);
});
stageFrame.addEventListener('pointermove', event => {
  if (!transform || event.pointerId !== transform.pointer) return;
  const { clip, before, x, y, width, height, corner } = transform;
  const dx = (event.clientX - x) / width;
  const dy = (event.clientY - y) / height;
  if (!transform.changed) {
    if (Math.abs(dx) + Math.abs(dy) < .004) return;
    remember();
    transform.changed = true;
  }
  if (corner) {
    const dw = corner.includes('w') ? -dx : dx;
    const dh = corner.includes('n') ? -dy : dy;
    const locked = before.lockRatio !== false && !event.altKey;
    const changes = { w: before.w + dw, h: before.h + dh };
    if (locked) {
      // Project the pointer onto the original diagonal for smooth corner drags.
      const w = before.w * width;
      const h = before.h * height;
      const scale = 1 + (dw * width * w + dh * height * h) / (w * w + h * h);
      changes.w = before.w * scale;
    }
    Object.assign(clip, resizeBox(before, dimensions(), changes, corner, locked));
  } else {
    clip.x = clamp(before.x + dx, 0, 1 - clip.w);
    clip.y = clamp(before.y + dy, 0, 1 - clip.h);
  }
  showGeometry(clip);
  cue(false);
});
stageFrame.addEventListener('lostpointercapture', () => {
  if (transform?.changed) {
    refreshTransport();
    persist(true);
  }
  transform = null;
});

function splitClip() {
  if (!canSplit()) return;
  const segment = atTime(position);
  const { clip } = segment;
  const time = sourcePosition(segment);
  const index = clips.indexOf(clip);
  remember();
  stopPlayback();
  const right = { ...clip, id: clipId(), start: time, offset: clip.lane || clip.offset != null ? position : null };
  clips.splice(index, 1, { ...clip, end: time }, right);
  selected = right.id;
  commit(right.id, time);
}

function changeTrim(clip, field, raw) {
  if (!Number.isFinite(raw)) return renderInspector();
  const duration = sourceDuration(clip);
  const value = field === 'start'
    ? clamp(raw, 0, clip.end - minLength(clip))
    : clamp(raw, clip.start + minLength(clip), duration);
  if (Math.abs(value - clip[field]) < .00001) return renderInspector();
  remember();
  stopPlayback();
  if (field === 'start' && (clip.lane || clip.offset != null)) {
    clip.offset = Math.max(0, selectedSegment().start + (value - clip.start) / clip.rate);
  }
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
  ({ clips, selected, position, targetLane } = state);
  delete settings.tracks;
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
    timelineStart: segment.start,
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
  const duration = sourceDuration(clip);
  clip[drag.field] = drag.field === 'start'
    ? clamp(raw, 0, clip.end - minLength(clip))
    : clamp(raw, clip.start + minLength(clip), duration);
  if (drag.field === 'start' && (clip.lane || clip.offset != null)) {
    clip.offset = Math.max(0, drag.timelineStart + (clip.start - drag.original.start) / clip.rate);
  }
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
  if ((!event.target.classList.contains('lane') && event.target !== track) || !clips.length) return;
  stopPlayback();
  setPosition(timeFromPointer(event));
});

function jump(direction) {
  stopPlayback();
  const marks = [0, ...segments.flatMap(s => [s.start, s.end]), total].sort((a, b) => a - b);
  const next = direction > 0 ? marks.find(t => t > position + .001) ?? total
    : marks.reverse().find(t => t < position - .1) ?? 0;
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
    clips: clips.map(({ id, assetId, lockRatio, ...edit }) => ({ ...edit, assetId: media.get(assetId)?.sourceId })),
  };
}

function exportSummary() {
  const [w, h] = dimensions();
  const duration = planMovie(clips, settings.fps).reduce((sum, item) => sum + item.output, 0);
  byId('export-summary').textContent = `${w} × ${h} · ${settings.fps} fps · ${clock(duration)}`
    + (settings.audio && muted ? ' · 미리보기 음소거는 적용되지 않아요.' : '')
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
  cue();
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
    const size = dimensions();
    for (const clip of data.clips) if (clip.shape) clip.png = graphicPng(clip, size);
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
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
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
  cue();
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
  for (const part of kept.slice(1)) part.offset = null;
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
byId('mute').addEventListener('click', () => { muted = !muted; cue(false); refreshTransport(); });
byId('undo').addEventListener('click', undo);
byId('redo').addEventListener('click', redo);
byId('split').addEventListener('click', splitClip);
byId('remove').addEventListener('click', removeClip);
byId('move-left').addEventListener('click', () => shiftClip(-1));
byId('move-right').addEventListener('click', () => shiftClip(1));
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
    if (selectedSegment()) revealLane(selectedSegment().lane);
  }
}

window.addEventListener('hashchange', () => {
  if (location.hash === lastHash) return;
  clearTimeout(saveTimer);
  restoring = true;
  location.reload();
});
function flush() {
  if (location.hash === lastHash && (media.size || clips.length) && !restoring) persist(true);
}
window.addEventListener('pagehide', flush);
document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
new ResizeObserver(render).observe(scroll);
new ResizeObserver(sizePreview).observe(byId('stage'));
void restore();
requestAnimationFrame(playbackFrame);
