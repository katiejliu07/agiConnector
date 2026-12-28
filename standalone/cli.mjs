import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { stateDirectory } from './state.mjs';

const [action, provider, ...words] = process.argv.slice(2);
const labels = { chatgpt: 'ChatGPT', claude: 'Claude' };
const help = 'Usage: npm run ai -- accounts | connect chatgpt | connect claude | disconnect <provider> | chat <provider> "<message>"';

async function endpoint() {
  try {
    const { origin, sessionToken } = JSON.parse(await readFile(join(stateDirectory(), 'endpoint.json'), 'utf8'));
    const parsed = new URL(origin);
    if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && parsed.origin === origin &&
        /^[A-Za-z0-9_-]{43}$/.test(sessionToken)) return { origin, sessionToken };
  } catch {}
  throw Error('Start the local backend with npm start first.');
}

async function keyInput() {
  const masked = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const input = createInterface({ input: process.stdin, output: masked, terminal: Boolean(process.stdin.isTTY) });
  try {
    if (process.stdin.isTTY) process.stdout.write('Claude Console API key (hidden): ');
    return (await input.question('')).trim();
  } finally {
    input.close();
    if (process.stdin.isTTY) process.stdout.write('\n');
  }
}

async function main() {
  if (action !== 'accounts' && (!Object.hasOwn(labels, provider) || !['connect', 'disconnect', 'chat'].includes(action))) {
    console.log(help);
    return;
  }
  const { origin, sessionToken } = await endpoint();
  const call = async (path, data) => {
    let response;
    try {
      response = await fetch(origin + '/api/' + path, {
        method: data === undefined ? 'GET' : 'POST',
        headers: { 'X-Connector-Session': sessionToken, 'Content-Type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data),
        signal: AbortSignal.timeout(190000),
      });
    } catch {
      throw Error('Could not reach the backend. Check that npm start is running.');
    }
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    return result;
  };
  if (action === 'accounts') {
    const accounts = await call('accounts');
    for (const [name, label] of Object.entries(labels)) {
      const { state, model, message } = accounts[name];
      console.log(label + '  ' + state + (model ? ' (' + model + ')' : ''));
      if (message) console.log(message);
    }
    return;
  }
  if (action === 'disconnect') {
    await call('disconnect/' + provider, {});
    console.log(labels[provider] + ' disconnected.');
    return;
  }
  if (action === 'chat') {
    const content = words.join(' ').trim();
    if (!content) throw Error('Provide a message.');
    const { answer } = await call('chat', { provider, accountId: provider, messages: [{ role: 'user', content }] });
    console.log(answer);
    return;
  }
  if (provider === 'claude') {
    await call('connect/claude', { key: await keyInput() });
    console.log('Claude connected.');
    return;
  }
  const current = (await call('accounts')).chatgpt;
  if (current.state === 'missing') throw Error('Install the official Codex CLI first.');
  if (current.state === 'connected') {
    console.log('ChatGPT is already connected.');
    return;
  }
  await call('connect/chatgpt', {});
  console.log('Finish signing in through the browser opened by Codex.');
  let link;
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const status = (await call('accounts')).chatgpt;
    if (status.state === 'connected') {
      console.log('ChatGPT connected.');
      return;
    }
    if (status.state !== 'connecting') throw Error(status.message || 'ChatGPT sign-in did not finish.');
    if (status.url && status.url !== link) {
      link = status.url;
      console.log('If the browser did not open, open this sign-in link on this computer.');
      console.log(link);
    }
    await delay(1200);
  }
  throw Error('ChatGPT sign-in timed out.');
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
