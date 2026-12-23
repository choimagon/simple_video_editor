import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const dist = new URL('../dist/', import.meta.url);
const source = new URL('../public/', import.meta.url);
const packages = new URL('../node_modules/@ffmpeg/', import.meta.url);
await rm(dist, { recursive: true, force: true });
await cp(source, dist, { recursive: true });

const index = new URL('index.html', dist);
const html = await readFile(index, 'utf8');
const serverMode = '<meta name="cutroom-runtime" content="server">';
if (!html.includes(serverMode)) throw new Error('Cutroom runtime setting is missing.');
await writeFile(index, html.replace(serverMode, '<meta name="cutroom-runtime" content="browser">'));
await writeFile(new URL('.nojekyll', dist), '');

const vendor = new URL('vendor/', dist);
await mkdir(vendor);
await cp(new URL('ffmpeg/dist/esm/', packages), new URL('ffmpeg/', vendor), { recursive: true });
await cp(new URL('core/dist/esm/', packages), new URL('core/', vendor), { recursive: true });
await cp(new URL('../licenses/ffmpeg-wasm.txt', import.meta.url), new URL('ffmpeg/LICENSE', vendor));
await cp(new URL('../licenses/ffmpeg-core.txt', import.meta.url), new URL('core/LICENSE', vendor));
