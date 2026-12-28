import { randomUUID } from 'node:crypto';
import { chmod, mkdir, realpath } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node-pty';
import { requestError } from './providers.mjs';

const allowedName = /^[a-zA-Z0-9_-]{1,80}$/;
const terminalSize = (value, maximum) => Number.isInteger(value) && value >= 2 && value <= maximum;
const baseEnvironment = new Set([
  'path', 'home', 'userprofile', 'appdata', 'localappdata', 'programdata', 'systemroot', 'windir',
  'comspec', 'tmp', 'temp', 'tmpdir', 'lang', 'lc_all', 'shell', 'user', 'logname',
]);

async function windowsCodex(executable) {
  const candidates = isAbsolute(executable) ? [executable] : (process.env.PATH || '').split(delimiter)
    .filter(Boolean).map(folder => join(folder.replace(/^"|"$/g, ''), executable));
  // ConPTY must receive the target of the official installer's Windows symlink.
  for (const candidate of candidates) {
    try { return await realpath(candidate); }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
  }
  return executable;
}

export function createTerminals({ state, resolveAccount, ask }) {
  const sessions = new Map();
  const known = new Map();

  function push(session, type, value) {
    const event = 'event: ' + type + '\ndata: ' + JSON.stringify(value) + '\n\n';
    if (type === 'output') session.buffer = (session.buffer + value).slice(-200000);
    for (const stream of session.streams) {
      if (stream.destroyed || stream.writableLength > 512 * 1024) stream.destroy();
      else stream.write(event);
    }
  }

  function end(session, exitCode) {
    if (session.ended) return;
    session.ended = { exitCode };
    push(session, 'exit', session.ended);
    for (const stream of session.streams) stream.end();
    setTimeout(() => {
      sessions.delete(session.id);
      if (known.get(session.key) === session.id) known.delete(session.key);
    }, 30000).unref();
  }

  function stop(session) {
    if (!session || session.ended) return;
    try { session.process.kill(); }
    finally { end(session, 0); }
  }

  function claudeTerminal(session, accountId) {
    let history = [];
    let buffer = '';
    let active;
    const prompt = () => push(session, 'output', '\r\n> ');
    push(session, 'output', 'Claude · local account terminal\r\n');
    prompt();
    async function send(text) {
      const controller = new AbortController();
      active = controller;
      try {
        const messages = [...history.slice(-24), { role: 'user', content: text }];
        while (messages.length > 1 && messages.reduce((sum, turn) => sum + turn.content.length, 0) > 30000) {
          messages.splice(0, 2);
        }
        const answer = await ask('claude', messages, controller.signal, { accountId });
        history = [...messages, { role: 'assistant', content: answer }];
        if (!session.ended) push(session, 'output', '\r\n' + answer.replace(/\r?\n/g, '\r\n') + '\r\n');
      } catch (error) {
        if (!session.ended) push(session, 'output', '\r\n' + (controller.signal.aborted ? 'Stopped.' : error.message) + '\r\n');
      } finally {
        active = undefined;
        if (!session.ended) prompt();
      }
    }
    return {
      resize() {},
      kill() { active?.abort(); end(session, 0); },
      write(value) {
        if (value === '\x03') {
          active?.abort();
          buffer = '';
          if (!active) prompt();
          return;
        }
        if (active) return;
        const text = value.replace(/\x1b\[2(?:00|01)~/g, '');
        for (const char of text) {
          if (char === '\r' || char === '\n') {
            if (buffer.trim()) {
              const line = buffer.trim();
              buffer = '';
              push(session, 'output', '\r\n');
              void send(line);
            }
          } else if (char === '\x7f' || char === '\b') {
            buffer = buffer.slice(0, -1);
            push(session, 'output', '\b \b');
          } else if (char >= ' ' && buffer.length < 16000) {
            buffer += char;
            push(session, 'output', char);
          }
          if (active) break;
        }
      },
    };
  }

  async function start(data, settings) {
    const mode = data?.mode || data?.provider || 'codex';
    if (!['shell', 'codex', 'claude'].includes(mode)) throw requestError(400, 'Choose a local shell, ChatGPT, or Claude.');
    const board = data?.board || 'local';
    const agent = data?.agent || 'driver';
    if (!allowedName.test(board) || !allowedName.test(agent)) throw requestError(400, 'Invalid Board or agent.');
    const key = [board, agent, mode].join('/');
    const existing = sessions.get(known.get(key));
    if (existing && !existing.ended && !data?.launchWithSettings) return { session: existing.id };
    if ([...sessions.values()].filter(session => !session.ended).length >= 20) throw requestError(429, 'Close a terminal before opening another.');
    const profile = mode !== 'shell' && await resolveAccount(mode === 'codex' ? 'chatgpt' : 'claude', settings?.accountId);
    const current = sessions.get(known.get(key));
    if (current && !current.ended && !data?.launchWithSettings) return { session: current.id };
    stop(current);
    const session = { id: randomUUID(), key, streams: new Set(), buffer: '' };
    if (mode === 'claude') {
      session.process = claudeTerminal(session, profile.id);
    } else {
      const cwd = join(state, 'workspaces', board);
      const codexHome = join(profile?.directory || state, 'codex');
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      await mkdir(codexHome, { recursive: true, mode: 0o700 });
      const nativeShell = process.platform === 'win32' ? 'powershell.exe' : (isAbsolute(process.env.SHELL || '') ? process.env.SHELL : '/bin/sh');
      const executable = mode === 'shell' ? nativeShell : process.env.AGICONNECTOR_CODEX_BIN || (process.platform === 'win32' ? 'codex.exe' : 'codex');
      const args = mode === 'shell' ? (process.platform === 'win32' ? ['-NoLogo', '-NoProfile'] : [])
        : ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', '-c', 'cli_auth_credentials_store="file"'];
      if (mode === 'codex' && settings) {
        if (settings.model !== 'default') args.push('--model', settings.model);
        args.push('-c', 'model_reasoning_effort="' + settings.reasoning_effort + '"');
        if (['fast', 'ultrafast'].includes(settings.speed)) args.push('-c', 'service_tier="' + settings.speed + '"');
      }
      const env = {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => baseEnvironment.has(name.toLowerCase()))),
        TERM: 'xterm-256color', CODEX_HOME: codexHome,
      };
      try {
        if (process.platform === 'darwin') {
          const helper = fileURLToPath(new URL('../node_modules/node-pty/prebuilds/darwin-' + process.arch + '/spawn-helper', import.meta.url));
          await chmod(helper, 0o755).catch(error => { if (error.code !== 'ENOENT') throw error; });
        }
        const command = mode === 'codex' && process.platform === 'win32' ? await windowsCodex(executable) : executable;
        session.process = spawn(command, args, { name: 'xterm-256color', cols: 80, rows: 24, cwd, env,
          ...(process.platform === 'win32' && { useConptyDll: true }),
        });
      } catch {
        throw requestError(503, 'Could not start the local terminal. Check the CLI and run npm ci in this checkout.');
      }
      session.process.onData(value => push(session, 'output', value));
      session.process.onExit(({ exitCode }) => end(session, exitCode));
    }
    known.set(key, session.id);
    sessions.set(session.id, session);
    return { session: session.id };
  }

  return {
    start,
    watch(key, read) {
      const existing = sessions.get(known.get(key));
      if (existing) return { session: existing.id, readOnly: true, report: true };
      if ([...sessions.values()].filter(session => !session.ended).length >= 20) throw requestError(429, 'Close a terminal before opening another.');
      const worker = read();
      const session = { id: randomUUID(), key, streams: new Set(), buffer: '', readOnly: true };
      const line = value => push(session, 'output', String(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').replace(/\n/g, '\r\n') + '\r\n');
      let previous;
      let timer;
      function finish(code) { clearInterval(timer); end(session, code); }
      function update(value) {
        if (value.status === previous) return;
        previous = value.status;
        line('\nStatus: ' + value.status);
        if (value.result || value.error) line(value.result || value.error);
        if (!['queued', 'running'].includes(value.status)) finish(value.status === 'done' ? 0 : 1);
      }
      session.process = { kill: () => finish(0) };
      sessions.set(session.id, session);
      known.set(key, session.id);
      line(worker.title + ' · ' + worker.account + '\n\n' + worker.task);
      update(worker);
      if (!session.ended) timer = setInterval(() => update(read()), 500).unref();
      return { session: session.id, readOnly: true, report: true };
    },
    handle(req, res, id, action, data) {
      const session = sessions.get(id);
      if (!session) throw requestError(404, 'Terminal session unavailable.');
      if (action === 'output' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
        res.write(': connected\n\n');
        if (session.buffer) res.write('event: output\ndata: ' + JSON.stringify(session.buffer) + '\n\n');
        if (session.ended) return res.end('event: exit\ndata: ' + JSON.stringify(session.ended) + '\n\n');
        const heartbeat = setInterval(() => { if (!res.destroyed) res.write(': heartbeat\n\n'); }, 15000).unref();
        session.streams.add(res);
        res.on('close', () => { clearInterval(heartbeat); session.streams.delete(res); });
        return;
      }
      if (action === 'close') {
        stop(session);
        return { ok: true };
      }
      if (session.readOnly) throw requestError(409, 'This worker report is read-only.');
      if (session.ended) throw requestError(410, 'Terminal session ended.');
      if (action === 'input' && typeof data?.data === 'string' && data.data.length <= 20000) {
        session.process.write(data.data);
      } else if (action === 'resize' && terminalSize(data?.cols, 500) && terminalSize(data?.rows, 250)) {
        session.process.resize(data.cols, data.rows);
      } else throw requestError(400, 'Invalid terminal action.');
      return { ok: true };
    },
    close() {
      for (const session of sessions.values()) stop(session);
    },
  };
}
