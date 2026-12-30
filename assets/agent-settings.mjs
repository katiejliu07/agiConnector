import { routingDefaults } from './multiagent-defaults.mjs';
import { workerPath, workerRequest } from './worker-api.mjs';
import { isManagedWorker } from './worker-tree.mjs';
import { loadClaudeCodeStatus, loadProfiles, profileLabel } from './local-accounts.mjs';
import { codexModels, profileModels } from './local-models.mjs';
import { rootAgentId } from './model.mjs';
import { providerFor } from './terminal-connection.mjs';

const models = {
  codex: codexModels.map(({ id, label }) => [id, label]),
  claude: [['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'], ['claude-haiku-5-5', 'Claude Haiku 5.5']],
  'claude-code': [['sonnet', 'Claude Sonnet'], ['opus', 'Claude Opus'], ['haiku', 'Claude Haiku']],
};
const providerLabels = { codex: 'ChatGPT', claude: 'Claude API', 'claude-code': 'Claude Code' };

export function createAgentSettings({ boardId, onApply, onOpenTerminal, request = workerRequest,
  editable = true, local = false, canOpenTerminal = () => true }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'agent-settings-dialog';
  dialog.setAttribute('aria-labelledby', 'agent-settings-title');
  dialog.innerHTML = `<form class="agent-settings-form">
    <header><div><p class="agent-settings-provider"></p><h2 id="agent-settings-title">Agent settings</h2></div><button type="button" data-close aria-label="Close agent settings">×</button></header>
    <p class="agent-settings-current" aria-live="polite"></p>
    <label class="agent-provider-field" hidden>Provider<select name="provider"></select></label>
    <p class="agent-settings-warning" id="agent-provider-warning" aria-live="polite" hidden></p>
    <label class="agent-account-field" hidden>Account<select name="accountId"></select></label>
    <label>Model<select name="model" required></select></label>
    <label>Effort<select name="reasoning_effort"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="xhigh">Extra high (xhigh)</option><option value="max">Maximum</option></select></label>
    <label class="agent-speed-field">Speed<select name="speed"><option value="normal">Normal</option><option value="fast">Fast</option><option value="ultrafast">Ultrafast</option></select></label>
    <p class="agent-settings-effect"></p><p class="agent-settings-feedback" role="status"></p>
    <footer><button type="button" data-terminal>Open terminal</button><button type="button" data-resume hidden>Resume</button><button type="button" data-terminal-settings hidden>Open with saved settings</button><button type="submit">Save settings</button></footer>
  </form>`;
  document.body.append(dialog);
  const form = dialog.querySelector('form');
  const feedback = dialog.querySelector('[role="status"]');
  const effect = dialog.querySelector('.agent-settings-effect');
  const current = dialog.querySelector('.agent-settings-current');
  const warning = dialog.querySelector('.agent-settings-warning');
  const providerField = form.elements.provider;
  const accountField = form.elements.accountId;
  const save = form.querySelector('[type="submit"]');
  const terminal = form.querySelector('[data-terminal]');
  const launch = form.querySelector('[data-terminal-settings]');
  const resume = form.querySelector('[data-resume]');
  let active;
  let dirty = false;

  function isCurrent(state) {
    return active === state && state.board === boardId() && !state.controller.signal.aborted;
  }

  function describeCurrent(state, worker) {
    if (worker) state.worker = worker;
    resume.hidden = !state.managed || state.worker?.resumable !== true;
    resume.disabled = !!(state.saving || state.resuming);
    if (state.managed && local) {
      current.textContent = state.worker ? [state.worker.status, state.worker.account, state.worker.model === 'default'
        ? 'Account default' : state.worker.model].filter(Boolean).join(' · ') : 'Loading worker…';
      return;
    }
    if (!state.managed) {
      if (local) {
        current.textContent = state.profiles && !providerReady(state, state.provider)
          ? 'Connect ' + providerLabels[state.provider] + ' in Board Accounts.'
          : 'Save your changes, then choose Open with saved settings.';
        return;
      }
      current.textContent = state.provider === 'codex' ? 'Save your changes, then choose Open with saved settings.' :
        'The open native CLI controls its current settings.';
      return;
    }
    if (!state.worker) {
      current.textContent = 'Checking current settings…';
      return;
    }
    const running = ['running', 'stopping'].includes(state.worker.status);
    const model = state.worker?.active_model;
    const effort = state.worker?.active_reasoning_effort;
    const speed = { normal: 'Normal', fast: 'Fast', ultrafast: 'Ultrafast' }[state.worker?.active_speed];
    const parts = [model, effort && 'Effort: ' + effort];
    if (state.provider === 'codex' && speed) parts.push('Speed: ' + speed);
    const summary = parts.filter(Boolean).join(' · ');
    if (running && state.worker.current_settings_confirmed === false) {
      current.textContent = 'Waiting for Codex to confirm this turn.' + (summary ? ' Last confirmed: ' + summary : '');
    } else if (summary) {
      current.textContent = (running ? 'Current managed turn: ' : 'Last managed turn: ') + summary;
    } else {
      current.textContent = 'No managed turn settings have been confirmed.';
    }
  }

  async function refreshCurrent(state) {
    if (!isCurrent(state)) return;
    try {
      if (!document.hidden) {
        const result = await request('/boards/' + encodeURIComponent(state.board), { signal: state.controller.signal });
        if (!isCurrent(state)) return;
        const run = result.runs?.find(run => run.id === state.agent.values.agent_run);
        const worker = run?.workers?.find(worker => worker.id === state.agent.values.agent_worker);
        if (worker) describeCurrent(state, worker);
        else current.textContent = 'Current agent settings are unavailable.';
      }
    } catch {
      if (isCurrent(state)) current.textContent = 'Current settings could not be refreshed.';
    } finally {
      if (isCurrent(state)) state.timer = setTimeout(() => refreshCurrent(state), 1500);
    }
  }

  function fill(settings) {
    const model = settings.model || form.elements.model.value;
    if (![...form.elements.model.options].some(option => option.value === model)) form.elements.model.add(new Option(model, model));
    form.elements.model.value = model;
    form.elements.reasoning_effort.value = settings.reasoning_effort || 'xhigh';
    form.elements.speed.value = settings.speed || 'normal';
  }

  function matchingProfiles(state, provider) {
    return (state.profiles || []).filter(profile => profile.provider === (provider === 'codex' ? 'chatgpt' : 'claude'));
  }

  function providerReady(state, provider) {
    return provider === 'claude-code' ? state.claudeCode === 'connected'
      : matchingProfiles(state, provider).some(profile => profile.state === 'connected');
  }

  function showModels(state, model = 'default') {
    let choices = models[state.provider];
    if (state.provider === 'claude') {
      const profiles = matchingProfiles(state, state.provider);
      const selected = accountField.value ? profiles.find(profile => profile.id === accountField.value)
        : profiles.find(profile => profile.state === 'connected');
      choices = profileModels(selected).map(({ id, label }) => [id, label]);
    }
    const options = form.elements.model;
    options.replaceChildren(new Option('Account default', 'default'), ...choices.map(([id, label]) => new Option(label, id)));
    if (![...options.options].some(option => option.value === model)) options.add(new Option(model + ' (unavailable)', model));
    options.value = model;
  }

  function showLocalProvider(state, settings = {}) {
    providerField.value = state.provider;
    dialog.querySelector('.agent-settings-provider').textContent = state.provider === 'codex' ? 'Codex'
      : state.provider === 'claude' ? 'Claude' : 'Claude Code';
    const subscriptionOnly = state.agent.id === rootAgentId && state.provider !== 'codex' &&
      state.claudeCode === 'connected' && !providerReady(state, 'claude');
    warning.hidden = !subscriptionOnly;
    warning.textContent = '';
    if (subscriptionOnly) {
      const terminalAccess = state.provider === 'claude'
        ? 'Choose Claude Code for Root’s Terminal to use your subscription.'
        : 'Your Claude subscription runs Root in Terminal.';
      const talkAccess = providerReady(state, 'codex')
        ? ' Talk and automatic teams can use ChatGPT. Add a Claude API account to use Claude there.'
        : ' For Talk and automatic teams, connect ChatGPT or add a Claude API account in Accounts.';
      warning.textContent = terminalAccess + talkAccess;
      providerField.setAttribute('aria-describedby', warning.id);
    } else providerField.removeAttribute('aria-describedby');
    accountField.closest('label').hidden = state.provider === 'claude-code';
    accountField.replaceChildren(new Option('Default connected account', ''));
    if (state.provider !== 'claude-code') {
      for (const profile of matchingProfiles(state, state.provider)) {
        if (profile.state === 'connected' || profile.id === settings.accountId) {
          accountField.add(new Option(profileLabel(profile) + (profile.state === 'connected' ? '' : ' (signed out)'), profile.id));
        }
      }
    }
    accountField.value = settings.accountId || '';
    form.elements.model.closest('label').hidden = false;
    form.elements.reasoning_effort.closest('label').hidden = dialog.querySelector('.agent-speed-field').hidden = state.provider !== 'codex';
    showModels(state, settings.model);
    describeCurrent(state);
  }
  function close() { clearTimeout(active?.timer); active?.controller.abort(); active = undefined; dialog.close(); }
  dialog.querySelector('[data-close]').addEventListener('click', close);
  dialog.addEventListener('close', () => { if (!dialog.open) close(); });
  form.addEventListener('input', () => { dirty = true; launch.disabled = true; feedback.textContent = ''; });
  providerField.addEventListener('change', () => {
    if (!active || !isCurrent(active)) return;
    active.provider = providerField.value;
    showLocalProvider(active);
  });
  accountField.addEventListener('change', () => { if (active && isCurrent(active)) showModels(active); });
  terminal.addEventListener('click', () => {
    const agent = active?.agent;
    if (!agent || !canOpenTerminal(agent)) return;
    close();
    onOpenTerminal(agent.id);
  });
  launch.addEventListener('click', () => {
    const state = active;
    if (!state || !isCurrent(state) || dirty || state.saving) return;
    close();
    onOpenTerminal(state.agent.id, true);
  });
  resume.addEventListener('click', async () => {
    const state = active;
    if (!state || !isCurrent(state) || resume.hidden || state.resuming || state.saving) return;
    state.resuming = true;
    resume.disabled = true;
    save.disabled = true;
    feedback.textContent = 'Requesting resume…';
    try {
      const result = await request(state.path, { data: { operation: 'resume_worker' }, signal: state.controller.signal });
      if (!isCurrent(state)) return;
      describeCurrent(state, result.worker);
      feedback.textContent = result.resumed?.includes(state.agent.values.agent_worker)
        ? 'Resume requested for the saved session.'
        : 'This worker has already changed state.';
    } catch (error) {
      if (isCurrent(state)) feedback.textContent = error.message;
    } finally {
      state.resuming = false;
      if (isCurrent(state)) {
        describeCurrent(state);
        save.disabled = false;
      }
    }
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const state = active;
    if (!editable || !state || (local && state.managed) || state.saving || state.resuming) return;
    if (!isCurrent(state)) return close();
    const settings = { provider: state.provider, model: form.elements.model.value, reasoning_effort: form.elements.reasoning_effort.value, speed: state.provider === 'codex' ? form.elements.speed.value : 'normal' };
    if (local) settings.accountId = form.elements.accountId.value;
    state.saving = true; launch.disabled = true; save.disabled = true; resume.disabled = true; feedback.textContent = 'Saving…';
    try {
      const result = await request(state.path, { data: settings, signal: state.controller.signal });
      if (!isCurrent(state)) return;
      const saved = result.settings || settings;
      onApply(state.agent.id, { agent_provider: state.provider, agent_requested_model: saved.model, agent_requested_effort: saved.reasoning_effort, agent_requested_speed: saved.speed });
      describeCurrent(state, result.worker);
      dirty = false;
      feedback.textContent = result.effective === 'next_turn' ? 'Saved for this agent’s next managed turn.' : 'Saved for this agent’s next terminal session.';
    } catch (error) {
      if (isCurrent(state)) feedback.textContent = error.message;
    } finally {
      state.saving = false;
      if (active === state) { save.disabled = false; launch.disabled = dirty; resume.disabled = false; }
    }
  });

  return {
    async open(agent) {
      clearTimeout(active?.timer);
      active?.controller.abort();
      const provider = local ? providerFor(agent) : agent.values?.agent_provider === 'claude' ? 'claude' : 'codex';
      const managed = isManagedWorker(agent);
      const board = boardId();
      const path = managed ? workerPath(board, agent.values.agent_run, agent.values.agent_worker) : '/boards/' + encodeURIComponent(board) + '/agents/' + encodeURIComponent(agent.id);
      const state = { agent, provider, managed, board, path: path + '/settings', controller: new AbortController() };
      active = state; dirty = false; save.disabled = false; feedback.textContent = '';
      const report = local && managed;
      const localControls = local && editable && !managed;
      warning.hidden = true;
      warning.textContent = '';
      providerField.removeAttribute('aria-describedby');
      terminal.disabled = !canOpenTerminal(agent);
      terminal.textContent = report ? 'Open worker terminal' : 'Open terminal';
      save.hidden = !editable || report;
      launch.hidden = !editable || managed || (!local && provider !== 'codex');
      launch.disabled = false;
      dialog.querySelector('h2').textContent = agent.title || 'Agent settings';
      dialog.querySelector('.agent-settings-provider').textContent = provider === 'claude' ? (local ? 'Claude' : 'Claude Code') : 'Codex';
      providerField.closest('label').hidden = !localControls;
      providerField.disabled = localControls;
      providerField.replaceChildren(...Object.entries(providerLabels).map(([id, label]) => new Option(label, id)));
      accountField.closest('label').hidden = !localControls;
      accountField.replaceChildren(new Option('Default connected account', ''));
      form.elements.model.closest('label').hidden = report;
      form.elements.reasoning_effort.closest('label').hidden = report || (local && provider !== 'codex');
      dialog.querySelector('.agent-speed-field').hidden = report || provider !== 'codex';
      effect.textContent = report ? 'Open the terminal to see this worker’s assignment and report, or send a follow-up.' :
        managed ? 'Changes apply on the next managed turn. Current work keeps running.' : 'Saved settings apply when you open a new session.';
      describeCurrent(state);
      form.elements.model.replaceChildren(new Option('Account default', 'default'),
        ...models[provider].map(([value, name]) => new Option(name, value)));
      fill({ model: agent.values?.agent_requested_model || agent.values?.agent_model || routingDefaults[provider + '_model'] || models[provider][0][0], reasoning_effort: agent.values?.agent_requested_effort || agent.values?.agent_effort || routingDefaults.reasoning_effort || 'xhigh', speed: agent.values?.agent_requested_speed || agent.values?.agent_speed || 'normal' });
      if (localControls) showLocalProvider(state);
      if (!editable) {
        const { agent_model, agent_effort, agent_speed } = agent.values || {};
        const reported = [
          agent_model, agent_effort && 'Effort: ' + agent_effort, agent_speed && 'Speed: ' + agent_speed,
        ].filter(Boolean);
        current.textContent = reported.length ? 'Reported settings: ' + reported.join(' / ') : 'Settings are managed in the agent terminal.';
        effect.textContent = '';
        for (const [field, value] of Object.entries({
          model: agent.values?.agent_requested_model || agent_model,
          reasoning_effort: agent.values?.agent_requested_effort || agent_effort,
          speed: agent.values?.agent_requested_speed || agent_speed,
        })) {
          const select = form.elements[field];
          const option = [...select.options].find(option => option.value === value);
          select.replaceChildren(new Option(option?.text || value || 'Unavailable'));
          select.disabled = true;
        }
      }
      if (!dialog.open) dialog.showModal();
      if (!editable) return;
      const loadingFields = localControls ? [providerField, accountField, form.elements.model,
        form.elements.reasoning_effort, form.elements.speed] : [];
      for (const field of loadingFields) field.disabled = true;
      try {
        if (localControls) save.disabled = launch.disabled = true;
        const [result, profiles, native] = await Promise.all([
          request(managed ? path : state.path, { signal: state.controller.signal }),
          localControls ? loadProfiles() : [],
          localControls ? loadClaudeCodeStatus(board, state.controller.signal).catch(() => null) : null,
        ]);
        if (!isCurrent(state)) return;
        describeCurrent(state, result.worker);
        const settings = result.settings || result.worker;
        if (settings && !dirty && !report) {
          fill(settings);
          if (localControls) {
            state.profiles = profiles;
            state.claudeCode = native?.state;
            const savedProvider = settings.provider || agent.values?.agent_provider;
            const preferred = [provider, ...Object.keys(providerLabels)].find(value => providerReady(state, value));
            state.provider = savedProvider || preferred || provider;
            const sameProvider = state.provider === provider;
            showLocalProvider(state, {
              accountId: (savedProvider || sameProvider) ? settings.accountId : '',
              model: (settings.provider || (sameProvider && provider === 'codex')) ? settings.model : 'default',
            });
            dirty = !savedProvider && !sameProvider;
            launch.disabled = dirty;
          }
        }
        save.disabled = false;
      } catch (error) {
        if (isCurrent(state)) feedback.textContent = 'Saved settings could not be loaded. ' + error.message;
      } finally {
        if (isCurrent(state)) for (const field of loadingFields) field.disabled = false;
        if (managed && isCurrent(state)) state.timer = setTimeout(() => refreshCurrent(state), 1500);
      }
    }
  };
}
