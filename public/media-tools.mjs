const formats = 'mov,matroska,webm,avi,mpegts,mpeg,flv,ogg,mxf';
export const safeInput = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', formats];

export function videoMetadata(info) {
  const video = info.streams.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  if (!video?.width || !video?.height) throw new Error('영상 트랙이 있는 파일을 선택해 주세요.');
  const audio = info.streams.find((stream) => stream.codec_type === 'audio');
  const streamDuration = Number(video.duration);
  const duration = streamDuration > 0 ? streamDuration : Number(info.format.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('영상 길이를 확인할 수 없어요.');

  const rotation = video.side_data_list?.find((data) => Number.isFinite(data.rotation))?.rotation || 0;
  const turned = Math.abs(rotation) % 180 === 90;
  const [sarWidth, sarHeight] = (video.sample_aspect_ratio || '1:1').split(':').map(Number);
  const displayWidth = Math.max(1, Math.round(video.width * ((sarWidth > 0 && sarHeight > 0) ? sarWidth / sarHeight : 1)));
  return {
    duration,
    width: turned ? video.height : displayWidth,
    height: turned ? displayWidth : video.height,
    video,
    audio,
  };
}

export const defaultSettings = { aspect: 'auto', resolution: 1080, fps: 30, quality: 19, audio: true };

export function settingsFor(value = {}) {
  const result = { ...defaultSettings };
  for (const [key, choices] of Object.entries({
    aspect: ['auto', '16:9', '9:16', '1:1'], resolution: [720, 1080, 'source'],
    fps: [24, 30, 60], quality: [17, 19, 24], audio: [true, false],
  })) {
    if (choices.includes(value?.[key])) result[key] = value[key];
  }
  return result;
}

export function validClip(clip, duration) {
  const { start, end, rate, volume = 1, align = 50, fill = false } = clip;
  return [start, end, rate, volume, align].every(Number.isFinite) && start >= 0 && end > start
    && end <= duration + .001 && rate >= .25 && rate <= 4 && volume >= 0 && volume <= 1
    && align >= 0 && align <= 100 && typeof fill === 'boolean';
}

export function outputSize(width, height, settings = defaultSettings) {
  const { aspect, resolution } = settings;
  const short = resolution === 'source' ? Math.min(width, height) : resolution;
  const even = (size) => Math.max(2, Math.round(size / 2) * 2);
  if (aspect !== 'auto') {
    const long = even(short * 16 / 9);
    if (aspect === '16:9') return [long, even(short)];
    if (aspect === '9:16') return [even(short), long];
    return [even(short), even(short)];
  }
  const factor = resolution === 'source' ? 1 : Math.min(1, short * 16 / 9 / Math.max(width, height), short / Math.min(width, height));
  return [width, height].map((size) => even(size * factor));
}

// Round the timeline boundaries once, keeping adjacent parts on the same frame grid.
export function planClips(clips, fps) {
  let seconds = 0;
  let frame = 0;
  return clips.map((clip) => {
    seconds += (clip.end - clip.start) / clip.rate;
    const next = Math.max(frame + 1, Math.round(seconds * fps));
    const output = (next - frame) / fps;
    const startTime = frame / fps;
    frame = next;
    return { ...clip, output, startTime };
  });
}

function framing(clip, width, height) {
  const { source, fill, align = 50 } = clip;
  const factor = (fill ? Math.max : Math.min)(width / source.width, height / source.height);
  const [w, h] = [source.width, source.height].map((size) => Math.max(2, Math.round(size * factor / 2) * 2));
  if (fill) {
    // Crop before scaling to avoid a huge intermediate frame for very wide videos.
    const ratio = width / height;
    const x = align / 100;
    const crop = source.width / source.height > ratio
      ? 'crop=iw*' + width / w + ':ih:(iw-ow)*' + x + ':0'
      : 'crop=iw:ih*' + height / h + ':0:(ih-oh)*' + x;
    return [crop, `scale=${width}:${height}`];
  }
  return [`scale=${w}:${h}`, `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`];
}

function audioTempo(rate) {
  const factors = [];
  while (rate < .5) {
    factors.push(.5);
    rate *= 2;
  }
  while (rate > 2) {
    factors.push(2);
    rate /= 2;
  }
  if (rate !== 1) factors.push(rate);
  return factors.map((factor) => `atempo=${factor}`);
}

export function clipArgs(clip, input, width, height, outputFile, settings = defaultSettings) {
  const { source, start, end, rate, output, volume = 1 } = clip;
  const silent = source.audioIndex === undefined || volume === 0;
  const duration = (end - start).toFixed(6);
  const video = [
    `trim=duration=${duration}`, `setpts=(PTS-STARTPTS)/${rate}`, ...framing(clip, width, height),
    'setsar=1', 'tpad=stop_mode=clone:stop_duration=1', `fps=${settings.fps}`,
  ].join(',');
  // anullsrc already spans the output. Passing its unsigned silence through
  // atempo can introduce a DC offset, so only retime actual source samples.
  const audio = silent ? 'anull' : [
    `atrim=duration=${duration}`, 'asetpts=PTS-STARTPTS', ...audioTempo(rate),
    `volume=${volume}`, 'aresample=48000', 'apad',
  ].join(',');
  return [
    '-ss', start.toFixed(6), ...safeInput, '-i', input,
    ...(settings.audio && silent ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'] : []),
    '-map', `0:${source.videoIndex}`,
    ...(settings.audio ? ['-map', silent ? '1:a:0' : `0:${source.audioIndex}`, '-af', audio,
      '-c:a', 'pcm_s16le', '-ac', '2', '-ar', '48000'] : ['-an']),
    '-vf', video, '-t', output.toFixed(6),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(settings.quality), '-pix_fmt', 'yuv420p', outputFile,
  ];
}

export function concatArgs(playlist, outputFile, settings = defaultSettings) {
  return [
    '-f', 'concat', '-safe', '1', '-i', playlist, '-c:v', 'copy',
    ...(settings.audio ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an']), '-movflags', '+faststart', outputFile,
  ];
}
