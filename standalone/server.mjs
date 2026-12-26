import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createProviders, requestError } from './providers.mjs';

const host = '127.0.0.1';
const assetDirectory = new URL('./web/', import.meta.url);
const assets = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
};
const providerNames = new Set(['chatgpt', 'claude']);

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readJson(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 96 * 1024) throw requestError(413, 'The request is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw requestError(400, 'Invalid request.');
  }
}

function readConversation(body) {
  const { provider, messages } = body ?? {};
  if (!providerNames.has(provider) || !Array.isArray(messages) || !messages.length ||
      messages.length > 25 || messages.length % 2 !== 1) {
    throw requestError(400, 'Send a valid conversation to a connected provider.');
  }
  let length = 0;
  const conversation = messages.map((message, index) => {
    const role = index % 2 ? 'assistant' : 'user';
    if (message?.role !== role || typeof message.content !== 'string' || !message.content.trim()) {
      throw requestError(400, 'A conversation message is invalid.');
    }
    length += message.content.length;
    return { role, content: message.content };
  });
  if (length > 30000) throw requestError(413, 'Start a new chat to continue.');
  return { provider, conversation };
}

export async function startConnector({ port = 4396, providers = createProviders() } = {}) {
  const sessionToken = randomBytes(32).toString('base64url');
  const sessionBytes = Buffer.from(sessionToken);
  const busy = new Set();
  const changing = new Set();
  let address;

  async function changeAccount(provider, operation) {
    if (busy.has(provider) || changing.has(provider)) throw requestError(409, 'Wait for the current request to finish.');
    changing.add(provider);
    try {
      await operation();
    } finally {
      changing.delete(provider);
    }
  }

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");

    try {
      if (req.headers.host !== address.host) throw requestError(403, 'Open the local URL printed by the app.');
      const pathname = new URL(req.url, address).pathname;
      if (req.method === 'GET' && Object.hasOwn(assets, pathname)) {
        const [file, mime] = assets[pathname];
        const data = await readFile(new URL(file, assetDirectory));
        res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' });
        res.end(data);
        return;
      }
      const supplied = Buffer.from(String(req.headers['x-connector-session'] ?? ''));
      if (supplied.length !== sessionBytes.length || !timingSafeEqual(supplied, sessionBytes)) {
        throw requestError(401, 'Open the launch URL from your terminal.');
      }
      if (req.method === 'GET' && pathname === '/api/accounts') {
        json(res, 200, await providers.accounts());
        return;
      }
      if (req.method !== 'POST') throw requestError(404, 'Not found.');
      if (req.headers.origin !== address.origin || req.headers['content-type']?.split(';')[0] !== 'application/json') {
        throw requestError(403, 'Use this app to send requests.');
      }
      const body = await readJson(req);
      if (pathname === '/api/chat') {
        const { provider, conversation } = readConversation(body);
        if (busy.has(provider) || changing.has(provider)) throw requestError(409, 'Wait for the current request to finish.');
        busy.add(provider);
        const controller = new AbortController();
        res.on('close', () => controller.abort());
        try {
          const answer = await providers.chat(provider, conversation, controller.signal);
          if (!res.destroyed) json(res, 200, { answer });
        } finally {
          busy.delete(provider);
        }
        return;
      }
      const action = /^\/api\/(connect|disconnect)\/(chatgpt|claude)$/.exec(pathname);
      if (!action) throw requestError(404, 'Not found.');
      const [, operation, provider] = action;
      const method = operation + (provider === 'chatgpt' ? 'Chatgpt' : 'Claude');
      await changeAccount(provider, () => providers[method](body?.key));
      json(res, 200, { ok: true });
    } catch (error) {
      if (!res.destroyed) json(res, error.status || 500, {
        error: error.status ? error.message : 'The connector could not complete that request.',
      });
    }
  });
  await new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(port, host, accept);
  });
  address = new URL('http://' + host + ':' + server.address().port);
  return { server, origin: address.origin, sessionToken };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const port = Number(process.env.AGICONNECTOR_PORT || 4396);
    const { origin, sessionToken } = await startConnector({ port });
    console.log('Open AGI Connector on this computer:\n' + origin + '/#session=' + sessionToken);
  } catch (error) {
    console.error(error.code === 'EADDRINUSE'
      ? 'AGI Connector is already running on that port. Stop the other instance or set AGICONNECTOR_PORT.'
      : 'AGI Connector could not start. Check AGICONNECTOR_PORT.');
    process.exitCode = 1;
  }
}
