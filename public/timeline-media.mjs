// Only decode visible frames. A single decoder per active file avoids seeking
// through an entire feature-length video just to open the project.
const frames = new Map();
const requests = new WeakMap();
let pending = new Set();
let running = false;
const decoder = document.createElement('video');
decoder.muted = true;
decoder.playsInline = true;
const canvas = document.createElement('canvas');
canvas.width = 160;
canvas.height = 90;
const ctx = canvas.getContext('2d');

function waitFor(event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(fail, 5000);
    function clear() {
      clearTimeout(timer);
      decoder.removeEventListener(event, ready);
      decoder.removeEventListener('error', fail);
    }
    function ready() { clear(); resolve(); }
    function fail() { clear(); reject(new Error('Frame unavailable')); }
    decoder.addEventListener(event, ready);
    decoder.addEventListener('error', fail);
  });
}

async function readFrame(src, time) {
  if (src !== decoder.getAttribute('src')) {
    const ready = waitFor('loadeddata');
    decoder.preload = 'auto';
    decoder.src = src;
    await ready;
  }
  const sought = waitFor('seeked');
  decoder.currentTime = Math.min(time, Math.max(0, decoder.duration - .001));
  await sought;
  const scale = Math.max(canvas.width / decoder.videoWidth, canvas.height / decoder.videoHeight);
  const w = decoder.videoWidth * scale;
  const h = decoder.videoHeight * scale;
  ctx.drawImage(decoder, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', .75));
  return URL.createObjectURL(blob);
}

async function drain() {
  if (running) return;
  running = true;
  while (pending.size) {
    const image = pending.values().next().value;
    pending.delete(image);
    if (!image.isConnected) continue;
    const { key, src, time } = requests.get(image);
    try {
      if (!frames.has(key)) {
        frames.set(key, await readFrame(src, time));
        if (frames.size > 240) {
          const oldest = frames.keys().next().value;
          URL.revokeObjectURL(frames.get(oldest));
          frames.delete(oldest);
        }
      }
      if (image.isConnected) image.src = frames.get(key);
    } catch {
      // Keep the source thumbnail if this codec cannot seek to the requested frame.
    }
  }
  running = false;
}

const visible = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (isIntersecting) {
      pending.add(target);
      visible.unobserve(target);
    }
  }
  void drain();
}, { rootMargin: '0px 160px' });

export function resetFrames() {
  visible.disconnect();
  pending.clear();
}

export function filmstrip(strip, asset, clip, width) {
  if (asset.missing) return;
  const count = Math.min(120, Math.ceil(width / 82));
  for (let index = 0; index < count; index++) {
    const image = document.createElement('img');
    image.alt = '';
    image.draggable = false;
    const time = clip.start + (clip.end - clip.start) * (index + .5) / count;
    const key = asset.id + '/' + time.toFixed(3);
    if (frames.has(key)) image.src = frames.get(key);
    else {
      if (asset.hasThumb) image.src = asset.thumbnailUrl;
      requests.set(image, { key, src: asset.videoUrl, time });
      visible.observe(image);
    }
    strip.append(image);
  }
}

const frequency = 50;
let decoding = Promise.resolve();

// Decode short previews sequentially. Keep 50 peak values per second, never the PCM.
export function analyseAudio(asset, file) {
  if (!asset.hasAudio || asset.duration > 900 || file.size > 128 * 1024 ** 2) return Promise.resolve(null);
  decoding = decoding.then(async () => {
    const ctx = new OfflineAudioContext(1, 1, 12000);
    const buffer = await ctx.decodeAudioData(await file.arrayBuffer());
    const stride = buffer.sampleRate / frequency;
    const peaks = new Float32Array(Math.ceil(buffer.length / stride));
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const samples = buffer.getChannelData(channel);
      for (let i = 0; i < samples.length; i++) {
        const index = Math.floor(i / stride);
        peaks[index] = Math.max(peaks[index], Math.abs(samples[i]));
      }
    }
    return peaks;
  }).catch(() => null);
  return decoding;
}

export function waveform(clip, peaks, width) {
  const wave = document.createElement('canvas');
  wave.className = 'wave';
  wave.width = Math.min(4096, Math.ceil(width));
  wave.height = 44;
  const g = wave.getContext('2d');
  g.fillStyle = '#bc9cfc';
  const start = clip.start * frequency;
  const stride = (clip.end - clip.start) * frequency / wave.width;
  for (let x = 0; x < wave.width; x += 2) {
    let peak = 0;
    for (let i = Math.floor(start + x * stride); i < start + (x + 2) * stride && i < peaks.length; i++) {
      peak = Math.max(peak, peaks[i]);
    }
    const height = Math.max(1, 21 * Math.sqrt(peak * clip.volume));
    g.fillRect(x, 22 - height, 1.5, height * 2);
  }
  return wave;
}

export function findSilences(clip, peaks, threshold, minimum) {
  const limit = 10 ** (threshold / 20);
  const ranges = [];
  const end = Math.min(Math.floor(clip.end * frequency), peaks.length);
  let start = null;
  for (let i = Math.ceil(clip.start * frequency); i <= end; i++) {
    if (i < end && peaks[i] < limit) {
      start ??= i;
    } else if (start !== null) {
      if ((i - start) / frequency >= minimum) ranges.push([start / frequency + .1, i / frequency - .1]);
      start = null;
    }
  }
  return ranges;
}
