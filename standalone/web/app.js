const element = id => document.getElementById(id);
const labels = { chatgpt: 'ChatGPT', claude: 'Claude' };
const conversations = { chatgpt: [], claude: [] };
const fragment = new URLSearchParams(location.hash.slice(1));
const launchedSession = fragment.get('session');
if (launchedSession) {
  sessionStorage.setItem('agiconnector-session', launchedSession);
  history.replaceState(null, '', location.pathname);
}
const session = sessionStorage.getItem('agiconnector-session');
let accounts = {};
let provider = 'chatgpt';
let pending;
let changing = false;
let poll;
let refreshIndex = 0;

function feedback(message = '') {
  element('feedback').textContent = message;
  element('feedback').hidden = !message;
}

async function api(path, body) {
  const headers = { 'X-Connector-Session': session || '' };
  const options = { headers };
  if (body !== undefined) {
    options.method = 'POST';
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch('/api/' + path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function renderAccounts() {
  const chatgpt = accounts.chatgpt?.state;
  const claude = accounts.claude?.state;
  const states = { missing: 'Install needed', connected: 'Connected', connecting: 'Signing in…', disconnected: 'Disconnected' };
  for (const name of Object.keys(labels)) {
    const status = element(name + '-status');
    status.textContent = states[accounts[name]?.state] ?? 'Unavailable';
    status.dataset.state = accounts[name]?.state ?? '';
  }
  const codexAction = element('chatgpt-action');
  codexAction.hidden = !chatgpt || chatgpt === 'missing';
  codexAction.textContent = chatgpt === 'connected' ? 'Disconnect' : chatgpt === 'connecting' ? 'Cancel sign-in' : 'Connect ChatGPT';
  codexAction.disabled = changing || pending?.provider === 'chatgpt';
  element('chatgpt-help').textContent = accounts.chatgpt?.message ||
    (chatgpt === 'connecting' ? 'Finish signing in in the browser tab opened by Codex.' : 'Sign in through Codex on this computer.');
  element('install-codex').hidden = chatgpt !== 'missing';
  const signInLink = element('chatgpt-login');
  const url = accounts.chatgpt?.url;
  if (url) signInLink.href = url;
  else signInLink.removeAttribute('href');
  signInLink.hidden = !url;
  element('claude-form').hidden = claude !== 'disconnected';
  element('claude-form').querySelector('button').disabled = changing || pending?.provider === 'claude';
  element('claude-disconnect').hidden = claude !== 'connected';
  element('claude-disconnect').disabled = changing || pending?.provider === 'claude';
  element('claude-help').textContent = accounts.claude?.model || 'Connect a Claude Console API key.';

  const select = element('provider');
  const available = Object.keys(labels).filter(name => accounts[name]?.state === 'connected');
  if (available.length && !available.includes(provider)) provider = available[0];
  for (const option of select.options) option.disabled = !available.includes(option.value);
  select.value = provider;
  select.disabled = !available.length || Boolean(pending);
}

function renderConversation() {
  const messages = pending?.provider === provider
    ? [...conversations[provider], pending.message] : conversations[provider];
  element('empty').hidden = messages.length > 0;
  const connected = accounts[provider]?.state === 'connected';
  element('empty-help').textContent = connected
    ? 'Send your first message to ' + labels[provider] + '.' : 'Connect an account to send your first message.';
  element('new-chat').disabled = !messages.length || Boolean(pending);
  element('prompt').disabled = !connected || Boolean(pending);
  element('send').disabled = !connected || Boolean(pending);
  element('send').textContent = pending ? 'Sending…' : 'Send';
  const list = element('messages');
  list.replaceChildren(...messages.map(({ role, content }) => {
    const row = document.createElement('li');
    row.className = 'message ' + role;
    const label = document.createElement('span');
    label.className = 'message-label';
    label.textContent = role === 'user' ? 'You' : labels[provider];
    const text = document.createElement('p');
    text.textContent = content;
    row.append(label, text);
    return row;
  }));
  element('chat-body').scrollTop = element('chat-body').scrollHeight;
}

function render() {
  renderAccounts();
  renderConversation();
}

async function refresh() {
  clearTimeout(poll);
  const index = ++refreshIndex;
  try {
    const next = await api('accounts');
    if (index !== refreshIndex) return;
    accounts = next;
    render();
    if (accounts.chatgpt.state === 'connecting') poll = setTimeout(refresh, 1200);
  } catch (error) {
    if (index === refreshIndex) feedback(error.message);
  }
}

async function change(path, payload = {}) {
  changing = true;
  feedback();
  render();
  try {
    await api(path, payload);
    if (path.startsWith('disconnect/')) conversations[path.split('/')[1]] = [];
    await refresh();
  } catch (error) {
    feedback(error.message);
  } finally {
    changing = false;
    render();
  }
}

element('chatgpt-action').addEventListener('click', () => {
  const action = accounts.chatgpt?.state === 'disconnected' ? 'connect' : 'disconnect';
  change(action + '/chatgpt');
});
element('claude-form').addEventListener('submit', event => {
  event.preventDefault();
  const field = element('claude-key');
  const key = field.value.trim();
  field.value = '';
  change('connect/claude', { key });
});
element('claude-disconnect').addEventListener('click', () => change('disconnect/claude'));
element('provider').addEventListener('change', event => {
  provider = event.target.value;
  feedback();
  renderConversation();
});
element('new-chat').addEventListener('click', () => {
  conversations[provider] = [];
  element('prompt').value = '';
  feedback();
  renderConversation();
  element('prompt').focus();
});
element('composer').addEventListener('submit', async event => {
  event.preventDefault();
  if (pending || accounts[provider]?.state !== 'connected') return;
  const field = element('prompt');
  const content = field.value.trim();
  if (!content) return;
  const target = provider;
  const history = conversations[target];
  const message = { role: 'user', content };
  const context = [...history.slice(-24), message];
  while (context.length > 1 && context.reduce((length, turn) => length + turn.content.length, 0) > 30000) {
    context.splice(0, 2);
  }
  pending = { provider: target, message };
  field.value = '';
  feedback('Waiting for ' + labels[target] + '…');
  render();
  try {
    const { answer } = await api('chat', { provider: target, messages: context });
    history.push(message, { role: 'assistant', content: answer });
    feedback();
  } catch (error) {
    field.value = content;
    feedback(error.message);
    await refresh();
  } finally {
    pending = undefined;
    render();
    field.focus();
  }
});

if (session) {
  refresh();
} else {
  render();
  feedback('Open the launch URL printed in your terminal.');
}
