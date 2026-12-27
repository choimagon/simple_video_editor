import { boxPixels } from './composition.mjs';

function wrap(ctx, text, width) {
  const rows = [];
  for (const line of text.split('\n')) {
    let row = '';
    for (const ch of line) {
      if (row && ctx.measureText(row + ch).width > width) {
        rows.push(row.trimEnd());
        row = '';
      }
      if (row || ch !== ' ') row += ch;
    }
    rows.push(row);
  }
  return rows;
}

// Render at final output resolution in both the editor and the exported PNG.
function paint(canvas, clip, size) {
  const [, , width, height] = boxPixels(clip, ...size);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const { shape, color, ink, text, font } = clip;
  const body = shape === 'bubble' ? height * .8 : height;
  const polygon = points => {
    for (const [x, y] of points) ctx.lineTo(x * width, y * height);
    ctx.closePath();
  };
  ctx.fillStyle = color;
  if (shape === 'oval') {
    ctx.ellipse(width / 2, body / 2, width / 2, body / 2, 0, 0, Math.PI * 2);
  } else if (shape === 'arrow') {
    polygon([[0, .18], [.72, .18], [.72, 0], [1, .5], [.72, 1], [.72, .82], [0, .82]]);
  } else if (shape !== 'text') {
    ctx.roundRect(0, 0, width, body, shape === 'rect' ? 0 : Math.min(body * .22, width * .1));
    if (shape === 'bubble') {
      ctx.fill();
      ctx.beginPath();
      polygon([[.16, .75], [.29, .75], [.15, 1]]);
    }
  }
  ctx.fill();
  if (!text) return;
  const innerW = width * (shape === 'oval' ? .72 : shape === 'arrow' ? .66 : .91);
  const innerH = body * (shape === 'arrow' ? .57 : shape === 'oval' ? .68 : .86);
  let px = Math.max(1, Math.min(font * size[1] / 720, Math.floor(innerH / 1.2)));
  let lines;
  do {
    ctx.font = `700 ${px}px "Apple SD Gothic Neo", "Malgun Gothic", system-ui, sans-serif`;
    lines = wrap(ctx, text, innerW);
    if (lines.length * px * 1.2 <= innerH || px <= 1) break;
    px = Math.max(1, Math.floor(px * .9));
  } while (true);
  ctx.fillStyle = ink;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(1, px / 9);
  ctx.strokeStyle = '#000b';
  for (const [i, line] of lines.entries()) {
    const x = width * (shape === 'arrow' ? .37 : .5);
    const y = body * .51 + (i - (lines.length - 1) / 2) * px * 1.2;
    if (shape === 'text') ctx.strokeText(line, x, y, innerW);
    ctx.fillText(line, x, y, innerW);
  }
}

export function graphicPng(clip, size) {
  const canvas = document.createElement('canvas');
  paint(canvas, clip, size);
  return canvas.toDataURL('image/png').split(',')[1];
}

export function createScene(frame, onError) {
  const nodes = new Map();
  function clear(id) {
    const { root, video } = nodes.get(id);
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    root.remove();
    nodes.delete(id);
  }
  function make(clip, asset) {
    const root = document.createElement('div');
    root.className = 'scene-layer';
    root.dataset.layer = clip.id;
    const surface = document.createElement(clip.shape ? 'canvas' : 'video');
    root.append(surface);
    for (const corner of ['se', 'sw', 'ne', 'nw']) {
      const handle = document.createElement('span');
      handle.className = 'resize-layer';
      handle.dataset.corner = corner;
      handle.title = '드래그해서 크기 조절 · Alt/Option으로 비율 고정 해제';
      root.append(handle);
    }
    frame.append(root);
    const state = { root, surface, time: 0 };
    nodes.set(clip.id, state);
    if (clip.shape) return state;
    const video = state.video = surface;
    video.playsInline = true;
    video.preload = 'auto';
    video.addEventListener('loadedmetadata', () => {
      if (nodes.get(clip.id) === state) video.currentTime = state.time;
    });
    video.addEventListener('error', () => {
      if (nodes.get(clip.id) === state) onError('미리보기를 열 수 없어요.');
    });
    video.src = asset.videoUrl;
    return state;
  }

  function pause() {
    for (const { video } of nodes.values()) video?.pause();
  }

  function sync({ layers, media, size, position, selected, playing, muted, speed, seek }) {
    const visible = layers.filter(s => !media.get(s.clip.assetId)?.missing);
    for (const id of nodes.keys()) {
      if (!visible.some(s => s.clip.id === id)) clear(id);
    }
    let ready = true;
    for (const { clip, start, lane } of visible) {
      const state = nodes.get(clip.id) || make(clip, media.get(clip.assetId));
      const { root, surface, video } = state;
      const [x, y, w, h] = boxPixels(clip, ...size);
      root.style.left = x / size[0] * 100 + '%';
      root.style.top = y / size[1] * 100 + '%';
      root.style.width = w / size[0] * 100 + '%';
      root.style.height = h / size[1] * 100 + '%';
      root.style.zIndex = lane + 1;
      surface.style.opacity = clip.opacity;
      root.classList.toggle('editable', !playing && selected === clip.id);
      if (!video) {
        const key = JSON.stringify([clip.shape, clip.text, clip.font, clip.color, clip.ink, w, h, size[1]]);
        if (key !== state.paintKey) {
          paint(surface, clip, size);
          state.paintKey = key;
        }
        continue;
      }
      video.id = lane === 0 ? 'preview' : 'preview-' + lane;
      video.style.objectFit = clip.fill ? 'cover' : 'contain';
      video.style.objectPosition = `${clip.align}% ${clip.align}%`;
      if (video.volume !== clip.volume) video.volume = clip.volume;
      video.muted = muted || clip.volume === 0;
      const rate = Math.min(16, clip.rate * speed);
      if (video.playbackRate !== rate) video.playbackRate = rate;
      state.time = Math.max(clip.start, Math.min(clip.end - .0001, clip.start + (position - start) * clip.rate));
      if (video.readyState && (seek || !video.seeking) && Math.abs(video.currentTime - state.time) > (seek ? .0001 : Math.max(.1, .09 * rate))) {
        video.currentTime = state.time;
      }
      if (video.readyState < 2 || video.seeking) ready = false;
    }
    for (const [id, state] of nodes) {
      const { video } = state;
      if (!video) continue;
      if (playing && ready) {
        if (video.paused && !video.ended && !state.playing) {
          state.playing = true;
          video.play().catch(error => {
            if (error.name !== 'AbortError' && nodes.get(id) === state) onError('미리보기를 재생할 수 없어요.');
          }).finally(() => { state.playing = false; });
        }
      } else if (!video.paused) video.pause();
    }
    return ready;
  }
  return { sync, pause };
}
