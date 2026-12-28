import { localRequestsPerAccount, practiceDefaults, routingDefaults } from './multiagent-defaults.mjs';
import { refreshAccounts } from './local-accounts.mjs';
import { refreshPlugins } from './multiagent-plugins.mjs';
import { workerRequest } from './worker-api.mjs';

const $ = key => document.getElementById(key);
const settings = $('multiagent-settings');
const tabs = [...settings.querySelectorAll('[role="tab"]')];
const routingForm = $('routing-form');
const practiceForm = $('practice-form');
const practiceList = $('practice-list');
const practiceFeedback = $('practice-feedback');
const routingKey = 'lambda.board.multiagent.routing';
const practicesKey = 'lambda.board.multiagent.practices';
const practicesMigratedKey = practicesKey + '.shared';
const providers = { codex: 'Codex', either: 'Either', claude: 'Claude Code' };
const tasks = {
  implementation: 'Implementation', debugging: 'Debugging', verification: 'Verification',
  design: 'UI design', computer_use: 'Computer use', planning: 'Planning', research: 'Codebase research',
  review: 'Review', general: 'General'
};
const runDefaults = {
  prefer: { label: 'Shared tasks start with', options: { codex: providers.codex, claude: providers.claude } },
  access: { label: 'Permissions', options: { full: 'Auto / Full', yolo: 'Dangerously allow / YOLO', write: 'Workspace write', read: 'Read only' } },
  codex_model: { label: 'Default Codex model', text: true },
  claude_model: { label: 'Default Claude model', text: true },
  reasoning_effort: { label: 'Default effort', options: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high (xhigh)', max: 'Maximum' } },
  codex_speed: { label: 'Codex speed', options: { normal: 'Normal', fast: 'Fast', ultrafast: 'Ultrafast' } },
  depth: { label: 'Maximum depth', max: 5 },
  budget: { label: 'Worker budget (soft target)', max: 1000000 }
};
const drafts = new Map();
let activePractice;
let practices;
let practiceBusy = false;
let practicesConnected = false;
let initialized = false;
let routingDirty = false;

function read(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

function write(key, data, feedback, message) {
  try { localStorage.setItem(key, JSON.stringify(data)); }
  catch {
    feedback.textContent = 'Browser storage is unavailable.';
    return false;
  }
  feedback.textContent = message;
  return true;
}

function showTab(selected) {
  const accounts = selected.id === 'accounts-tab';
  const plugins = selected.id === 'plugins-tab';
  $('settings-storage').hidden = accounts || plugins;
  for (const tab of tabs) {
    const active = selected === tab;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !active;
  }
  if (accounts) refreshAccounts();
  if (plugins) refreshPlugins();
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => showTab(tab));
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const step = event.key === 'ArrowRight' ? 1 : -1;
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) : tabs[(index + step + tabs.length) % tabs.length];
    showTab(next);
    next.focus();
  });
});

function inputField(name, label, value, { options, max, text }) {
  const field = document.createElement('label');
  const caption = document.createElement('span');
  caption.id = 'routing-label-' + name;
  caption.textContent = label;
  const input = document.createElement(options ? 'select' : 'input');
  input.name = name;
  input.setAttribute('aria-labelledby', caption.id);
  if (options) {
    for (const [key, text] of Object.entries(options)) input.add(new Option(text, key));
  } else {
    input.type = text ? 'text' : 'number';
    if (text) input.maxLength = 120;
    else { input.min = 1; input.max = max; input.required = true; }
  }
  input.value = value;
  field.append(caption, input);
  return field;
}

function renderDiagram() {
  $('routing-groups').replaceChildren(...Object.entries(providers).map(([provider, name]) => {
    const region = document.createElement('section');
    const label = document.createElement('h3');
    label.textContent = name;
    region.append(label);
    for (const [key, text] of Object.entries(tasks)) {
      if (routingForm.elements[key].value === provider) {
        const task = document.createElement('span');
        task.textContent = text;
        region.append(task);
      }
    }
    return region;
  }));
}

function initRouting() {
  let saved = read(routingKey);
  if (read('lambda.board.defaults-version') !== 'models-20261207') {
    saved = { ...saved, access: 'full', codex_model: routingDefaults.codex_model, claude_model: routingDefaults.claude_model, reasoning_effort: 'xhigh' };
    try {
      localStorage.setItem(routingKey, JSON.stringify(saved));
      localStorage.setItem('lambda.board.defaults-version', JSON.stringify('models-20261207'));
    } catch {}
  }
  for (const [key, label] of Object.entries(tasks)) {
    const value = Object.hasOwn(providers, saved?.routes?.[key]) ? saved.routes[key] : routingDefaults.routes[key];
    $('routing-rules').append(inputField(key, label, value, { options: providers }));
  }
  for (const [key, field] of Object.entries(runDefaults)) {
    const value = saved?.[key];
    const valid = field.options ? Object.hasOwn(field.options, value) : field.text ? typeof value === 'string' && value.trim() : Number.isInteger(value) && value >= 1 && value <= field.max;
    $('routing-defaults').append(inputField(key, field.label, valid ? value : routingDefaults[key], field));
  }
  const concurrency = document.createElement('p');
  concurrency.className = 'quiet';
  concurrency.textContent = `Root chooses the team size. Each account runs up to ${localRequestsPerAccount} requests at a time, with additional workers waiting for a slot.`;
  $('routing-defaults').append(concurrency);
  renderDiagram();
  workerRequest('/settings').then(({ settings: values }) => {
    if (routingDirty || !values) return;
    for (const key of Object.keys(tasks)) if (routingForm.elements[key] && Object.hasOwn(providers, values.routes?.[key])) routingForm.elements[key].value = values.routes[key];
    for (const key of Object.keys(runDefaults)) if (routingForm.elements[key] && values[key] !== undefined) routingForm.elements[key].value = values[key];
    try { localStorage.setItem(routingKey, JSON.stringify(values)); } catch {}
    renderDiagram();
  }).catch(() => {});
}

$('routing-rules').addEventListener('change', renderDiagram);
routingForm.addEventListener('input', () => { routingDirty = true; $('routing-feedback').textContent = ''; });
routingForm.addEventListener('submit', async event => {
  event.preventDefault();
  const form = new FormData(routingForm);
  const routes = Object.fromEntries(Object.keys(tasks).map(key => [key, form.get(key)]));
  const values = Object.entries(runDefaults).map(([key, field]) => [key, field.options || field.text ? form.get(key) : Number(form.get(key))]);
  const data = { routes, ...Object.fromEntries(values), parallel: 0 };
  try {
    $('routing-feedback').textContent = 'Saving…';
    await workerRequest('/settings', { data });
    write(routingKey, data, $('routing-feedback'), 'Defaults saved on the driver.');
    routingDirty = false;
  } catch (error) { $('routing-feedback').textContent = error.message; }
});

function selectPractice(key) {
  activePractice = key;
  const practice = practices.find(item => item.id === key);
  const draft = drafts.get(key);
  const creating = !practice;
  for (const row of practiceList.querySelectorAll('button')) row.setAttribute('aria-pressed', String(row.dataset.practice === key));
  $('practice-name').textContent = practice?.title ?? 'New practice';
  $('practice-title-field').hidden = !creating;
  practiceForm.elements.title.required = creating;
  practiceForm.elements.title.value = draft?.title ?? practice?.title ?? '';
  practiceForm.elements.text.value = draft?.text ?? practice?.text ?? '';
  practiceFeedback.textContent = '';
  practiceForm.hidden = false;
}

function updatePracticeControls() {
  const disabled = practiceBusy || !practicesConnected;
  $('add-practice').disabled = disabled;
  practiceForm.querySelector('[type="submit"]').disabled = disabled;
  for (const toggle of practiceList.querySelectorAll('input[type="checkbox"]')) toggle.disabled = disabled;
}

async function refreshPractices() {
  if (practiceBusy) return;
  practiceBusy = true;
  updatePracticeControls();
  try {
    let { practices: shared } = await workerRequest('/settings');
    if (!Array.isArray(shared)) throw new Error('Shared practices are unavailable.');
    const legacy = read(practicesKey);
    if (!read(practicesMigratedKey) && Array.isArray(legacy) && legacy.length) {
      ({ practices: shared } = await workerRequest('/settings', {
        data: { operation: 'import_practices', entries: legacy }
      }));
      try { localStorage.setItem(practicesMigratedKey, 'true'); } catch {}
    }
    practices = shared;
    practicesConnected = true;
    renderPractices();
    selectPractice(activePractice === null || practices.some(item => item.id === activePractice)
      ? activePractice : practices[0].id);
  } catch (error) {
    practicesConnected = false;
    practiceFeedback.textContent = error.message;
  } finally {
    practiceBusy = false;
    updatePracticeControls();
  }
}

function renderPractices() {
  practiceList.replaceChildren(...practices.map(practice => {
    const row = document.createElement('div');
    row.className = 'practice-row';
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.practice = practice.id;
    button.textContent = practice.title;
    button.setAttribute('aria-pressed', String(practice.id === activePractice));
    const toggle = document.createElement('input');
    toggle.className = 'practice-switch';
    toggle.type = 'checkbox';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', 'Enable ' + practice.title);
    toggle.checked = practice.enabled;
    toggle.addEventListener('change', async () => {
      practiceBusy = true;
      updatePracticeControls();
      try {
        const { practice: saved } = await workerRequest('/settings', {
          data: { operation: 'update_practice', id: practice.id, enabled: toggle.checked }
        });
        practices = practices.map(item => item.id === saved.id ? saved : item);
        renderPractices();
        practiceFeedback.textContent = saved.title + (saved.enabled ? ' enabled.' : ' disabled.');
      } catch (error) {
        toggle.checked = practice.enabled;
        practiceFeedback.textContent = error.message;
      } finally {
        practiceBusy = false;
        updatePracticeControls();
      }
    });
    row.append(button, toggle);
    return row;
  }));
}

practiceList.addEventListener('click', event => {
  const button = event.target.closest('[data-practice]');
  if (button) selectPractice(button.dataset.practice);
});
$('add-practice').addEventListener('click', () => {
  selectPractice(null);
  practiceForm.elements.title.focus();
});
practiceForm.addEventListener('input', () => {
  drafts.set(activePractice, { title: practiceForm.elements.title.value, text: practiceForm.elements.text.value });
  practiceFeedback.textContent = '';
});
practiceForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!practicesConnected || practiceBusy) return;
  const text = practiceForm.elements.text.value.trim();
  const title = practiceForm.elements.title.value.trim();
  if (!text || !title) {
    practiceFeedback.textContent = 'Enter a name and guidance.';
    (title ? practiceForm.elements.text : practiceForm.elements.title).focus();
    return;
  }
  const key = activePractice;
  const creating = key === null;
  practiceBusy = true;
  updatePracticeControls();
  try {
    const data = creating ? { operation: 'create_practice', title, text }
      : { operation: 'update_practice', id: key, text };
    const { practice: saved } = await workerRequest('/settings', { data });
    practices = creating ? [...practices, saved] : practices.map(item => item.id === key ? saved : item);
    drafts.delete(key);
    renderPractices();
    if (activePractice === key) selectPractice(saved.id);
    practiceFeedback.textContent = creating ? 'Practice added.' : 'Practice saved.';
  } catch (error) {
    practiceFeedback.textContent = error.message;
  } finally {
    practiceBusy = false;
    updatePracticeControls();
  }
});

$('open-multiagent-settings').addEventListener('click', () => {
  if (!initialized) {
    initRouting();
    const saved = read(practicesKey);
    const entries = Array.isArray(saved) && saved.length ? saved : practiceDefaults;
    practices = [...entries, ...practiceDefaults.filter(item => ['manager_task_tracking', 'dot_direct_work'].includes(item.id) && !entries.some(existing => existing.id === item.id))];
    renderPractices();
    selectPractice(practices[0].id);
    initialized = true;
  }
  settings.showModal();
  refreshPractices();
  if ($('accounts-tab').getAttribute('aria-selected') === 'true') refreshAccounts();
  if ($('plugins-tab').getAttribute('aria-selected') === 'true') refreshPlugins();
});

if (new URLSearchParams(location.search).get('settings') === 'plugins') {
  $('open-multiagent-settings').click();
  showTab($('plugins-tab'));
}
