import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { practiceDefaults, routingDefaults } from '../assets/multiagent-defaults.mjs';
import { requestError } from './providers.mjs';
import { codeFrame } from './code-frame.mjs';
import { createFiles } from './files.mjs';
import { createTalk } from './talk.mjs';
import { createTeams } from './teams.mjs';
import { createTerminals } from './terminal.mjs';

const workerRoot = '/superintellegence/api/board-workers';
const terminalRoot = '/superintellegence/api/board-terminal';
const boardPattern = '[A-Za-z0-9_-]{1,80}';
const defaults = { ...routingDefaults, codex_model: '', claude_model: '', access: 'read' };
const modelId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;

export function createLocalBoard({ state, accountStore, ask, json, readJson }) {
  const db = new DatabaseSync(join(state, 'interface.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS local_settings (name TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS local_people (
      id INTEGER PRIMARY KEY, board TEXT, client TEXT, text TEXT, created INTEGER, UNIQUE(board,client)
    );`);
  const setting = name => JSON.parse(db.prepare('SELECT value FROM local_settings WHERE name=?').get(name)?.value || 'null');
  const save = (name, value) => db.prepare('INSERT OR REPLACE INTO local_settings VALUES(?,?)').run(name, JSON.stringify(value));
  const settings = () => setting('routing') || defaults;
  const practices = () => setting('practices') || practiceDefaults;
  const profiles = () => accountStore.list({ maxAge: 1000 });
  const resolveAccount = (provider, id) => accountStore.select(provider, id);
  const files = createFiles(db, state);
  const teams = createTeams({ db, ask, profileList: profiles, resolveAccount });
  const talk = createTalk({ db, profiles, ask, files, settings, teams });
  const terminals = createTerminals({ state, resolveAccount, ask });

  function updateSettings(body) {
    if (!body) return { settings: settings(), practices: practices() };
    if (body.operation === 'import_practices') return { practices: practices() };
    if (body.operation === 'create_practice' || body.operation === 'update_practice') {
      const list = [...practices()];
      const index = list.findIndex(practice => practice.id === body.id);
      const creating = body.operation === 'create_practice';
      const existing = creating ? { id: randomUUID(), title: body.title, enabled: true } : list[index];
      if (!existing) throw requestError(404, 'Practice unavailable.');
      const practice = {
        ...existing,
        text: typeof body.text === 'string' ? body.text.trim() : existing.text,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : existing.enabled,
      };
      if (typeof practice.title !== 'string' || !practice.title.trim() || practice.title.length > 120 ||
          !practice.text || practice.text.length > 16000) throw requestError(400, 'Enter a title and practice text.');
      if (creating) list.push(practice);
      else list[index] = practice;
      save('practices', list);
      return { practice };
    }
    const merged = { ...settings() };
    for (const key of Object.keys(defaults)) {
      if (Object.hasOwn(body, key) && key !== 'routes' &&
          (typeof body[key] === 'number' || (typeof body[key] === 'string' && body[key].length <= 80))) {
        merged[key] = body[key];
      }
    }
    const roles = Object.keys(defaults.routes).map(key => {
      const value = body.routes?.[key];
      return [key, ['codex', 'claude', 'either'].includes(value) ? value : merged.routes[key]];
    });
    merged.routes = Object.fromEntries(roles);
    if (!['codex', 'claude'].includes(merged.prefer)) throw requestError(400, 'Choose a preferred provider.');
    save('routing', merged);
    return { settings: merged };
  }

  function people(board, params, body) {
    const me = { id: 'local-owner', name: 'You' };
    if (body) {
      if (body.as !== me.id || !/^[a-f0-9-]{36}$/i.test(body.client || '') ||
          typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000) {
        throw requestError(400, 'Enter a People message up to 4,000 characters.');
      }
      db.prepare('INSERT OR IGNORE INTO local_people(board,client,text,created) VALUES(?,?,?,?)')
        .run(board, body.client, body.text.trim(), Date.now());
      return { ok: true };
    }
    const after = params.get('after');
    const before = params.get('before');
    const condition = after ? 'id > ?' : 'id < ?';
    const order = after ? 'ASC' : 'DESC';
    const cursor = Number(after ?? before ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw requestError(400, 'Invalid People message cursor.');
    const rows = db.prepare(`SELECT id,text,created FROM local_people WHERE board=? AND ${condition}
      ORDER BY id ${order} LIMIT 51`).all(board, cursor);
    const messages = rows.slice(0, 50).sort((a, b) => a.id - b.id).map(row => ({ ...row, author: me }));
    return { me, messages, more: rows.length > 50 };
  }

  async function agentSettings(board, agent, data) {
    const key = 'agent/' + board + '/' + agent;
    const current = setting(key) || { model: 'default', reasoning_effort: 'medium', speed: 'normal' };
    if (!data) return current;
    const { model, reasoning_effort, speed, provider = current.provider, accountId } = data;
    if (typeof model !== 'string' || !modelId.test(model) ||
        !['low', 'medium', 'high', 'xhigh', 'max'].includes(reasoning_effort) ||
        !['normal', 'fast', 'ultrafast'].includes(speed) ||
        (provider !== undefined && !['codex', 'claude', 'claude-code'].includes(provider))) {
      throw requestError(400, 'Choose a supported model, effort, and speed.');
    }
    if (provider === 'claude-code' && accountId) throw requestError(400, 'Claude Code uses the Board’s subscription profile.');
    if (accountId) await resolveAccount(provider === 'claude' ? 'claude' : 'chatgpt', accountId);
    if (provider === 'claude' && model !== 'default') {
      const profile = (await profiles()).find(row => row.provider === 'claude' && row.state === 'connected' &&
        (!accountId || row.id === accountId));
      if (!profile?.models?.some(choice => choice.id === model)) {
        throw requestError(409, 'Choose a Claude model available to this account.');
      }
    }
    const result = { model, reasoning_effort, speed, ...(provider && { provider }), ...(accountId && { accountId }) };
    save(key, result);
    return result;
  }

  async function handle(req, res, url) {
    const { pathname } = url;
    const write = req.method === 'POST';
    const payload = async (limit) => {
      if (!write || req.headers['content-type']?.split(';')[0] !== 'application/json') {
        throw requestError(415, 'Send a JSON POST request.');
      }
      return readJson(req, limit);
    };
    const send = async value => { json(res, 200, await value); return true; };
    const requiredMethod = method => {
      if (req.method !== method) throw requestError(405, 'Method not allowed.');
    };
    const route = pathname.startsWith(workerRoot + '/') ? pathname.slice(workerRoot.length) : null;
    const terminalRoute = pathname.startsWith(terminalRoot + '/') ? pathname.slice(terminalRoot.length)
      : route?.startsWith('/native/') ? route.slice('/native'.length) : null;

    if (terminalRoute === '/accounts/claude-code') {
      requiredMethod('GET');
      return send(terminals.claudeCodeStatus(url.searchParams.get('board')));
    }
    if (terminalRoute === '/accounts/claude-code/disconnect') {
      const data = await payload();
      return send(terminals.disconnectClaudeCode(data?.board));
    }
    if (terminalRoute === '/accounts' && !write) {
      const available = await profiles();
      const equivalent = { connected: 'connected', connecting: 'signed_out', disconnected: 'signed_out', missing: 'unavailable' };
      const stateFor = provider => available.some(row => row.provider === provider && row.state === 'connected')
        ? 'connected' : equivalent[available.find(row => row.provider === provider)?.state] || 'signed_out';
      return send({ codex: stateFor('chatgpt'), claude: stateFor('claude') });
    }
    if (terminalRoute === '/sessions') {
      const data = await payload();
      if (data?.run || data?.worker) {
        const { board, run, worker } = data;
        if (!new RegExp('^' + boardPattern + '$').test(board || '') || !/^[a-f0-9]{12}$/.test(run || '') || !/^w[1-9]\d*$/.test(worker || '')) {
          throw requestError(400, 'Invalid Board or worker.');
        }
        const read = () => teams.worker(board, run, worker);
        return send(data.workerChat === true
          ? terminals.watch(['worker-chat', board, run, worker].join('/'), read,
            (messages, signal) => teams.followUp(board, run, worker, messages, signal))
          : terminals.watch(['report', board, run, worker].join('/'), read));
      }
      const options = data?.board && data?.agent ? await agentSettings(data.board, data.agent) : undefined;
      return send(terminals.start(data, options));
    }
    const terminal = terminalRoute && /^\/sessions\/([a-f0-9-]{36})\/(input|resize|close|output)$/.exec(terminalRoute);
    if (terminal) {
      const output = terminal[2] === 'output';
      const result = terminals.handle(req, res, terminal[1], terminal[2], output ? undefined : await payload());
      return output ? true : send(result);
    }
    if (route === '/settings') return send(updateSettings(write ? await payload() : undefined));
    const agent = route && new RegExp('^/boards/(' + boardPattern + ')/agents/(' + boardPattern + ')/settings$').exec(route);
    if (agent) return send({ settings: await agentSettings(agent[1], agent[2], write ? await payload() : undefined) });
    if (route && new RegExp('^/boards/' + boardPattern + '/code-runner/frame$').test(route) && req.method === 'GET') {
      codeFrame(url.searchParams.get('language'), res);
      return true;
    }
    const roster = route && new RegExp('^/boards/(' + boardPattern + ')$').exec(route);
    if (roster && !write) return send({ runs: teams.roster(roster[1]) });
    const worker = route && /^\/boards\/([\w-]{1,80})\/runs\/([a-f0-9]{12})\/workers\/(w[1-9]\d*)(?:\/(settings|prompts))?$/.exec(route);
    if (worker) {
      if (worker[4] === 'prompts') {
        requiredMethod('GET');
        return send(teams.prompts(worker[1], worker[2], worker[3]));
      }
      const data = write ? await payload() : undefined;
      if (write && (!worker[4] || !data?.operation)) throw requestError(400, 'Choose a worker operation.');
      return send({ worker: teams.worker(worker[1], worker[2], worker[3], data?.operation) });
    }
    if (route && new RegExp('^/boards/' + boardPattern + '/claude-accounts$').test(route) && !write) {
      return send({ profiles: [], operations: [], bound: [], automatic: false, usage_accounts: [] });
    }
    const mainTalk = route && new RegExp('^/boards/(' + boardPattern + ')/talk(?:/(messages|stop|work))?$').exec(route);
    if (mainTalk) {
      requiredMethod(mainTalk[2] ? 'POST' : 'GET');
      return send(talk.conversation(mainTalk[1], 'primary', mainTalk[2], write ? await payload() : undefined));
    }
    const dotRoute = new RegExp('^/board/api/dots/(' + boardPattern + ')(?:/(' + boardPattern + '))?(?:/([a-z-]+))?$').exec(pathname);
    if (dotRoute) {
      const [, id, dot, action] = dotRoute;
      if (dot && dot !== 'create' && (!action || ['messages', 'stop', 'work'].includes(action))) {
        requiredMethod(action ? 'POST' : 'GET');
        return send(talk.conversation(id, dot, action, write ? await payload() : undefined));
      }
      if (dot === 'create' || (action && action !== 'settings')) requiredMethod('POST');
      return send(talk.dots(id, dot === 'create' ? undefined : dot, dot === 'create' ? 'create' : action, write ? await payload() : undefined));
    }
    const upload = route && new RegExp('^/boards/(' + boardPattern + ')/files/uploads(?:/([a-f0-9]{32})/(chunks|complete))?$').exec(route);
    if (upload) return send(files.upload(upload[1], upload[2], upload[3], await payload(768 * 1024)));
    const download = route && new RegExp('^/boards/(' + boardPattern + ')/files/([a-f0-9]{32})/(download|preview)$').exec(route);
    if (download && req.method === 'GET') { files.download(download[1], download[2], download[3], res); return true; }
    const human = new RegExp('^/board/api/human-chat/(' + boardPattern + ')$').exec(pathname);
    if (human) return send(people(human[1], url.searchParams, write ? await payload() : undefined));
    if (new RegExp('^/board/api/web-dev/' + boardPattern + '$').test(pathname) && req.method === 'GET') {
      return send({ enabled: false });
    }
    if (pathname === '/board/shared/api/enter') return send({ ok: true });
    if (['/board/shared/api/menu', '/board/shared/api/mine'].includes(pathname)) {
      return send({ mainAccess: true, boards: [], mainBoards: [] });
    }
    if (pathname === '/api/me') return send({ id: 'local-owner', name: 'Owner', boardGoogle: false, permissions: { utilities: ['board'] } });
    if (route || terminalRoute || pathname.startsWith('/board/shared/api/')) {
      throw requestError(404, 'This action needs an additional Board service.');
    }
    return false;
  }

  return {
    handle,
    close() {
      terminals.close();
      talk.close();
      teams.close();
      db.close();
    },
  };
}
