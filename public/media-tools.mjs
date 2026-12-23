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

export function outputSize(width, height) {
  const factor = Math.min(1, 1920 / Math.max(width, height), 1080 / Math.min(width, height));
  return [width, height].map((size) => Math.max(2, Math.round(size * factor / 2) * 2));
}

export function outputDuration(start, end, rate) {
  return Math.max(1, Math.round((end - start) / rate * 30)) / 30;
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

export function clipArgs(clip, input, width, height, outputFile, scale) {
  const { source, start, end, rate, output } = clip;
  const silent = source.audioIndex === undefined;
  const duration = (end - start).toFixed(6);
  const video = [
    `trim=duration=${duration}`, `setpts=(PTS-STARTPTS)/${rate}`, scale,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`, 'setsar=1', 'fps=30',
    'tpad=stop_mode=clone:stop_duration=1',
  ].join(',');
  const audio = [`atrim=duration=${duration}`, 'asetpts=PTS-STARTPTS', ...audioTempo(rate), 'aresample=48000', 'apad'].join(',');
  return [
    '-ss', start.toFixed(6), ...safeInput, '-i', input,
    ...(silent ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'] : []),
    '-map', `0:${source.videoIndex}`, '-map', silent ? '1:a:0' : `0:${source.audioIndex}`,
    '-vf', video, '-af', audio, '-t', output.toFixed(6),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p',
    '-c:a', 'pcm_s16le', '-ac', '2', '-ar', '48000', outputFile,
  ];
}

export function concatArgs(playlist, outputFile) {
  return [
    '-f', 'concat', '-safe', '1', '-i', playlist, '-c:v', 'copy', '-c:a', 'aac',
    '-b:a', '192k', '-movflags', '+faststart', outputFile,
  ];
}
