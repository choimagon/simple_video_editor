import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeInput, videoMetadata, settingsFor, concatArgs } from './public/media-tools.mjs';

import { canvasSize, planMovie, partArgs, validLayer } from './public/composition.mjs';

const directory = dirname(fileURLToPath(import.meta.url));
const workspace = mkdtempSync(join(tmpdir(), 'cutroom-'));
const sources = new Map();
const exports = new Map();
const processes = new Set();
const maxUpload = 16 * 1024 ** 3;
const port = Number(process.env.PORT || 4173);
const addr = '127.0.0.1';

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function run(command, args, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { signal, stdio: ['ignore', 'pipe', 'pipe'] });
    processes.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (!onProgress) return;
      const lines = stdout.split('\n');
      stdout = lines.pop();
      for (const line of lines) {
        if (line.startsWith('out_time_us=')) onProgress(Number(line.slice(12)) / 1e6);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-3600); });
    child.on('error', reject);
    child.on('close', (code) => {
      processes.delete(child);
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `${command} exited with code ${code}`));
    });
  });
}

function ffmpeg(args, progress, signal) {
  return run('ffmpeg', [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
    ...(progress ? ['-progress', 'pipe:1', '-nostats'] : []),
    ...args,
  ], progress, signal);
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function serveFile(req, res, file, type, headers = {}) {
  const { size } = await stat(file);
  const responseHeaders = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': size, ...headers };
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (req.headers.range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (match && (match[1] || match[2])) {
      if (match[1]) {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      } else {
        start = Math.max(0, size - Number(match[2]));
      }
    }
    if (!match || (!match[1] && !match[2]) || start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    status = 206;
    responseHeaders['Content-Length'] = end - start + 1;
    responseHeaders['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  res.writeHead(status, responseHeaders);
  if (req.method === 'HEAD' || !size) {
    res.end();
    return;
  }
  const stream = createReadStream(file, { start, end });
  stream.once('error', (error) => res.destroy(error));
  res.once('close', () => stream.destroy());
  stream.pipe(res);
}

function mediaName(value) {
  try {
    return decodeURIComponent(value || 'video')
      .split(/[\\/]/).at(-1).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) || 'video';
  } catch {
    return 'video';
  }
}

async function importMedia(req, res) {
  const length = Number(req.headers['content-length']);
  if (length > maxUpload) throw new RequestError(413, '파일은 최대 16GB까지 불러올 수 있어요.');
  const id = randomUUID();
  const folder = join(workspace, id);
  const name = mediaName(req.headers['x-filename']);
  const original = join(folder, 'source');
  const thumb = join(folder, 'thumb.jpg');
  await mkdir(folder);
  try {
    let bytes = 0;
    const limit = new Transform({
      transform(chunk, _, callback) {
        bytes += chunk.length;
        callback(bytes > maxUpload ? new RequestError(413, '파일은 최대 16GB까지 불러올 수 있어요.') : null, chunk);
      },
    });
    await pipeline(req, limit, createWriteStream(original, { flags: 'wx' }));
    let info;
    try {
      info = JSON.parse(await run('ffprobe', ['-v', 'error', ...safeInput, '-show_streams', '-show_format', '-of', 'json', original]));
    } catch {
      throw new RequestError(422, '이 파일을 영상으로 읽을 수 없어요. MP4, MOV 또는 WebM을 확인해 주세요.');
    }
    let metadata;
    try {
      metadata = videoMetadata(info);
    } catch (error) {
      throw new RequestError(422, error.message);
    }
    const { duration, width, height, video, audio } = metadata;
    const extension = extname(name).toLowerCase();
    const nativeMp4 = ['.mp4', '.m4v'].includes(extension) && info.format.format_name.includes('mp4')
      && video.codec_name === 'h264' && video.pix_fmt === 'yuv420p' && (!audio || audio.codec_name === 'aac');
    const nativeWebm = extension === '.webm' && info.format.format_name.includes('webm')
      && ['vp8', 'vp9', 'av1'].includes(video.codec_name) && (!audio || ['opus', 'vorbis'].includes(audio.codec_name));
    const preview = nativeMp4 || nativeWebm ? original : join(folder, 'preview.mp4');
    const videoType = nativeWebm ? 'video/webm' : 'video/mp4';
    if (preview !== original) {
      await ffmpeg([
        ...safeInput, '-i', original, '-map', `0:${video.index}`,
        ...(audio ? ['-map', `0:${audio.index}`] : []),
        '-vf', "scale=w='min(iw,960)':h='min(ih,960)':force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1",
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-movflags', '+faststart', preview,
      ]);
    }
    const thumbOptions = ['-map', `0:${video.index}`, '-frames:v', '1',
      '-vf', 'scale=w=360:h=220:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1',
      '-q:v', '4', '-update', '1', thumb];
    let hasThumb = true;
    try {
      await ffmpeg(['-ss', String(Math.min(2, duration * .2)), ...safeInput, '-i', original, ...thumbOptions]);
      await stat(thumb);
    } catch {
      try {
        await ffmpeg([...safeInput, '-i', original, ...thumbOptions]);
        await stat(thumb);
      } catch {
        hasThumb = false;
      }
    }
    sources.set(id, { original, preview, videoType, duration, width, height, videoIndex: video.index, audioIndex: audio?.index, thumb: hasThumb ? thumb : null });
    json(res, 201, { id, name, duration, width, height, hasThumb, hasAudio: !!audio });
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

async function exportMovie(job, clips) {
  const folder = join(workspace, job.id);
  const { settings, controller: { signal } } = job;
  const [width, height] = job.size;
  const total = clips.reduce((duration, clip) => duration + clip.output, 0);
  const list = [];
  let rendered = 0;
  try {
    await mkdir(folder);
    const imagePaths = [];
    for (const [index, data] of job.images) {
      signal.throwIfAborted();
      const file = join(folder, 'image-' + index + '.png');
      imagePaths.push(file);
      await writeFile(file, data);
    }
    job.images.clear();
    const pathFor = c => c.shape ? join(folder, 'image-' + c.image + '.png') : c.source.original;
    for (const [index, clip] of clips.entries()) {
      const { output } = clip;
      const filename = `part-${index}.mkv`;
      signal.throwIfAborted();
      await ffmpeg(partArgs(clip, width, height, pathFor, join(folder, filename), settings), (seconds) => {
        if (Number.isFinite(seconds)) job.progress = Math.max(job.progress, .96 * (rendered + Math.min(output, seconds)) / total);
      }, signal);
      list.push(`file '${filename}'\nduration ${output.toFixed(6)}`);
      rendered += output;
      job.progress = .96 * rendered / total;
    }
    const playlist = join(folder, 'concat.txt');
    await writeFile(playlist, list.join('\n') + '\n');
    job.file = join(folder, 'cutroom.mp4');
    await ffmpeg(concatArgs(playlist, job.file, settings), null, signal);
    await Promise.all([
      ...clips.map((_, index) => rm(join(folder, `part-${index}.mkv`))),
      ...imagePaths.map(file => rm(file)), rm(playlist),
    ]);
    signal.throwIfAborted();
    job.state = 'done';
    job.progress = 1;
  } catch (error) {
    job.images.clear();
    if (signal.aborted) {
      job.state = 'cancelled';
      await rm(folder, { recursive: true, force: true }).catch(() => {});
      return;
    }
    console.error('Export error:', error.message);
    job.state = 'error';
    job.error = '영상을 내보내지 못했어요. 문제가 있는 구간을 확인해 다시 시도해 주세요.';
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 32 * 1024 ** 2) throw new RequestError(413, '요청이 너무 커요.');
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new RequestError(400, '프로젝트를 읽을 수 없어요.');
  }
}

async function startExport(req, res) {
  const data = await readJson(req);
  if (!Array.isArray(data?.clips) || data.clips.length === 0 || data.clips.length > 300) {
    throw new RequestError(400, '내보낼 클립을 1개 이상, 300개 이하로 추가해 주세요.');
  }
  const settings = settingsFor(data.settings);
  const images = new Map();
  const clips = data.clips.map((clip, index) => {
    const source = sources.get(clip?.assetId);
    if (!clip?.shape && !source) throw new RequestError(404, '원본 영상이 없어요. 다시 불러와 주세요.');
    if (!validLayer(clip, source?.duration)) throw new RequestError(400, '클립의 구간과 설정을 확인해 주세요.');
    if (clip.shape) {
      if (typeof clip.png !== 'string') throw new RequestError(400, '도형 이미지가 없어요.');
      const bytes = Buffer.from(clip.png, 'base64');
      if (bytes.length < 24 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a'
        || bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 33554432) {
        throw new RequestError(400, '도형 이미지가 잘못됐어요.');
      }
      images.set(index, bytes);
    }
    const { png, ...edit } = clip;
    return { ...edit, source, image: index };
  });
  if ([...exports.values()].some((job) => job.state === 'running')) {
    throw new RequestError(409, '이미 영상을 내보내는 중이에요.');
  }
  const name = mediaName(data.name || 'cutroom.mp4');
  const job = { id: randomUUID(), state: 'running', progress: 0, controller: new AbortController(), settings, name, images, size: canvasSize(clips, settings) };
  exports.set(job.id, job);
  json(res, 202, { id: job.id });
  void exportMovie(job, planMovie(clips, settings.fps));
}

const staticPages = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ...['project', 'media-tools', 'timeline-media', 'composition', 'scene'].map((file) => [`/${file}.mjs`, [`${file}.mjs`, 'application/javascript; charset=utf-8']]),
  ['/app.js', ['app.js', 'application/javascript; charset=utf-8']],
]);

const server = createServer(async (req, res) => {
  try {
    const host = req.headers.host;
    if (host !== `${addr}:${port}` && host !== `localhost:${port}`) {
      throw new RequestError(403, 'localhost에서 열어 주세요.');
    }
    if (req.headers.origin && req.headers.origin !== `http://${host}`) {
      throw new RequestError(403, '같은 페이지에서 요청해 주세요.');
    }
    const { pathname } = new URL(req.url, `http://${host}`);
    const method = req.method;
    if (method === 'POST' && pathname === '/api/media') return await importMedia(req, res);
    if (method === 'POST' && pathname === '/api/export') return await startExport(req, res);
    if (method === 'GET' && pathname === '/api/session') return json(res, 200, { assets: [...sources.keys()] });
    if (method === 'DELETE' && /^\/api\/export\/[a-f0-9-]+$/.test(pathname)) {
      const job = exports.get(pathname.split('/').at(-1));
      if (!job) throw new RequestError(404, '내보내기 작업을 찾을 수 없어요.');
      if (job.state === 'running') {
        job.state = 'cancelled';
        job.controller.abort();
      }
      return json(res, 200, { state: job.state });
    }
    if (method === 'GET' || method === 'HEAD') {
      const mediaMatch = /^\/api\/media\/([a-f0-9-]+)\/(video|thumbnail)$/.exec(pathname);
      if (mediaMatch) {
        const source = sources.get(mediaMatch[1]);
        if (!source) throw new RequestError(404, '원본 영상이 없어요.');
        if (mediaMatch[2] === 'video') return await serveFile(req, res, source.preview, source.videoType);
        if (source.thumb) return await serveFile(req, res, source.thumb, 'image/jpeg');
      }
      const jobMatch = /^\/api\/export\/([a-f0-9-]+)(\/download)?$/.exec(pathname);
      if (jobMatch) {
        const job = exports.get(jobMatch[1]);
        if (!job) throw new RequestError(404, '내보내기 작업을 찾을 수 없어요.');
        if (!jobMatch[2]) return json(res, 200, { state: job.state, progress: job.progress, error: job.error });
        if (job.state === 'done') {
          return await serveFile(req, res, job.file, 'video/mp4', { 'Content-Disposition': `attachment; filename="cutroom.mp4"; filename*=UTF-8''${encodeURIComponent(job.name)}` });
        }
      }
      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      const page = staticPages.get(pathname);
      if (page) {
        const csp = "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' blob:; media-src 'self'; frame-ancestors 'none'; base-uri 'none'";
        return await serveFile(req, res, join(directory, 'public', page[0]), page[1], { 'Content-Security-Policy': csp, 'Cache-Control': 'no-cache' });
      }
    }
    throw new RequestError(404, '페이지를 찾을 수 없어요.');
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    if (!error.status) console.error(error.message);
    json(res, error.status || 500, { error: error.status ? error.message : '처리 중 오류가 생겼어요. 다시 시도해 주세요.' });
  }
});

server.requestTimeout = 0;
server.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
process.on('exit', () => {
  for (const process of processes) process.kill('SIGTERM');
  rmSync(workspace, { recursive: true, force: true });
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(0));
server.listen(port, addr, () => console.log(`Cutroom — http://${addr}:${port}`));
