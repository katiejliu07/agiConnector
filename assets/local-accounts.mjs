const field = id => document.getElementById(id);
const controls = field('account-controls');
const dialog = field('multiagent-settings');
const panel = field('account-login');
const form = field('local-account-key-form');
const link = field('account-login-url');
const feedback = field('accounts-feedback');
const labels = { chatgpt: 'ChatGPT', claude: 'Claude' };
let check;
let working = false;
let polling;

async function request(path, body) {
  const write = body !== undefined;
  const response = await fetch('/api/' + path, write ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : {});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function closePanel() {
  panel.hidden = true;
  link.hidden = true;
  link.removeAttribute('href');
  form.reset();
  form.hidden = true;
}

function render(accounts) {
  const list = field('account-list');
  list.replaceChildren();
  for (const [id, name] of Object.entries(labels)) {
    const account = accounts[id];
    const row = document.createElement('div');
    row.className = 'account-card';
    const title = document.createElement('h3');
    title.textContent = name;
    const state = document.createElement('span');
    state.textContent = { connected: 'Connected', connecting: 'Signing in…', disconnected: 'Signed out', missing: 'Install Codex CLI' }[account.state];
    const actions = document.createElement('div');
    if (account.state === 'connected' || account.state === 'connecting') {
      const disconnect = document.createElement('button');
      disconnect.type = 'button';
      disconnect.className = 'button secondary';
      disconnect.textContent = account.state === 'connecting' ? 'Cancel sign-in' : 'Disconnect';
      disconnect.addEventListener('click', () => change('disconnect/' + id, {}));
      actions.append(disconnect);
    }
    row.append(title, state, actions);
    list.append(row);
    field(id === 'chatgpt' ? 'add-chatgpt-account' : 'add-claude-account').disabled =
      account.state === 'connected' || account.state === 'connecting';
  }
  const chat = accounts.chatgpt;
  if (chat.state === 'connecting') {
    if (chat.url) link.href = chat.url;
    link.hidden = !chat.url;
    if (dialog.open) polling = setTimeout(refreshAccounts, 1000);
  } else {
    if (!panel.hidden && form.hidden && chat.state === 'connected') closePanel();
    if (chat.message && !working) feedback.textContent = chat.message;
  }
}

export function refreshAccounts() {
  clearTimeout(polling);
  if (!check) {
    check = request('accounts').then(render, error => {
      feedback.textContent = error.message;
    }).finally(() => { check = undefined; });
  }
  return check;
}

async function change(path, data) {
  if (working) return;
  working = controls.disabled = true;
  feedback.textContent = '';
  try {
    await request(path, data);
    if (check) await check;
    if (path !== 'connect/chatgpt') closePanel();
    await refreshAccounts();
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    working = controls.disabled = false;
  }
}

field('add-chatgpt-account').addEventListener('click', () => {
  closePanel();
  link.textContent = 'Open sign-in page';
  field('account-login-title').textContent = 'Connect ChatGPT';
  field('account-login-instructions').textContent = 'Finish sign-in in the browser opened by Codex on this computer.';
  panel.hidden = false;
  change('connect/chatgpt', {});
});

field('add-claude-account').addEventListener('click', () => {
  closePanel();
  field('account-login-title').textContent = 'Connect Claude';
  field('account-login-instructions').textContent = 'Enter your Claude Console API key.';
  link.href = 'https://platform.claude.com/settings/keys';
  link.textContent = 'Get a Claude Console API key';
  link.hidden = form.hidden = panel.hidden = false;
  form.elements.key.focus();
});

form.addEventListener('submit', event => {
  event.preventDefault();
  const key = form.elements.key.value.trim();
  form.reset();
  change('connect/claude', { key });
});
field('cancel-account-login').addEventListener('click', closePanel);
dialog.addEventListener('close', () => { clearTimeout(polling); closePanel(); });
