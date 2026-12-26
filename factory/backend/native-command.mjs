import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const runPath = new RegExp('^/workspaces/(' + uuid + ')/command/(' + uuid + ')$');
const validProject = new RegExp('^' + uuid + '$');
const driverActions = new Set(['schedule', 'handoff', 'verify', 'fail', 'usage-unknown', 'cancelled']);

async function readOperation(req) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 8192) throw Object.assign(new Error('Command operation is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  const operation = JSON.parse(Buffer.concat(chunks));
  if (!operation || !driverActions.has(operation.action)) {
    throw Object.assign(new Error('Invalid native Command operation.'), { status: 400 });
  }
  return operation;
}

export async function listenNativeCommand({ store, owner, project, token, port = 0 }) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(owner ?? '') || !validProject.test(project ?? '') ||
      typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
    throw new TypeError('Native Command requires a credential and one Factory account and project.');
  }
  const expected = Buffer.from('Bearer ' + token);
  const server = createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    const given = Buffer.from(req.headers.authorization || '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply(403, { error: 'Denied.' });
    const match = runPath.exec(req.url);
    if (match?.[1] !== project || !['GET', 'POST'].includes(req.method)) return reply(404, { error: 'Not found.' });
    if (req.method === 'POST' && req.headers['content-type'] !== 'application/json') {
      return reply(415, { error: 'Submit a JSON Command operation.' });
    }
    try {
      const operation = req.method === 'POST' ? await readOperation(req) : null;
      const run = await store.command(owner, project, match[2], operation);
      return run ? reply(200, run) : reply(404, { error: 'Not found.' });
    } catch (error) {
      const status = error.status || (error instanceof SyntaxError ? 400 : 500);
      if (status === 500) console.error(error);
      reply(status, { error: 'Command rejected the operation.' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}
