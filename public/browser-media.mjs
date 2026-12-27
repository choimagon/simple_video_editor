import { FFmpeg } from './vendor/ffmpeg/index.js';
import { safeInput, videoMetadata, concatArgs } from './media-tools.mjs';

import { canvasSize, planMovie, partArgs } from './composition.mjs';

const core = new URL('./vendor/core/ffmpeg-core.js', import.meta.url);
const wasm = new URL('./vendor/core/ffmpeg-core.wasm', import.meta.url);
const files = new Map();
let queue = Promise.resolve();
let engine;

function serialize(task) {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

async function getEngine() {
  if (engine) return engine;
  const ffmpeg = new FFmpeg();
  try {
    await ffmpeg.load({ coreURL: core.href, wasmURL: wasm.href });
    engine = ffmpeg;
    return engine;
  } catch (error) {
    ffmpeg.terminate();
    console.error('FFmpeg load failed:', error);
    throw new Error('브라우저에서 영상 처리 모듈을 불러오지 못했어요. 페이지를 새로 열어 다시 시도해 주세요.');
  }
}

async function withFiles(inputFiles, run) {
  const ffmpeg = await getEngine();
  const folder = '/' + crypto.randomUUID();
  const inputs = folder + '/input';
  await ffmpeg.createDir(folder);
  await ffmpeg.createDir(inputs);
  try {
    if (!await ffmpeg.mount('WORKERFS', { files: inputFiles }, inputs)) {
      throw new Error('브라우저에서 원본 영상 파일을 열 수 없어요.');
    }
    try {
      return await run(ffmpeg, folder, inputs);
    } finally {
      if (ffmpeg.loaded) await ffmpeg.unmount(inputs);
    }
  } finally {
    if (ffmpeg.loaded) {
      await ffmpeg.deleteDir(inputs);
      for (const { name } of await ffmpeg.listDir(folder)) {
        if (name !== '.' && name !== '..') await ffmpeg.deleteFile(folder + '/' + name);
      }
      await ffmpeg.deleteDir(folder);
    }
  }
}

async function execute(ffmpeg, args) {
  const code = await ffmpeg.exec(['-hide_banner', '-loglevel', 'error', ...args]);
  if (code !== 0) throw new Error(`FFmpeg 종료 코드 ${code}`);
}

function fit(source, width, height) {
  const factor = Math.min(width / source.width, height / source.height);
  return [source.width, source.height].map((size) => Math.max(2, Math.round(size * factor / 2) * 2));
}

async function blob(ffmpeg, path, type) {
  return new Blob([await ffmpeg.readFile(path)], { type });
}

export function addMedia(file) {
  return serialize(async () => {
    const input = new File([file], 'source');
    return withFiles([input], async (ffmpeg, folder, inputs) => {
      const path = inputs + '/source';
      const probe = folder + '/probe.json';
      await ffmpeg.ffprobe(['-v', 'error', ...safeInput, '-show_streams', '-show_format',
        '-of', 'json', '-o', probe, path]);
      let info;
      try {
        info = JSON.parse(await ffmpeg.readFile(probe, 'utf8'));
        if (!Array.isArray(info.streams) || !info.format) throw new Error('Missing metadata');
      } catch {
        throw new Error('이 파일을 영상으로 읽을 수 없어요. MP4, MOV 또는 WebM을 확인해 주세요.');
      }
      const metadata = videoMetadata(info);
      const { duration, width, height, video, audio } = metadata;
      const mp4 = /\.(mp4|m4v|mov)$/i.test(file.name) && info.format.format_name.includes('mp4')
        && video.codec_name === 'h264' && video.pix_fmt === 'yuv420p' && (!audio || audio.codec_name === 'aac');
      const webm = /\.webm$/i.test(file.name) && info.format.format_name.includes('webm')
        && ['vp8', 'vp9', 'av1'].includes(video.codec_name) && (!audio || ['opus', 'vorbis'].includes(audio.codec_name));
      let preview;
      if (mp4 || webm) {
        preview = file.slice(0, file.size, webm ? 'video/webm' : 'video/mp4');
      } else {
        const previewFile = folder + '/preview.mp4';
        const [w, h] = fit(metadata, Math.min(width, 960), Math.min(height, 960));
        await execute(ffmpeg, [
          ...safeInput, '-i', path, '-map', `0:${video.index}`,
          ...(audio ? ['-map', `0:${audio.index}`] : []),
          '-vf', `scale=${w}:${h},setsar=1`,
          '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-movflags', '+faststart', previewFile,
        ]);
        preview = await blob(ffmpeg, previewFile, 'video/mp4');
      }

      const thumb = folder + '/thumb.jpg';
      const [tw, th] = fit(metadata, 360, 220);
      let thumbnailUrl;
      try {
        await execute(ffmpeg, [
          '-ss', String(Math.min(2, duration * .2)), ...safeInput, '-i', path, '-map', `0:${video.index}`,
          '-frames:v', '1', '-vf', `scale=${tw}:${th},setsar=1`, '-q:v', '4', '-update', '1', thumb,
        ]);
        thumbnailUrl = URL.createObjectURL(await blob(ffmpeg, thumb, 'image/jpeg'));
      } catch {
        // A video without a thumbnail remains usable in the editor.
      }

      const id = crypto.randomUUID();
      files.set(id, { file, width, height, videoIndex: video.index, audioIndex: audio?.index });
      return {
        id, name: file.name, duration, width, height, hasThumb: Boolean(thumbnailUrl), hasAudio: !!audio,
        videoUrl: URL.createObjectURL(preview), thumbnailUrl,
      };
    });
  });
}

export function renderMovie(clips, settings, onProgress, signal) {
  return serialize(async () => {
    signal.throwIfAborted();
    if (clips.length > 300) throw new Error('내보낼 클립을 300개 이하로 추가해 주세요.');
    const sources = new Map(clips.filter(c => !c.shape).map(({ assetId }) => [assetId, files.get(assetId)]));
    if ([...sources.values()].some((source) => !source)) throw new Error('원본 영상을 다시 불러와 주세요.');
    const input = Array.from(sources, ([id, source]) => new File([source.file], id));
    if (!input.length) input.push(new File([''], 'empty'));
    const current = await getEngine();
    signal.throwIfAborted();
    function abort() {
      current.terminate();
      engine = undefined;
    }
    signal.addEventListener('abort', abort, { once: true });
    return withFiles(input, async (ffmpeg, folder, inputs) => {
      const [width, height] = canvasSize(clips, settings, c => sources.get(c.assetId));
      const pathFor = c => c.shape ? folder + '/image-' + c.image + '.png' : inputs + '/' + c.assetId;
      const edits = clips.map(({ png, ...clip }, image) => ({ ...clip, source: sources.get(clip.assetId), image }));
      for (const [i, clip] of edits.entries()) {
        if (clip.shape) {
          const png = Uint8Array.from(atob(clips[i].png), c => c.charCodeAt(0));
          await ffmpeg.writeFile(pathFor(clip), png);
        }
      }
      const planned = planMovie(edits, settings.fps);
      const total = planned.reduce((sum, clip) => sum + clip.output, 0);
      let rendered = 0;
      const list = [];
      for (const [index, clip] of planned.entries()) {
        const filename = `part-${index}.mkv`;
        const progress = ({ time }) => onProgress(.96 * (rendered + Math.min(clip.output, Math.max(0, time / 1e6))) / total);
        ffmpeg.on('progress', progress);
        try {
          await execute(ffmpeg, partArgs(clip, width, height, pathFor, folder + '/' + filename, settings));
        } finally {
          ffmpeg.off('progress', progress);
        }
        list.push(`file '${filename}'\nduration ${clip.output.toFixed(6)}`);
        rendered += clip.output;
        onProgress(.96 * rendered / total);
      }
      const playlist = folder + '/concat.txt';
      const output = folder + '/cutroom.mp4';
      await ffmpeg.writeFile(playlist, new TextEncoder().encode(list.join('\n') + '\n'));
      await execute(ffmpeg, concatArgs(playlist, output, settings));
      return URL.createObjectURL(await blob(ffmpeg, output, 'video/mp4'));
    }).finally(() => signal.removeEventListener('abort', abort));
  });
}
