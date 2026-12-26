import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { createFactoryStore } from './store.mjs';
import { fixturePlan } from './worker.mjs';
import { instituteAdmission } from './admission.mjs';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const validId = new RegExp('^' + uuid + '$');
const replay = new RegExp('^/factory/api/runs/(' + uuid + ')/feed$');
const sharePath = new RegExp('^/factory/api/projects/(' + uuid + ')/share$');
const mime = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' };

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readJson(req, message) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 4096) throw Object.assign(new Error('Request is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw Object.assign(new Error(message), { status: 400 });
}

async function readRequest(req, key, maxLength, message) {
  const { id, [key]: value } = (await readJson(req, message)) ?? {};
  if (typeof id === 'string' && validId.test(id) &&
      typeof value === 'string' && value.length <= maxLength && value.trim()) return { id, value: value.trim() };
  throw Object.assign(new Error(message), { status: 400 });
}

export function factoryServer({ store, publicDir, origin, admit,
  submitRun = (owner, project, id, prompt) => store.submit(owner, project, id, prompt, fixturePlan(prompt, id)),
}) {
  return createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const url = new URL(req.url, origin);
      if (url.pathname === '/factory' && (req.method === 'GET' || req.method === 'HEAD')) {
        res.writeHead(308, { Location: '/factory/' }).end();
        return;
      }
      const asset = /^\/factory\/(?:([a-z][a-z.-]*\.(html|js|css)))?$/.exec(url.pathname);
      if (asset && (req.method === 'GET' || req.method === 'HEAD')) {
        const file = resolve(publicDir, asset[1] || 'index.html');
        const info = await stat(file);
        res.writeHead(200, { 'Content-Type': mime[asset[2] || 'html'], 'Content-Length': info.size,
          'Cache-Control': 'no-cache', 'Referrer-Policy': 'same-origin' });
        if (req.method === 'HEAD') res.end();
        else createReadStream(file).on('error', () => res.destroy()).pipe(res);
        return;
      }
      const feed = replay.exec(url.pathname);
      const runs = url.pathname === '/factory/api/runs';
      const projects = url.pathname === '/factory/api/projects';
      const share = sharePath.exec(url.pathname);
      const join = url.pathname === '/factory/api/projects/join';
      const session = req.method === 'GET' && url.pathname === '/factory/api/session';
      const write = req.method === 'POST' && (runs || projects || join || share) || req.method === 'DELETE' && share;
      if (!write && !session && !(req.method === 'GET' && (runs || projects || feed || share))) {
        return send(res, 404, { error: 'Not found.' });
      }

      if (write) {
        if (req.headers.origin !== origin || req.headers['content-type']?.split(';')[0] !== 'application/json') {
          return send(res, 403, { error: 'Use this Factory page to make changes.' });
        }
      }
      const owner = await admit(req);
      if (session) return send(res, 200, { ready: true });
      if (share) return send(res, 200, await store.shareProject(owner, share[1], req.method));
      if (join) {
        const { key } = (await readJson(req, 'Invalid Factory project link.')) ?? {};
        if (typeof key !== 'string' || !validId.test(key)) return send(res, 400, { error: 'Invalid Factory project link.' });
        return send(res, 200, await store.joinProject(owner, key));
      }
      if (projects) {
        if (!write) return send(res, 200, { projects: await store.projects(owner) });
        const { id, value } = await readRequest(req, 'name', 60, 'Enter a project name of up to 60 characters.');
        return send(res, 200, await store.createProject(owner, id, value));
      }
      const project = url.searchParams.get('project');
      if (project !== null && !validId.test(project)) return send(res, 400, { error: 'Invalid project ID.' });
      if (write) {
        const { id, value } = await readRequest(req, 'prompt', 250, 'Enter a prompt of up to 250 characters.');
        const frame = await submitRun(owner, project, id, value);
        return send(res, 200, { id, frame });
      }
      if (runs) return send(res, 200, { runs: await store.history(owner, project) });
      const cursor = url.searchParams.get('after');
      if (cursor !== null && (!/^\d{1,10}$/.test(cursor) || Number(cursor) > 2147483647)) {
        return send(res, 400, { error: 'Invalid feed cursor.' });
      }
      const frame = await store.feed(owner, project, feed[1], cursor === null ? null : Number(cursor));
      return frame ? send(res, 200, frame) : send(res, 404, { error: 'Run not found.' });
    } catch (error) {
      const status = error.code === 'ENOENT' ? 404 : error.status || 500;
      if (status === 500) console.error(error);
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'Factory is temporarily unavailable.' : status === 404 ? 'Not found.' : error.message });
      else res.destroy();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { FACTORY_DATABASE_URL, FACTORY_ORIGIN, FACTORY_PUBLIC_DIR, FACTORY_INSTITUTE_ME, FACTORY_PORT = '4395' } = process.env;
  if (!FACTORY_DATABASE_URL || !FACTORY_ORIGIN || !FACTORY_PUBLIC_DIR || !FACTORY_INSTITUTE_ME) {
    throw new Error('Factory needs its database, frontend and Institute session endpoint.');
  }
  const pool = new pg.Pool({ connectionString: FACTORY_DATABASE_URL, max: 5, connectionTimeoutMillis: 3000 });
  const server = factoryServer({ store: await createFactoryStore(pool), publicDir: FACTORY_PUBLIC_DIR, origin: FACTORY_ORIGIN,
    admit: instituteAdmission(FACTORY_INSTITUTE_ME),
  });
  server.listen(Number(FACTORY_PORT), '127.0.0.1');
}
