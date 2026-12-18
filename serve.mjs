// Minimal static server for Clipforge.
//   node serve.mjs [port] [media-folder]
// With a media folder, its video/audio/image files are streamed (with Range
// support) under /local/ and appear in the editor's "Folder" import, and
// finished exports can be saved back into that folder.
import { createServer } from 'node:http';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT || process.argv[2] || 5173);
const mediaDir = process.argv[3] || process.env.MEDIA_DIR ? resolve(process.argv[3] || process.env.MEDIA_DIR) : null;
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.aac': 'audio/aac', '.ogg': 'audio/ogg',
};
const isMedia = name => /^(video|audio|image)\//.test(types[extname(name).toLowerCase()] || '');
const safeName = name => basename(name).replace(/[^\w.\- ()]+/g, '_');

async function serveFile(req, res, file) {
  const info = await stat(file);
  const type = types[extname(file).toLowerCase()] || 'application/octet-stream';
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (range) {
    let start = range[1] ? Number(range[1]) : info.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : info.size - 1;
    start = Math.max(0, start); end = Math.min(end, info.size - 1);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end(); return; }
    res.writeHead(206, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${info.size}` });
    createReadStream(file, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': info.size });
    createReadStream(file).pipe(res);
  }
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const path = normalize(decodeURIComponent(url.pathname));

    if (path === '/local/' || path === '/local') {
      if (!mediaDir) { res.writeHead(404).end('[]'); return; }
      const files = (await readdir(mediaDir)).filter(isMedia).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const list = await Promise.all(files.map(async name => ({ name, url: `/local/${encodeURIComponent(name)}`, type: types[extname(name).toLowerCase()], size: (await stat(join(mediaDir, name))).size })));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ folder: basename(mediaDir), files: list }));
      return;
    }
    if (path.startsWith('/local/') && mediaDir) {
      const name = basename(path);
      if (!isMedia(name)) { res.writeHead(404).end(); return; }
      await serveFile(req, res, join(mediaDir, name));
      return;
    }
    if (path.startsWith('/save/') && req.method === 'POST' && mediaDir) {
      const name = safeName(path.slice(6));
      if (!isMedia(name)) { res.writeHead(400).end('bad name'); return; }
      const dest = join(mediaDir, name);
      await pipeline(req, createWriteStream(dest, { flags: 'wx' }));
      console.log(`Saved export: ${dest}`);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ path: dest }));
      return;
    }

    const file = join(root, path.endsWith('/') ? `${path}index.html` : path);
    if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' }).end(body);
  } catch (err) {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(err.code === 'EEXIST' ? 409 : 404).end(err.code === 'EEXIST' ? 'file exists' : 'Not found');
  }
}).on('error', err => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error(`Port ${port} is already in use — Clipforge is probably already running at http://localhost:${port}`);
  console.error('Open that address, stop the other server with Ctrl+C, or use another port: node serve.mjs 5180');
  process.exit(1);
}).listen(port, '127.0.0.1', () => {
  console.log(`Clipforge running at http://localhost:${port}`);
  if (mediaDir) console.log(`Media folder: ${mediaDir}`);
});
