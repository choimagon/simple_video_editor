import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';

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

// A new page must not pick up cached controls or modules from a previous build.
const files = (await readdir(dist)).filter(name => /\.(html|m?js|css)$/.test(name)).sort();
const sources = await Promise.all(files.map(name => readFile(new URL(name, dist), 'utf8')));
const version = createHash('sha256').update(sources.join('\0')).digest('hex').slice(0, 12);
for (const [i, name] of files.entries()) {
  const versioned = sources[i].replace(/(["']\.\/[\w-]+\.(?:m?js|css))(?=["'])/g, `$1?v=${version}`);
  if (versioned !== sources[i]) await writeFile(new URL(name, dist), versioned);
}

const vendor = new URL('vendor/', dist);
await mkdir(vendor);
await cp(new URL('ffmpeg/dist/esm/', packages), new URL('ffmpeg/', vendor), { recursive: true });
await cp(new URL('core/dist/esm/', packages), new URL('core/', vendor), { recursive: true });
await cp(new URL('../licenses/ffmpeg-wasm.txt', import.meta.url), new URL('ffmpeg/LICENSE', vendor));
await cp(new URL('../licenses/ffmpeg-core.txt', import.meta.url), new URL('core/LICENSE', vendor));
