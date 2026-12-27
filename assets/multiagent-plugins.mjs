import { terminalRequest } from './terminal-connection.mjs';

const $ = id => document.getElementById(id);
const feedback = $('plugin-feedback');
const signIn = $('plugin-login');
const custom = $('custom-plugin-form');
const customButton = $('add-custom-plugin');
const pair = $('plugin-pair-instructions');
const token = $('plugin-pair-token');
const awsLink = $('aws-plugin-signin-link');
const awsCode = $('aws-plugin-code-form');
const base = '/superintellegence/api/board-plugins';
let refreshing;

function request(path, data) { return terminalRequest(path, data, undefined, base); }

function message(error) {
  feedback.textContent = error.status === 401 ? 'Sign in to manage shared plugins.' : error.message;
  signIn.hidden = error.status !== 401;
}

function button(label, fn) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'button secondary';
  element.textContent = label;
  element.addEventListener('click', () => perform(element, fn));
  return element;
}

async function perform(element, fn) {
  if (element) element.disabled = true;
  signIn.hidden = true;
  feedback.textContent = '';
  try { await fn(); }
  catch (error) { message(error); }
  finally { if (element) element.disabled = false; }
}

function row(title, detail, actions) {
  const div = document.createElement('div');
  div.className = 'plugin-row';
  const copy = document.createElement('div');
  copy.className = 'plugin-row-text';
  const name = document.createElement('strong');
  name.textContent = title;
  const text = document.createElement('p');
  text.textContent = detail;
  copy.append(name, text);
  div.append(copy, ...actions);
  return div;
}

async function connect(data) {
  let result;
  try { result = await request('/connect', data); }
  finally { await refreshPlugins(); }
  if (result.awsCode && result.authorize) {
    awsLink.href = result.authorize;
    $('aws-plugin-login').hidden = false;
    awsLink.focus();
  } else if (result.authorize) {
    location.assign(result.authorize);
  } else feedback.textContent = result.plugin.name + ' connected.';
}

const stateLabels = {
  new: 'Ready to connect', authorization: 'Authorization needed', unavailable: 'Connection failed'
};

export function refreshPlugins() {
  if (refreshing) return refreshing;
  const fromCallback = new URLSearchParams(location.search).get('connection');
  refreshing = request('/registry').then(data => {
    signIn.hidden = true;
    $('plugin-list').replaceChildren(...data.plugins.map(plugin => {
      const count = plugin.toolCount + (plugin.toolCount === 1 ? ' tool' : ' tools');
      const status = !plugin.enabled ? 'Disabled' : plugin.status === 'connected' ? 'Connected · ' + count : stateLabels[plugin.status];
      return row(plugin.name, plugin.host + ' · ' + status, [
        button(plugin.status === 'connected' ? 'Reconnect' : 'Connect', () => connect({ id: plugin.id })),
        button(plugin.enabled ? 'Disable' : 'Enable', async () => {
          await request('/plugin', { id: plugin.id, enabled: !plugin.enabled });
          await refreshPlugins();
        }),
        button('Remove', async () => {
          if (!window.confirm('Remove ' + plugin.name + ' for all agents?')) return;
          await request('/plugin', { id: plugin.id, remove: true });
          await refreshPlugins();
        })
      ]);
    }));
    $('plugin-drivers-list').replaceChildren(...data.drivers.map(driver => row(driver.name, 'Enrolled', [
      button('Revoke', async () => {
        if (!window.confirm('Revoke plugin access for ' + driver.name + '?')) return;
        await request('/revoke', { id: driver.id });
        await refreshPlugins();
      })
    ])));
    if (fromCallback) {
      feedback.textContent = fromCallback === 'connected' ? 'Connection authorized.' : 'Authorization did not finish. Try connecting again.';
      const url = new URL(location.href);
      url.searchParams.delete('connection');
      history.replaceState(null, '', url);
    }
  }).catch(message).finally(() => { refreshing = undefined; });
  return refreshing;
}

$('connect-aws-plugin').addEventListener('click', event => perform(event.currentTarget, () => connect({ kind: 'aws' })));
awsCode.addEventListener('submit', event => {
  event.preventDefault();
  const code = awsCode.elements.code.value.trim();
  awsCode.reset();
  perform(event.submitter, async () => {
    await request('/aws-code', { code });
    $('aws-plugin-login').hidden = true;
    awsLink.removeAttribute('href');
    await refreshPlugins();
    feedback.textContent = 'AWS connected.';
  });
});
customButton.addEventListener('click', () => {
  custom.hidden = !custom.hidden;
  customButton.setAttribute('aria-expanded', String(!custom.hidden));
  if (!custom.hidden) custom.elements.source.focus();
});
custom.addEventListener('submit', event => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(custom));
  custom.reset();
  perform(event.submitter, () => connect(data));
});
$('plugin-driver-form').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  perform(event.submitter, async () => {
    const driver = await request('/drivers', { name: form.elements.name.value });
    form.reset();
    token.value = driver.token;
    pair.hidden = false;
    await refreshPlugins();
  });
});
$('copy-plugin-pair-token').addEventListener('click', event => perform(event.currentTarget, async () => {
  await navigator.clipboard.writeText(token.value);
  token.value = '';
  pair.hidden = true;
  feedback.textContent = 'Driver token copied.';
}));
$('multiagent-settings').addEventListener('close', () => {
  token.value = '';
  pair.hidden = true;
  custom.reset();
  awsCode.reset();
});
