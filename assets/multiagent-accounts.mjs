import { terminalConnection, terminalRequest } from './terminal-connection.mjs';
import { workerRequest } from './worker-api.mjs';

const $ = id => document.getElementById(id);
const list = $('account-list');
const controls = $('account-controls');
const addChat = $('add-chatgpt-account');
const addClaude = $('add-claude-account');
const automatic = $('accounts-automatic');
const feedback = $('accounts-feedback');
const lambdaLogin = $('accounts-lambda-login');
const panel = $('account-login');
const link = $('account-login-url');
const returnForm = $('codex-login-return');
const returnFeedback = $('codex-return-feedback');
const providers = {
  codex: { name: 'ChatGPT', hosts: ['auth.openai.com'] },
  claude: { name: 'Claude', hosts: ['claude.com', 'claude.ai', 'platform.claude.com', 'console.anthropic.com'] },
};
const statusLabels = {
  connected: 'Connected', signed_out: 'Signed out', other: 'Subscription sign-in needed', unavailable: 'CLI unavailable',
  ready: 'Available', verified: 'Signed in', limited: 'At usage limit', reconnect_required: 'Sign in again',
  unknown: 'Checking availability',
};

let boardId;
let snapshot;
let checking;
let busy = false;
let active;
let screen = '';
let timer;

export function setAccountsBoard(getBoard) {
  boardId = getBoard;
}

function accountsRequest(data) {
  return workerRequest('/boards/' + encodeURIComponent(boardId()) + '/claude-accounts', { data });
}

function button(title, onClick) {
  const control = document.createElement('button');
  control.type = 'button';
  control.className = 'button secondary';
  control.textContent = title;
  control.addEventListener('click', onClick);
  return control;
}

function card(name, status, actions, binding) {
  const row = document.createElement('div');
  row.className = 'account-card';
  const description = document.createElement('div');
  const heading = document.createElement('h3');
  heading.textContent = name;
  description.append(heading);
  if (binding) description.append(binding);
  const detail = document.createElement('p');
  detail.textContent = status;
  const actionsCell = document.createElement('div');
  actionsCell.append(...actions);
  row.append(description, detail, actionsCell);
  list.append(row);
}

function saveBindings(profiles, enabled = automatic.checked) {
  return change({ action: 'bind', automatic: enabled, profiles }, 'Account settings saved.');
}

function draw(legacy, scoped) {
  list.replaceChildren();
  addChat.disabled = legacy.codex === 'connected' || legacy.codex === 'unavailable';
  addClaude.disabled = legacy.claude === 'unavailable';
  automatic.checked = scoped.automatic;
  automatic.disabled = scoped.bound.length < 2;
  card('ChatGPT', statusLabels[legacy.codex] || 'Unknown', legacy.codex === 'connected'
    ? [button('Disconnect', () => change({ action: 'logout', provider: 'codex' }, 'ChatGPT disconnected.'))] : []);
  if (legacy.claude === 'connected') {
    card('Claude · Driver default', 'Connected', [
      button('Disconnect', () => change({ action: 'logout', provider: 'claude' }, 'Claude disconnected.')),
    ]);
  }
  for (const account of scoped.profiles) {
    const selected = scoped.bound.includes(account.id);
    const bind = document.createElement('input');
    bind.type = 'checkbox';
    bind.checked = selected;
    bind.addEventListener('change', () => saveBindings(bind.checked
      ? [...scoped.bound, account.id] : scoped.bound.filter(id => id !== account.id)));
    const label = document.createElement('label');
    label.append(bind, ' Use for Multiagent');
    const actions = [];
    if (account.status === 'reconnect_required') {
      actions.push(button('Reconnect', () => openLogin('claude', { action: 'login', profile: account.id })));
    }
    const preferred = !scoped.automatic && scoped.bound[0] === account.id;
    if (!scoped.automatic && selected && !preferred) {
      actions.push(button('Use first', () => saveBindings([account.id, ...scoped.bound.filter(id => id !== account.id)])));
    }
    actions.push(button('Disconnect', () => change({ action: 'disconnect', profile: account.id }, 'Claude account disconnected.')));
    const status = (statusLabels[account.status] || 'Unknown') +
      (account.usage == null ? '' : ' · ' + Math.round(account.usage) + '% used') + (preferred ? ' · Preferred' : '');
    card(account.email || account.name, status, actions, label);
  }
}

function schedule() {
  clearTimeout(timer);
  if ($('accounts-panel').hidden || !$('multiagent-settings').open) return;
  if (active?.waiting || snapshot?.scoped.profiles.some(account => account.status === 'unknown')) {
    timer = setTimeout(refreshAccounts, active?.waiting ? 1200 : 5000);
  }
}

export function refreshAccounts() {
  if (checking) return checking;
  const board = boardId?.();
  if (!board) return;
  if (!snapshot || snapshot.board !== board) feedback.textContent = 'Checking driver accounts…';
  lambdaLogin.hidden = true;
  checking = Promise.all([terminalRequest('/accounts'), accountsRequest()]).then(([legacy, scoped]) => {
    if (board !== boardId()) return;
    const previous = snapshot;
    snapshot = { board, legacy, scoped };
    if (JSON.stringify(previous) !== JSON.stringify(snapshot)) draw(legacy, scoped);
    if (!previous || previous.board !== board) feedback.textContent = '';
    if (active?.waiting && active.session) {
      const status = scoped.operations.find(row => row.session === active.session)?.status;
      if (status && status !== 'running') {
        finish(status === 'completed' ? 'Claude account connected.' : 'Claude sign-in did not complete. Try again.');
      }
    }
    return snapshot;
  }).catch(error => {
    if (board !== boardId()) return;
    feedback.textContent = error.message;
    lambdaLogin.hidden = error.status !== 401;
  }).finally(() => { checking = undefined; schedule(); });
  return checking;
}

async function change(data, message) {
  if (busy || active) return;
  busy = true;
  controls.disabled = true;
  const previous = snapshot;
  feedback.textContent = '';
  try {
    await accountsRequest(data);
    if (checking) await checking;
    await refreshAccounts();
    feedback.textContent = message;
  } catch (error) {
    feedback.textContent = error.message;
    if (previous) draw(previous.legacy, previous.scoped);
  } finally {
    busy = false;
    controls.disabled = false;
  }
}

function resetLink() {
  screen = '';
  link.hidden = true;
  link.removeAttribute('href');
  returnForm.hidden = true;
  returnForm.reset();
  returnFeedback.textContent = '';
}

function finish(message) {
  active = undefined;
  controls.disabled = false;
  resetLink();
  login.clear();
  panel.hidden = true;
  feedback.textContent = message;
}

const login = terminalConnection($('account-terminal'), $('account-terminal-status'), {
  idle: '',
  onOutput(chunk) {
    if (!active || !link.hidden) return;
    screen = (screen + chunk).slice(-16000);
    const plain = screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*?(?:\x07|\x1b\\)/g, '');
    const printed = [...plain.matchAll(/https:\/\/[^\s\x1b]+(?=\s)/g)].map(match => match[0]);
    const hyperlinks = [...screen.matchAll(/\x1b\]8;[^;]*;(https:\/\/[^\x07\x1b]+)(?:\x07|\x1b\\)/g)].map(match => match[1]);
    for (const candidate of [...printed, ...hyperlinks]) {
      try {
        const url = new URL(candidate);
        if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash
            || !providers[active.provider].hosts.includes(url.hostname)) continue;
        if (!(url.pathname.endsWith('/oauth/authorize') || active.provider === 'claude' && url.pathname === '/authorize')
            || !url.searchParams.has('state') || !url.searchParams.has('code_challenge')) continue;
        if (['access_token', 'refresh_token', 'id_token', 'token'].some(key => url.searchParams.has(key))) continue;
        if (url.searchParams.has('code') && url.searchParams.get('code') !== 'true') continue;
        link.href = url.href;
        link.hidden = false;
        returnForm.hidden = active.provider !== 'codex';
        break;
      } catch {}
    }
  },
  async onExit() {
    const attempt = active;
    if (!attempt) return;
    if (attempt.session) {
      attempt.waiting = true;
      $('account-login-instructions').textContent = 'Verifying your Claude account…';
    }
    const status = await refreshAccounts();
    if (attempt !== active || attempt.session) return;
    if (status?.legacy[attempt.provider] === 'connected') {
      finish(providers[attempt.provider].name + ' connected.');
    } else resetLink();
  },
});

async function openLogin(provider, scopedAction) {
  if (busy || active) return;
  const attempt = { provider };
  active = attempt;
  controls.disabled = true;
  resetLink();
  feedback.textContent = '';
  $('account-login-title').textContent = 'Sign in to ' + providers[provider].name;
  $('account-login-instructions').textContent = provider === 'codex'
    ? 'Open the ChatGPT link to sign in. If the return page cannot load, paste its full address below.'
    : 'Open the Claude link to sign in. Paste the authorization code into the sign-in terminal when Claude asks for one.';
  panel.hidden = false;
  try {
    if (scopedAction) {
      const result = await accountsRequest(scopedAction);
      if (active !== attempt) {
        await terminalRequest('/sessions/' + result.session + '/close', {}, undefined,
          '/superintellegence/api/board-workers/native').catch(() => {});
        return;
      }
      attempt.session = result.session;
      login.attachLogin(provider, providers[provider].name, result.session);
    } else login.signIn(provider, providers[provider].name);
  } catch (error) {
    if (active === attempt) finish(error.message);
  }
}

returnForm.addEventListener('submit', async event => {
  event.preventDefault();
  const attempt = active;
  const input = returnForm.elements.returnUrl;
  const submit = event.submitter || returnForm.querySelector('[type="submit"]');
  const url = input.value.trim();
  input.value = '';
  returnFeedback.textContent = 'Finishing sign-in on the driver…';
  submit.disabled = true;
  try { await login.finishCodexLogin(url); }
  catch (error) { if (attempt === active) returnFeedback.textContent = error.message; }
  finally { submit.disabled = false; }
});

function closeLogin() {
  if (!active) return;
  login.closeRemote();
  finish('');
}

addChat.addEventListener('click', () => openLogin('codex'));
addClaude.addEventListener('click', () => openLogin('claude', { action: 'add' }));
automatic.addEventListener('change', () => {
  if (snapshot) saveBindings(snapshot.scoped.bound);
});
$('cancel-account-login').addEventListener('click', closeLogin);
$('multiagent-settings').addEventListener('close', closeLogin);
$('multiagent-settings').addEventListener('cancel', event => {
  if ($('account-terminal').contains(document.activeElement)) event.preventDefault();
});
