import { fullBox, layout, validLayer, partArgs, planMovie, canvasSize, boxPixels, resizeBox, sourceRatioBox } from '../public/composition.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileKey, projectHash, readProject } from '../public/project.mjs';
import { settingsFor, outputSize, clipArgs, concatArgs, validClip } from '../public/media-tools.mjs';

const source = {
  id: 'abcdefghijklmnopqrstuvwx', name: '첫 번째 영상 #1 🎥.mp4', size: 1357,
  width: 1920, height: 1080, duration: 30, videoIndex: 0, audioIndex: 1,
  videoUrl: 'blob:temporary-preview', thumbnailUrl: 'blob:temporary-thumb', sourceId: 'session-only',
};
const clip = { id: 'first', assetId: source.id, start: 1.25, end: 5.75, rate: 1.5, volume: .65, align: 22, fill: true };
const state = {
  media: new Map([[source.id, source]]), clips: [clip, { ...clip, id: 'second', start: 0, rate: 2, volume: 0 }],
  position: 4, selected: 'second', settings: settingsFor({ aspect: '9:16', fps: 60, audio: false }),
};

test('a link restores the complete edit with stable media references and no running-session URLs', () => {
  const hash = projectHash(state);
  assert.match(hash, /^#cutroom=1\.[\w-]+$/);
  const payload = Buffer.from(hash.split('.')[1], 'base64url').toString();
  assert.ok(!payload.includes('blob:') && !payload.includes('session-only'));
  const loaded = readProject(hash);
  assert.equal(loaded.assets[0].name, source.name);
  assert.equal(loaded.assets[0].missing, true);
  assert.equal(loaded.selected, loaded.clips[1].id);
  assert.equal(loaded.position, 4);
  assert.deepEqual(loaded.settings, state.settings);
  const media = new Map(loaded.assets.map((asset) => [asset.id, asset]));
  assert.equal(projectHash({ ...loaded, media }), hash);
});

test('deleting every clip still preserves the media library', () => {
  const empty = readProject(projectHash({ ...state, clips: [], selected: null, position: 0 }));
  assert.equal(empty.assets.length, 1);
  assert.equal(empty.selected, null);
  assert.equal(empty.clips.length, 0);
});

test('a maximum-length timeline round-trips and invalid links fail closed', () => {
  const clips = Array.from({ length: 300 }, (_, i) => ({ ...clip, id: String(i) }));
  assert.equal(readProject(projectHash({ ...state, clips })).clips.length, 300);
  for (const hash of ['#cutroom=2.test', '#cutroom=1.!!', '#cutroom=1.e30',
    projectHash({ ...state, clips: [...clips, clip] }),
    projectHash({ ...state, clips: [{ ...clip, assetId: 'missing' }] }),
    projectHash({ ...state, clips: [{ ...clip, rate: 0 }] }),
    projectHash({ ...state, clips: [{ ...clip, end: 1000 }] })]) {
    assert.throws(() => readProject(hash));
  }
});

test('relinking does not depend on file name and rejects changed sampled content', async () => {
  const key = await fileKey(new File(['content'], 'a.mp4'));
  assert.equal(await fileKey(new File(['content'], 'b.mp4')), key);
  assert.notEqual(await fileKey(new File(['changed'], 'a.mp4')), key);
});

test('frame boundaries do not accumulate rounding errors over multiple cuts', () => {
  for (const fps of [24, 30, 60]) {
    const clips = Array.from({ length: 10 }, () => ({ start: 0, end: .25, rate: 1 }));
    const plan = planMovie(clips, fps);
    assert.equal(plan.reduce((frames, part) => frames + Math.round(part.output * fps), 0), 2.5 * fps);
    assert.ok(plan.every((part) => part.output > 0));
  }
});

test('output dimensions fit the selected aspect and orientation', () => {
  assert.deepEqual(outputSize(2160, 3840), [1080, 1920]);
  assert.deepEqual(outputSize(3840, 2160, settingsFor({ resolution: 'source' })), [3840, 2160]);
  assert.deepEqual(outputSize(1920, 1080, settingsFor({ aspect: '9:16', resolution: 720 })), [720, 1280]);
  assert.deepEqual(outputSize(1920, 1080, settingsFor({ aspect: '1:1' })), [1080, 1080]);
});

test('audio-free export skips both audio encoding steps and volume affects audible clips', () => {
  const settings = settingsFor({ audio: false, fps: 24 });
  const input = { ...clip, source, output: 3 };
  const args = clipArgs(input, 'in', 720, 720, 'part', settings);
  assert.ok(args.includes('-an') && !args.includes('-af'));
  assert.ok(concatArgs('playlist', 'out', settings).includes('-an'));
  assert.match(args[args.indexOf('-vf') + 1], /crop=.*fps=24/);
  const audible = clipArgs(input, 'in', 720, 720, 'part');
  assert.match(audible[audible.indexOf('-af') + 1], /volume=0.65/);
  assert.ok(clipArgs({ ...input, volume: 0 }, 'in', 720, 720, 'part').includes('1:a:0'));
});

test('unsafe or invalid clip and output values are rejected or reset', () => {
  for (const changes of [{ volume: -1 }, { align: 120 }, { start: NaN }, { fill: 'yes' }, { end: 0 }]) {
    assert.equal(validClip({ ...clip, ...changes }, 30), false);
  }
  assert.deepEqual(settingsFor({ fps: 'abc', resolution: -1, audio: 0 }), settingsFor());
});

test('speed changes keep synthesized silence out of the tempo filter', () => {
  const input = { ...clip, source: { ...source, audioIndex: undefined }, rate: 2, output: 2.25 };
  const args = clipArgs(input, 'in', 720, 720, 'part');
  assert.equal(args[args.indexOf('-af') + 1], 'anull');
  assert.equal(args[args.indexOf('-t') + 1], '2.250000');
});

const base = { ...clip, ...fullBox, start: 0, end: 12, rate: 1, volume: 1, lane: 0, source };
const inset = { ...base, id: 'inset', lane: 1, start: 2, end: 10, rate: 2, offset: 3, w: .25, h: .25, x: .7, y: .7, opacity: .6 };
const graphic = {
  ...fullBox, id: 'subtitle', lane: 2, offset: 4, start: 0, end: 2, rate: 1, volume: 0, align: 50, fill: false,
  color: '#6348cc', ink: '#ffffff', text: '첫 번째 줄\n자막 테스트 😊', font: 40, shape: 'bubble',
};

test('a version 2 link preserves graphic text, placement, blending and unused tracks', () => {
  const edit = { ...state, clips: [base, inset, graphic], selected: graphic.id, settings: { ...state.settings, tracks: 5 } };
  const hash = projectHash(edit);
  assert.match(hash, /^#cutroom=2\./);
  const loaded = readProject(hash);
  assert.equal(loaded.settings.tracks, 5);
  assert.equal(loaded.clips[2].text, graphic.text);
  assert.equal(loaded.clips[1].opacity, .6);
  assert.equal(loaded.clips[1].offset, 3);
  assert.equal(projectHash({ ...loaded, media: state.media }), hash);
});

test('a graphic can be the only layer and an empty section renders black', () => {
  const hash = projectHash({ ...state, media: new Map(), clips: [graphic], selected: graphic.id });
  const { clips } = readProject(hash);
  assert.equal(clips[0].shape, 'bubble');
  const plan = planMovie(clips, 30);
  assert.deepEqual(plan.map(p => [p.output, p.layers.length]), [[4, 0], [2, 1]]);
  assert.deepEqual(canvasSize(clips, settingsFor()), [1280, 720]);
  const args = partArgs(plan[0], 320, 180, () => '', 'out.mkv', settingsFor());
  assert.ok(args.includes('[base0]'));
});

test('overlapping clips share time, advance at their own rates and draw from back to front', () => {
  const plan = planMovie([graphic, inset, base], 30);
  assert.deepEqual(plan.map(({ startTime, output }) => [startTime, output]), [[0, 3], [3, 1], [4, 2], [6, 1], [7, 5]]);
  assert.deepEqual(plan[2].layers.map(c => c.lane), [0, 1, 2]);
  assert.deepEqual(plan[2].layers.map(c => c.start), [4, 4, 0]);
  assert.equal(plan[3].layers[1].start, 8);
  const args = partArgs(plan[2], 1280, 720, c => c.shape ? 'graphic.png' : 'input.mp4', 'output.mkv', settingsFor());
  const graph = args[args.indexOf('-filter_complex') + 1];
  assert.ok(graph.includes('amix=inputs=3') && graph.includes('colorchannelmixer=aa=0.6'));
  assert.equal(graph.match(/overlay=/g).length, 3);
  assert.deepEqual(boxPixels(inset, 1280, 720), [896, 504, 320, 180]);
});

test('a later clip on the same track is pushed past the previous end', () => {
  const placed = layout([base, inset, { ...inset, offset: 5 }, { ...base, offset: null }]);
  assert.deepEqual(placed.map(p => p.start), [0, 3, 7, 12]);
});

test('invalid coordinates, transparency and captions are rejected', () => {
  for (const bad of [{ x: -.1 }, { h: 0 }, { lane: 1.2 }, { opacity: 1.5 }, { offset: -1 },
    { color: 'red' }, { text: 'x'.repeat(501) }, { shape: 'unknown' }]) {
    assert.equal(validLayer({ ...graphic, ...bad }), false);
  }
});

test('a locked video or graphic resizes proportionally by either dimension without rounding drift', () => {
  const size = [1280, 720];
  const shape = { ...fullBox, w: .25, h: .25, x: .75, y: .75 };
  const bigger = resizeBox(shape, size, { w: .5 });
  assert.deepEqual(boxPixels(bigger, ...size), [640, 360, 640, 360]);
  const smaller = resizeBox(bigger, size, { h: 113 / 720 });
  assert.deepEqual(boxPixels(resizeBox(smaller, size, { w: .25 }), ...size).slice(2), [320, 180]);
  const wide = resizeBox({ ...shape, h: .125 }, size, { h: .25 });
  assert.equal(wide.w, .5);
  assert.deepEqual(boxPixels(resizeBox(shape, size, { h: .5 }, '', false), ...size), [960, 360, 320, 360]);
});

test('resizing from the upper left anchors the opposite corner and respects canvas boundaries', () => {
  const box = { x: .25, y: .25, w: .25, h: .25 };
  assert.deepEqual(resizeBox(box, [1280, 720], { w: .8 }, 'nw'), { x: 0, y: 0, w: .5, h: .5 });
  assert.deepEqual(resizeBox(box, [1280, 720], { w: .5 }, 'ne'), { x: .25, y: 0, w: .5, h: .5 });
  assert.deepEqual(resizeBox(box, [1280, 720], { h: .4 }, 'sw'), { x: .5 - .4, y: .25, w: .4, h: .4 });
  assert.deepEqual(resizeBox(box, [1280, 720], { w: 2 }, 'se'), { ...box, w: .75, h: .75 });
});

test('unlocked sizes, odd pixel coordinates and ratio preferences survive link restoration', () => {
  const size = [640, 360];
  const video = { ...inset, lockRatio: false, x: 51 / 640, y: 25 / 360, w: 321 / 640, h: 181 / 360 };
  const project = { ...state, clips: [base, video, graphic] };
  const { clips } = readProject(projectHash(project));
  assert.equal(clips[1].lockRatio, false);
  assert.notEqual(clips[2].lockRatio, false);
  assert.deepEqual(boxPixels(clips[1], ...size), [51, 25, 321, 181]);
  assert.deepEqual(boxPixels(resizeBox(clips[1], size, { w: .5 }), ...size), [51, 25, 320, 181]);
  const part = planMovie([base, video], 30).find(p => p.layers.length === 2);
  const args = partArgs(part, ...size, () => 'video.mp4', 'part.mkv', settingsFor());
  assert.match(args[args.indexOf('-filter_complex') + 1], /overlay=x=51:y=25:.*format=yuv444/);
});

test('locked shapes and captions scale their type, including after a fractional resize and reload', () => {
  const size = [1920, 1080];
  const text = { ...graphic, shape: 'text', w: .5, h: .5 };
  const small = { ...text, ...resizeBox(text, size, { w: 40 / 1920 }) };
  const [restored] = readProject(projectHash({ ...state, clips: [small] })).clips;
  assert.deepEqual(boxPixels(restored, ...size), [0, 0, 40, 23]);
  assert.equal(restored.font, small.font);
  assert.equal(resizeBox(restored, size, { h: .5 }).font, text.font);
  assert.equal(resizeBox(graphic, size, { h: .5 }, 'se').font, 20);
  assert.equal(resizeBox(graphic, size, { h: .5 }, 'se', false).font, 40);
  assert.equal(resizeBox(graphic, size, { x: 0 }).font, 40);
  for (const font of [0, Infinity, 721]) assert.equal(validLayer({ ...graphic, font }), false);
});

test('original ratio restores a video around its center and re-enables linked resizing', () => {
  const size = [1280, 720];
  const box = { ...fullBox, x: .25, y: .25, w: .5, h: .25, lockRatio: false };
  const restored = sourceRatioBox(box, size, source);
  assert.equal(restored.lockRatio, true);
  assert.deepEqual(boxPixels(restored, ...size), [320, 90, 640, 360]);
  assert.deepEqual(boxPixels(resizeBox(restored, size, { w: .25 }), ...size), [320, 90, 320, 180]);
  const portrait = sourceRatioBox(fullBox, size, { width: 720, height: 1280 });
  assert.deepEqual(boxPixels(portrait, ...size), [438, 0, 405, 720]);
  const nearEdge = sourceRatioBox({ ...box, y: .75 }, size, source);
  assert.deepEqual(boxPixels(nearEdge, ...size), [320, 360, 640, 360]);
});
