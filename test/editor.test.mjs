import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileKey, projectHash, readProject } from '../public/project.mjs';
import { settingsFor, outputSize, planClips, clipArgs, concatArgs, validClip } from '../public/media-tools.mjs';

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
    const plan = planClips(clips, fps);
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
