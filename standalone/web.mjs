import { readFile, realpath } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestError } from './providers.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const mime = {
  '.css': 'text/css', '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.woff': 'font/woff',
};

export async function serveBoardPage(req, res, pathname) {
  const page = ['/', '/board', '/board/'].includes(pathname) ? 'index.html'
    : ['/board/ssh', '/board/ssh/'].includes(pathname) ? 'ssh.html' : undefined;
  const asset = /^\/board\/assets\/((?:[\w.-]+\/)*[\w.-]+)$/.exec(pathname)?.[1];
  if (!page && !asset) return false;
  if (!['GET', 'HEAD'].includes(req.method)) throw requestError(405, 'Method not allowed.');
  if (asset?.split('/').some(part => part === '.' || part === '..' || part.startsWith('.'))) {
    throw requestError(404, 'Asset not found.');
  }
  const base = await realpath(resolve(root, page ? '.' : 'assets'));
  const file = await realpath(resolve(base, page || asset)).catch(() => undefined);
  const resource = file && relative(base, file);
  if (!resource || resource.startsWith('..' + sep) || isAbsolute(resource)) throw requestError(404, 'Asset not found.');
  const data = await readFile(file).catch(() => undefined);
  if (!data) throw requestError(404, 'Asset not found.');
  if (page) {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; frame-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'");
  }
  res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream', 'Content-Length': data.length });
  res.end(req.method === 'HEAD' ? undefined : data);
  return true;
}
