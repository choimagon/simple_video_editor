import { clipArgs, safeInput, audioTempo, framing, outputSize, validClip } from './media-tools.mjs';

export const maxTracks = 300;
export const shapes = { round: '둥근 사각형', rect: '사각형', oval: '타원', arrow: '화살표', bubble: '말풍선', text: '자막만' };
export const fullBox = { x: 0, y: 0, w: 1, h: 1, opacity: 1 };
export const lengthOf = c => (c.end - c.start) / c.rate;
export const trackOf = c => c.lane ?? 0;
export const shapeLimit = 86400;

export function validLayer(c, duration) {
  if (!validClip(c, c.shape ? shapeLimit : duration)) return false;
  if (!Number.isInteger(trackOf(c)) || trackOf(c) < 0 || trackOf(c) >= maxTracks) return false;
  if (c.offset != null && (!Number.isFinite(c.offset) || c.offset < 0 || c.offset > 1e8)) return false;
  const { x, y, w, h, opacity } = { ...fullBox, ...c };
  if (![x, y, w, h, opacity].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return false;
  if (w <= 0 || h <= 0 || x + w > 1.000001 || y + h > 1.000001) return false;
  if (!c.shape) return !!duration;
  return typeof c.shape === 'string' && Object.hasOwn(shapes, c.shape) && c.rate === 1
    && typeof c.text === 'string' && c.text.length <= 500
    && [c.color, c.ink].every(color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color))
    && Number.isFinite(c.font) && c.font >= 1 && c.font <= 720;
}

// A null offset joins the preceding cut on that track. Timed overlays keep
// their own start unless an earlier clip on the same track would overlap.
export function layout(clips) {
  const ends = new Map();
  return clips.map(clip => {
    const lane = trackOf(clip);
    const start = Math.max(clip.offset ?? 0, ends.get(lane) ?? 0);
    const end = start + lengthOf(clip);
    ends.set(lane, end);
    return { clip, lane, start, end };
  });
}

export function canvasSize(clips, settings, sourceFor = c => c.source) {
  const first = clips.find(c => !c.shape);
  const source = first && sourceFor(first);
  return outputSize(source?.width ?? 1280, source?.height ?? 720, settings);
}

export function boxPixels(clip, width, height) {
  const { x, y, w, h } = { ...fullBox, ...clip };
  const bw = Math.max(2, Math.round(w * width));
  const bh = Math.max(2, Math.round(h * height));
  return [Math.min(width - bw, Math.round(x * width)), Math.min(height - bh, Math.round(y * height)), bw, bh];
}

// Keep fractional values until display or export. Repeated resizing then
// preserves the original aspect, even if one edge lands between pixels.
export function resizeBox(box, size, changes, corner = '', locked = box.lockRatio !== false) {
  const [width, height] = size;
  const left = corner.includes('w');
  const top = corner.includes('n');
  const rightEdge = box.x + box.w;
  const bottomEdge = box.y + box.h;
  const maxW = corner ? (left ? rightEdge : 1 - box.x) : 1;
  const maxH = corner ? (top ? bottomEdge : 1 - box.y) : 1;
  const limit = (v, min, max) => Math.min(max, Math.max(min, v));
  let { w, h } = box;
  if (locked && (changes.w != null || changes.h != null)) {
    const factor = changes.w != null ? changes.w / w : changes.h / h;
    const k = limit(factor, Math.max(2 / width / w, 2 / height / h), Math.min(maxW / w, maxH / h));
    w = Math.min(1, w * k);
    h = Math.min(1, h * k);
  } else {
    if (changes.w != null) w = limit(changes.w, 2 / width, maxW);
    if (changes.h != null) h = limit(changes.h, 2 / height, maxH);
  }
  const x = limit(left ? rightEdge - w : changes.x ?? box.x, 0, 1 - w);
  const y = limit(top ? bottomEdge - h : changes.y ?? box.y, 0, 1 - h);
  const result = { x, y, w, h };
  if (box.shape) {
    // Reuse the starting font when the user holds Alt midway through a drag.
    result.font = locked ? limit(box.font * (h / box.h), 1, 720) : box.font;
  }
  return result;
}

// Keep the chosen width and center where possible. A tall source may need
// a narrower box to keep the entire video inside the output frame.
export function sourceRatioBox(box, size, source) {
  const ratio = source.width * size[1] / (source.height * size[0]);
  const { w, h } = resizeBox({ ...box, w: ratio, h: 1 }, size, { w: box.w }, '', true);
  const x = Math.min(1 - w, Math.max(0, box.x + (box.w - w) / 2));
  const y = Math.min(1 - h, Math.max(0, box.y + (box.h - h) / 2));
  return { x, y, w, h, lockRatio: true };
}

// Render one continuous part per set of simultaneous clips, independent of
// the number of cuts elsewhere. Only active decoders need to be opened.
export function planMovie(clips, fps) {
  const cuts = new Set([0]);
  const laneEnds = new Map();
  const layers = layout(clips).map(({ clip, lane, start, end }) => {
    const a = Math.max(laneEnds.get(lane) || 0, Math.round(start * fps));
    const b = Math.max(a + 1, Math.round(end * fps));
    cuts.add(a);
    cuts.add(b);
    laneEnds.set(lane, b);
    return { clip, lane, a, b };
  }).sort((p, q) => p.lane - q.lane);
  const frames = [...cuts].sort((a, b) => a - b);
  return frames.slice(1).map((end, i) => {
    const start = frames[i];
    const output = (end - start) / fps;
    const visible = layers.filter(l => l.a <= start && l.b > start).map(({ clip, a }) => {
      const from = clip.start + (start - a) * clip.rate / fps;
      const point = Math.min(from, Math.max(clip.start, clip.end - .001));
      return { ...clip, start: point, end: Math.min(clip.end, point + output * clip.rate), output };
    });
    return { layers: visible, output, startTime: start / fps };
  });
}

export function partArgs(part, width, height, pathFor, outputFile, settings) {
  const { layers, output } = part;
  const one = layers[0];
  if (layers.length === 1 && !one.shape && (one.w ?? 1) === 1 && (one.h ?? 1) === 1 && (one.opacity ?? 1) === 1) {
    return clipArgs(one, pathFor(one), width, height, outputFile, settings);
  }
  const inputs = [];
  const { fps, audio } = settings;
  const graph = [`color=black:size=${width}x${height}:rate=${fps}[base0]`];
  // Do not let chroma subsampling round an odd layer coordinate down.
  // Keep these composites at 4:4:4 until the final H.264 encode.
  const precise = layers.some(c => boxPixels(c, width, height).some(n => n % 2));
  const alphaFormat = precise ? 'yuva444p' : 'yuva420p';
  const overlayFormat = precise ? ':format=yuv444' : '';
  const sounds = [];
  for (const [i, clip] of layers.entries()) {
    const [x, y, w, h] = boxPixels(clip, width, height);
    const { source, start, end, rate, volume = 1, opacity = 1 } = clip;
    const path = pathFor(clip);
    const span = (end - start).toFixed(7);
    const filters = [];
    if (clip.shape) {
      inputs.push('-f', 'image2', '-c:v', 'png', '-i', path);
      filters.push(`[${i}:v:0]scale=${w}:${h}`);
    } else {
      inputs.push('-ss', start.toFixed(7), ...safeInput, '-i', path);
      filters.push(`[${i}:${source.videoIndex}]trim=duration=${span}`, `setpts=(PTS-STARTPTS)/${rate}`,
        ...framing(clip, w, h, alphaFormat), 'setsar=1', 'tpad=stop_mode=clone:stop_duration=1', `fps=${fps}`);
      if (audio && source.audioIndex !== undefined && volume > 0) {
        graph.push([`[${i}:${source.audioIndex}]atrim=duration=${span}`, 'asetpts=PTS-STARTPTS',
          ...audioTempo(rate), `volume=${volume}`, 'aresample=48000', `aformat=channel_layouts=stereo[a${i}]`].join(','));
        sounds.push(`[a${i}]`);
      }
    }
    if (opacity !== 1) filters.push('format=rgba', `colorchannelmixer=aa=${opacity}`);
    filters.push(`format=${alphaFormat}`);
    graph.push(filters.join(',') + `[v${i}]`);
    graph.push(`[base${i}][v${i}]overlay=x=${x}:y=${y}:eof_action=repeat${overlayFormat}[base${i + 1}]`);
  }
  if (audio) {
    graph.push('anullsrc=r=48000:cl=stereo[silence]');
    graph.push(`[silence]${sounds.join('')}amix=inputs=${sounds.length + 1}:duration=first:normalize=0[mix]`);
  }
  return [
    ...inputs, '-filter_complex', graph.join(';'), '-map', `[base${layers.length}]`,
    ...(audio ? ['-map', '[mix]', '-c:a', 'pcm_s16le', '-ac', '2', '-ar', '48000'] : ['-an']),
    '-t', output.toFixed(7), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(settings.quality),
    '-pix_fmt', 'yuv420p', outputFile,
  ];
}
