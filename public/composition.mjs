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
  if (w < .02 || h < .02 || x + w > 1.000001 || y + h > 1.000001) return false;
  if (!c.shape) return !!duration;
  return typeof c.shape === 'string' && Object.hasOwn(shapes, c.shape) && c.rate === 1
    && typeof c.text === 'string' && c.text.length <= 500
    && [c.color, c.ink].every(color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color))
    && Number.isInteger(c.font) && c.font >= 12 && c.font <= 160;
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
  const even = value => Math.round(value / 2) * 2;
  const bw = Math.max(2, even(w * width));
  const bh = Math.max(2, even(h * height));
  return [Math.min(width - bw, even(x * width)), Math.min(height - bh, even(y * height)), bw, bh];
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
        ...framing(clip, w, h, true), 'setsar=1', 'tpad=stop_mode=clone:stop_duration=1', `fps=${fps}`);
      if (audio && source.audioIndex !== undefined && volume > 0) {
        graph.push([`[${i}:${source.audioIndex}]atrim=duration=${span}`, 'asetpts=PTS-STARTPTS',
          ...audioTempo(rate), `volume=${volume}`, 'aresample=48000', `aformat=channel_layouts=stereo[a${i}]`].join(','));
        sounds.push(`[a${i}]`);
      }
    }
    if (opacity !== 1) filters.push('format=rgba', `colorchannelmixer=aa=${opacity}`);
    filters.push('format=yuva420p');
    graph.push(filters.join(',') + `[v${i}]`);
    graph.push(`[base${i}][v${i}]overlay=x=${x}:y=${y}:eof_action=repeat[base${i + 1}]`);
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
