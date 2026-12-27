import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { requestError } from './providers.mjs';

const runtime = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/';
const script = await readFile(new URL('./talk-code-frame.js', import.meta.url), 'utf8');
if (/<\/script/i.test(script)) throw Error('Invalid Board code runner script.');

export function codeFrame(language, res) {
  if (language !== 'javascript' && language !== 'python') throw requestError(400, 'Unsupported code runner language.');
  const nonce = randomBytes(24).toString('base64url');
  const python = language === 'python';
  const policy = [
    "default-src 'none'",
    "script-src 'nonce-" + nonce + "' 'unsafe-eval'" + (python ? ' ' + runtime : ''),
    'worker-src blob:',
    'connect-src ' + (python ? runtime : "'none'"),
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
    'sandbox allow-scripts',
  ].join('; ');
  const config = JSON.stringify({
    language, runtime: python ? runtime : null, code: 100000, output: 48000, outputEvents: 1024,
    files: 12, fileBytes: 4 * 1024 * 1024, totalFileBytes: 8 * 1024 * 1024,
  });
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy,
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
  });
  res.end('<!doctype html><html lang="en"><meta charset="utf-8"><title>Talk code runner</title>' +
    '<script nonce="' + nonce + '">"use strict";\nconst config = ' + config + ';\n' + script + '</script></html>');
}
