import { showDriverTerminal } from './terminal.mjs';
import { terminalConnection, terminalRequest } from './terminal-connection.mjs';

const field = id => document.getElementById(id);
const controls = field('account-controls');
const dialog = field('multiagent-settings');
const panel = field('account-login');
const form = field('local-account-key-form');
const link = field('account-login-url');
const feedback = field('accounts-feedback');
const claudeCodeTerminal = field('account-terminal');
const claudeCodeStatus = field('claude-code-status');
const claudeCodeAction = field('claude-code-connection');
const openClaudeCode = field('open-claude-code');
const claudeCodeDisconnects = new Set();
const claudeCodeHosts = new Set(['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com']);
const labels = { chatgpt: 'ChatGPT', claude: 'Claude' };
export const profileLabel = profile => profile.name === labels[profile.provider]
  ? profile.name : labels[profile.provider] + ' · ' + profile.name;
let checking;
let checkingClaudeCode;
let accountBoard;
let claudeCodeState;
let working = false;
let polling;
let selected;
let claudeCodeOutput = '';

const claudeCodeLogin = terminalConnection(claudeCodeTerminal, field('account-terminal-status'), {
  idle: '',
  onOutput(chunk) {
    if (!selected?.claudeCode || !link.hidden) return;
    claudeCodeOutput = (claudeCodeOutput + chunk).slice(-16000);
    const plain = claudeCodeOutput.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
    for (const [candidate] of plain.matchAll(/https:\/\/[^\s\x1b<>"'\x07]+(?=[\s\x1b\x07])/g)) {
      try {
        const url = new URL(candidate);
        if (!claudeCodeHosts.has(url.hostname) || url.port || url.username || url.password || url.hash ||
            !(url.pathname === '/authorize' || url.pathname.endsWith('/oauth/authorize')) ||
            !url.searchParams.has('state') || !url.searchParams.has('code_challenge') ||
            ['access_token', 'refresh_token', 'id_token', 'token'].some(key => url.searchParams.has(key)) ||
            (url.searchParams.has('code') && url.searchParams.get('code') !== 'true')) continue;
        link.href = url.href;
        link.hidden = false;
        break;
      } catch {}
    }
  },
  async onExit({ exitCode }) {
    if (!selected?.claudeCode) return;
    const board = accountBoard;
    closePanel();
    feedback.textContent = exitCode === 0 ? 'Claude Code sign-in completed.' : 'Claude Code sign-in did not complete. Try again.';
    await checkingClaudeCode?.promise;
    if (accountBoard === board) await refreshClaudeCode();
  },
});

function cancelClaudeCodeCheck() {
  checkingClaudeCode?.controller.abort();
  checkingClaudeCode = undefined;
}

function renderClaudeCode(state) {
  claudeCodeState = state;
  const disconnecting = claudeCodeDisconnects.has(accountBoard);
  claudeCodeStatus.textContent = disconnecting ? 'Disconnecting…' : ({
    connected: 'Signed in', disconnected: 'Signed out', missing: 'Install Claude Code CLI',
    unsupported: 'Update Claude Code CLI for Board profiles', unavailable: 'Could not check sign-in',
  }[state] || '');
  claudeCodeAction.textContent = state === 'connected' ? 'Disconnect' : 'Sign in with Claude';
  claudeCodeAction.disabled = !accountBoard || !state || disconnecting;
  openClaudeCode.disabled = !accountBoard || disconnecting;
}

export function setAccountsBoard(board) {
  if (accountBoard === board) return;
  if (selected?.claudeCode) closePanel();
  cancelClaudeCodeCheck();
  accountBoard = board;
  renderClaudeCode(undefined);
  feedback.textContent = '';
  if (dialog.open && !field('accounts-panel').hidden) void refreshClaudeCode();
}

function refreshClaudeCode() {
  if (!accountBoard || claudeCodeDisconnects.has(accountBoard)) return;
  if (checkingClaudeCode) return checkingClaudeCode.promise;
  const check = { controller: new AbortController() };
  checkingClaudeCode = check;
  check.promise = loadClaudeCodeStatus(accountBoard, check.controller.signal).then(({ state }) => {
    if (checkingClaudeCode === check) renderClaudeCode(state);
  }, () => {
    if (checkingClaudeCode === check) renderClaudeCode('unavailable');
  }).finally(() => { if (checkingClaudeCode === check) checkingClaudeCode = undefined; });
  return check.promise;
}

export function loadClaudeCodeStatus(board, signal) {
  return terminalRequest('/accounts/claude-code?board=' + encodeURIComponent(board), undefined, signal);
}

async function disconnectClaudeCode() {
  const board = accountBoard;
  closePanel();
  cancelClaudeCodeCheck();
  claudeCodeDisconnects.add(board);
  renderClaudeCode(claudeCodeState);
  feedback.textContent = '';
  try {
    const { state } = await terminalRequest('/accounts/claude-code/disconnect', { board });
    if (accountBoard === board) {
      renderClaudeCode(state);
      feedback.textContent = 'Claude Code disconnected from this Board.';
    }
  } catch (error) {
    if (accountBoard === board) feedback.textContent = error.message;
  } finally {
    claudeCodeDisconnects.delete(board);
    if (accountBoard === board) {
      renderClaudeCode(claudeCodeState);
      void refreshClaudeCode();
    }
  }
}

async function request(path, body) {
  const response = await fetch('/api/' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

export async function loadProfiles() {
  return (await request('profiles')).profiles;
}

function closePanel() {
  if (selected?.claudeCode) void claudeCodeLogin.closeRemote();
  selected = undefined;
  panel.hidden = form.hidden = link.hidden = claudeCodeTerminal.hidden = true;
  link.removeAttribute('href');
  form.reset();
  claudeCodeOutput = '';
}

function action(label, handler) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button secondary';
  button.textContent = label;
  button.addEventListener('click', handler);
  return button;
}

function render(profiles) {
  field('add-chatgpt-account').disabled = profiles.some(profile => profile.id === 'chatgpt' && profile.state === 'missing');
  const list = field('account-list');
  list.replaceChildren();
  for (const profile of profiles) {
    const row = document.createElement('div');
    row.className = 'account-card';
    const title = document.createElement('h3');
    title.textContent = profile.id === 'claude' ? 'Claude API' : profileLabel(profile);
    const state = document.createElement('span');
    state.textContent = { connected: 'Connected', connecting: 'Signing in…', disconnected: 'Signed out', missing: 'Install Codex CLI' }[profile.state];
    const actions = document.createElement('div');
    if (['connected', 'connecting'].includes(profile.state)) {
      if (profile.state === 'connecting' && profile.url) actions.append(action('Continue sign-in', () => {
        showChatgptLogin(profile.id);
        link.href = profile.url;
        link.hidden = false;
        link.focus();
      }));
      actions.append(action(profile.state === 'connected' ? 'Disconnect' : 'Cancel sign-in', () =>
        change(async () => { await request('profiles/' + profile.id + '/disconnect', {}); closePanel(); })));
    } else if (profile.state !== 'missing') {
      actions.append(action('Connect', () => open(profile.provider, profile)));
    }
    actions.append(action('Rename', () => open(profile.provider, profile, true)));
    row.append(title, state, actions);
    list.append(row);
  }
  const active = profiles.find(profile => profile.id === selected?.id);
  if (selected?.waiting && active?.state === 'connecting') {
    if (active.url) link.href = active.url;
    link.hidden = !active.url;
  } else if (selected?.waiting && active) {
    feedback.textContent = active.state === 'connected' ? profileLabel(active) + ' connected.' : active.message || 'Sign-in did not finish.';
    closePanel();
  }
  if (dialog.open && profiles.some(profile => profile.state === 'connecting')) {
    polling = setTimeout(() => refreshAccounts({ checkClaudeCode: false }), 1000);
  }
}

export function refreshAccounts({ checkClaudeCode = true } = {}) {
  clearTimeout(polling);
  if (checkClaudeCode) void refreshClaudeCode();
  checking ??= loadProfiles().then(render, error => {
    feedback.textContent = error.message;
  }).finally(() => { checking = undefined; });
  return checking;
}

async function change(operation) {
  if (working) return;
  controls.disabled = working = true;
  const submit = field('local-account-submit');
  submit.disabled = true;
  feedback.textContent = '';
  try {
    await operation();
    if (checking) await checking;
    await refreshAccounts();
  } catch (error) {
    if (checking) await checking;
    await refreshAccounts();
    feedback.textContent = error.message;
  } finally {
    controls.disabled = working = submit.disabled = false;
  }
}

async function connect(id, provider, key) {
  await request('profiles/' + id + '/connect', provider === 'claude' ? { key } : {});
  if (!selected) return;
  if (provider === 'chatgpt') showChatgptLogin(id);
  else closePanel();
}

function showChatgptLogin(id) {
  selected = { id, waiting: true };
  panel.hidden = false;
  field('account-login-title').textContent = 'Connect ChatGPT';
  field('account-login-instructions').textContent = 'Finish sign-in in the browser opened by Codex. Choose the ChatGPT account for this profile.';
  link.textContent = 'Open sign-in page';
  form.hidden = true;
}

function open(provider, profile, rename = false) {
  if (working) return;
  closePanel();
  const create = !profile;
  selected = { id: profile?.id, provider, rename };
  panel.hidden = false;
  const label = provider === 'claude' ? 'Claude API account' : labels[provider];
  field('account-login-title').textContent = rename ? 'Rename account' : (create ? 'Add ' : 'Connect ') + label;
  field('account-login-instructions').textContent = !rename && provider === 'claude'
    ? 'Enter a Claude Console API key for Talk and team workers.' : '';
  field('local-account-name-field').hidden = !create && !rename;
  field('local-account-key-field').hidden = rename || provider !== 'claude';
  form.elements.accountName.required = create || rename;
  form.elements.accountName.value = profile?.name || '';
  form.elements.key.required = !rename && provider === 'claude';
  field('local-account-submit').textContent = rename ? 'Save name' : 'Connect account';
  if (!rename && provider === 'claude') {
    link.href = 'https://platform.claude.com/settings/keys';
    link.textContent = 'Get a Claude Console API key';
    link.hidden = false;
  }
  if (!create && provider === 'chatgpt' && !rename) {
    change(() => connect(profile.id, provider));
  } else {
    form.hidden = false;
    (create || rename ? form.elements.accountName : form.elements.key).focus();
  }
}

for (const provider of Object.keys(labels)) {
  field('add-' + provider + '-account').addEventListener('click', () => open(provider));
}
claudeCodeAction.addEventListener('click', () => {
  if (!accountBoard || working || selected?.claudeCode) return;
  if (claudeCodeState === 'connected') {
    void disconnectClaudeCode();
    return;
  }
  closePanel();
  selected = { claudeCode: true };
  panel.hidden = claudeCodeTerminal.hidden = false;
  feedback.textContent = '';
  field('account-login-title').textContent = 'Sign in with Claude';
  field('account-login-instructions').textContent = 'Complete sign-in for this Board in the browser opened by Claude Code.';
  link.textContent = 'Open Claude sign-in page';
  void claudeCodeLogin.openDriver('claude-code-login', 'Claude Code sign-in', { board: accountBoard });
});
openClaudeCode.addEventListener('click', () => {
  dialog.close();
  field('boards-drawer').close();
  showDriverTerminal('claude-code', 'Claude Code');
});
form.addEventListener('submit', event => {
  event.preventDefault();
  if (!selected) return;
  const { id, provider, rename } = selected;
  const name = form.elements.accountName.value.trim();
  const key = form.elements.key.value.trim();
  form.elements.key.value = '';
  change(async () => {
    if (rename) {
      await request('profiles/' + id + '/rename', { name });
      closePanel();
      return;
    }
    const profileId = id || (await request('profiles', { provider, name })).profile.id;
    if (selected) selected.id = profileId;
    field('local-account-name-field').hidden = true;
    form.elements.accountName.required = false;
    await connect(profileId, provider, key);
  });
});
field('cancel-account-login').addEventListener('click', closePanel);
dialog.addEventListener('close', () => { clearTimeout(polling); closePanel(); });
