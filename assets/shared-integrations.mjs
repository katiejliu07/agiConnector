import { aerofyGitHubCard } from './aerofy-github-card.mjs?v=3';
import { sharedRequest } from './shared-workspace-api.mjs';
import { mountDesignSkills } from './design-skills.mjs?v=overview';

const $ = id => document.getElementById(id);

export function sharedIntegrations({ board, openTerminal, openRoot, notify, applyStatus }) {
  let state, memberValues, accountValues, unlinkPoll;
  let unlinkState = null;
  let installCommand = '';
  let starting = false;
  let installRequested = false;
  let savingPreview = false;
  const request = (action, data = {}) => sharedRequest(board + '/' + action, data);
  const github = aerofyGitHubCard(board, action=>request('controller',{action}));
  const skills = $('shared-design-skills-panel');
  let skillsMounted = false;

  function renderDesignSkills() {
    skills.hidden = state?.designSkillsAvailable !== true;
    if (skills.hidden || skillsMounted || $('integrations-view').hidden) return;
    skillsMounted = true;
    mountDesignSkills(skills, {
      load: () => sharedRequest(board + '/design-skills'),
      setSkill: (id, selected) => request('design-skills', { id, selected }),
    });
  }

  window.addEventListener('board:viewchange', event => {
    if (event.detail.view === 'integrations-view') renderDesignSkills();
  });
  const button = (id, callback) => $(id).addEventListener('click', () => {
    try { Promise.resolve(callback()).catch(error => notify(error.message)); }
    catch (error) { notify(error.message); }
  });
  const copy = async (value, message) => {
    await navigator.clipboard.writeText(value);
    notify(message);
  };

  function copyConnection(mode) {
    if (!state.remoteAccess) {
      const connection = state.connections;
      const command = mode === 'website' ? 'ssh ' + connection.user + '@' + connection.host
        : 'aws s3 ls s3://' + connection.bucket + ' --region ' + connection.region;
      return copy(command, 'Connection command copied.');
    }
    const command = request('ssh-command', { mode }).then(result => result.command);
    const message = 'Copied. Paste into Mac Terminal within 10 minutes.';
    if (navigator.clipboard?.write && typeof ClipboardItem === 'function') {
      const payload = command.then(value => new Blob([value], { type: 'text/plain' }));
      return navigator.clipboard.write([new ClipboardItem({ 'text/plain': payload })])
        .then(() => notify(message), () => command.then(value => copy(value, message)));
    }
    return command.then(value => copy(value, message));
  }

  const numbers = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const gib = 1024 ** 3;
  function storageText(bytes) {
    if (!Number.isFinite(bytes)) return '?';
    if (bytes === 0) return '0 B';
    const unit = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)));
    return numbers.format(bytes / 1024 ** unit) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit];
  }

  function connectionState(id, status, label) {
    const indicator = $(id);
    indicator.dataset.status = status;
    indicator.textContent = label;
  }

  function renderConnections() {
    $('shared-remote-connections').hidden = !state.connections;
    if (!state.connections) return;
    const { driver, storage } = state.connectionMetrics || {};
    connectionState('shared-driver-state', state.online ? 'connected' : 'offline',
      state.online ? 'Connected' : 'Offline');
    if (!state.online || !storage) {
      connectionState('shared-storage-state', 'unknown', state.online ? 'Checking?' : 'Status unavailable');
    } else {
      connectionState('shared-storage-state', storage.connected ? 'connected' : 'offline',
        storage.connected ? 'Connected' : 'Unavailable');
    }
    $('shared-driver-cpu').textContent = Number.isFinite(driver?.cpu) ? numbers.format(driver.cpu) + '%' : '?';
    $('shared-driver-ram').textContent = Number.isFinite(driver?.ram) ? numbers.format(driver.ram) + '%' : '?';
    $('shared-driver-disk').textContent = driver
      ? numbers.format(driver.usedBytes / gib) + ' / ' + numbers.format(driver.totalBytes / gib) + ' GiB'
      : '?';
    $('shared-storage-used').textContent = storageText(storage?.usedBytes);
    for (const id of ['shared-copy-ssh', 'shared-storage-copy']) {
      $(id).disabled = state.remoteAccess && !state.macSsh;
    }
  }

  const domain = $('shared-domain-form');
  const hostname = domain.elements.hostname;
  const previewChoices = [...$('shared-preview-access').querySelectorAll('[data-visibility]')];

  function domainName() {
    const value = hostname.value.trim().toLowerCase().replace(/\.$/, '');
    const labels = value.split('.');
    const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    return value.length <= 253 && labels.length >= 2 && labels.every(part => label.test(part)) &&
      /[a-z]/.test(labels.at(-1)) ? value : '';
  }

  function showDomainPlan() {
    const name = domainName();
    const target = state?.domainTarget;
    $('shared-domain-record').textContent = target ? (name || 'Your hostname') + '  A  ' + target : '';
    $('shared-copy-dns').disabled = !name || !target;
  }

  function displayInstall(value) {
    installCommand = value;
    $('shared-install').value = value;
    $('shared-install').hidden = !value;
    $('shared-copy-install').hidden = !value;
  }

  async function issueInstall() {
    installRequested = true;
    displayInstall((await request('setup')).command);
  }

  const canDevelop = role => ['owner','admin','developer'].includes(role);
  const canManagePeople = role => ['owner','admin'].includes(role);
  const titles = { owner:'Owner', admin:'Admin', developer:'Developer', viewer:'Viewer' };

  function openSharing() {
    if (!canManagePeople(state?.role)) return;
    $('shared-invite-form').reset();
    const dialog = $('shared-board-sharing');
    if (!dialog.open) dialog.showModal();
  }

  function renderMembers(members) {
    const manage = canManagePeople(state.role);
    $('shared-people').hidden = !canDevelop(state.role);
    $('shared-add-person').hidden = !manage;
    if (!manage && $('shared-board-sharing').open) $('shared-board-sharing').close();
    const snapshot = JSON.stringify([manage, members]);
    if (snapshot === memberValues) return;
    memberValues = snapshot;
    const rows = (members || []).map(member => {
      const row = document.createElement('li');
      const email = document.createElement('span');
      email.textContent = member.label;
      if (member.pending) {
        const hint = document.createElement('small');
        hint.textContent = ' ? Awaiting Google sign-in';
        email.append(hint);
      }
      const controls = document.createElement('div');
      controls.className = 'board-people-controls';
      if (manage && member.role !== 'owner') {
        const select = document.createElement('select');
        select.setAttribute('aria-label', 'Permissions for ' + member.label);
        for (const role of member.role === 'viewer' ? ['viewer','developer','admin'] : ['developer','admin']) {
          const option = new Option(titles[role],role, false,member.role===role);
          if (role === 'viewer') option.disabled = true;
          select.add(option);
        }
        select.addEventListener('change', async () => {
          select.disabled = true;
          try {
            applyStatus(await (member.pending ? request('people-email',{email:member.label,role:select.value}) :
              request('permissions',{account:member.account,role:select.value})));
          }
          catch (error) { select.value=member.role; notify(error.message); }
          finally { select.disabled=false; }
        });
        const revoke = document.createElement('button');
        revoke.type = 'button';
        revoke.className = 'button secondary board-account-unlink';
        revoke.textContent = '×';
        revoke.setAttribute('aria-label', 'Remove ' + member.label);
        revoke.addEventListener('click', async () => {
          if (!window.confirm('Remove ' + member.label + ' from this Board?')) return;
          try {
            const result = await (member.pending ? request('people-email',{email:member.label,remove:true}) : request('revoke',{account:member.account}));
            if (result.removed) location.assign('/devboard');
            else applyStatus(result);
          } catch (error) { notify(error.message); }
        });
        controls.append(select,revoke);
      } else {
        const badge = document.createElement('span');
        badge.textContent = titles[member.role];
        controls.append(badge);
      }
      row.append(email,controls);
      return row;
    });
    $('shared-member-list').replaceChildren(...rows);
  }

  function accountUnlinkReason() {
    if (!state.online) return 'The driver is offline.';
    if (!unlinkState?.supported) return 'The driver needs an update to unlink accounts.';
    return unlinkState.job?.state === 'pending' ? 'An account unlink is in progress.' : '';
  }

  async function readUnlinkState() {
    clearTimeout(unlinkPoll);
    if (!canDevelop(state?.role)) return;
    try {
      unlinkState = await sharedRequest(board + '/provider-unlink', undefined, AbortSignal.timeout(5000));
    } catch {
      unlinkState = null;
    }
    if (!canDevelop(state?.role)) return;
    updateAccountUnlinks();
    unlinkPoll = setTimeout(readUnlinkState, unlinkState?.job?.state === 'pending' ? 900 : 5000);
  }

  async function unlinkAccount(provider, label, profile) {
    if (!window.confirm('Unlink ' + label + ' from this Board?')) return;
    await request('provider-unlink', { provider, ...(profile ? { profile } : {}) });
    await readUnlinkState();
  }

  function updateAccountUnlinks() {
    const reason = accountUnlinkReason();
    $('shared-chatgpt-unlink').disabled = Boolean(reason);
    $('shared-chatgpt-unlink').title = reason || 'Unlink ChatGPT';
    $('shared-account-unlink-status').textContent = {
      pending: 'Unlinking account…', done: 'Account unlinked.',
      busy: 'Wait for the running agent work to finish, then try again.',
      failed: 'The driver could not unlink this account.',
      timeout: 'The driver has not confirmed the unlink. Check the account status before retrying.',
    }[unlinkState?.job?.state] || '';
    renderClaude(state.claudeAccounts || [], state.online);
  }

  function renderClaude(accounts, online) {
    const list = $('shared-claude-accounts');
    list.hidden = !accounts.length;
    const reason = accountUnlinkReason();
    const snapshot = JSON.stringify([accounts, online, reason]);
    if (accountValues === snapshot) return;
    accountValues = snapshot;
    list.replaceChildren(...accounts.map(account => {
      const item = document.createElement('li');
      const email = document.createElement('span');
      email.textContent = account.email;
      const status = document.createElement('span');
      status.textContent = !online ? 'Driver offline' : account.reconnect ? 'Sign in again' : 'Connected';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'button secondary board-account-unlink';
      remove.textContent = '×';
      remove.setAttribute('aria-label', 'Unlink ' + account.email);
      remove.title = reason || 'Unlink account';
      remove.disabled = Boolean(reason);
      remove.addEventListener('click', async () => {
        try { await unlinkAccount('claude', account.email, account.id); }
        catch (error) { notify(error.message); }
      });
      item.append(email, status, remove);
      return item;
    }));
  }

  function render(next) {
    state = next;
    github(state.role);
    const owner = canDevelop(state.role);
    $('shared-provider').hidden = !owner;
    $('shared-chatgpt-connect').disabled = !state.online || state.rootAgent?.status !== 'sign_in';
    $('shared-claude-connect').disabled = !state.online;
    $('shared-chatgpt-account').hidden = state.rootAgent?.status !== 'ready';
    $('shared-chatgpt-status').textContent = 'ChatGPT connected';
    if (owner) {
      updateAccountUnlinks();
      if (!unlinkPoll) {
        // Arm the timer before the asynchronous request to avoid duplicate polls on render.
        unlinkPoll = setTimeout(readUnlinkState, 0);
      }
    } else {
      clearTimeout(unlinkPoll);
      unlinkPoll = undefined;
      renderClaude([], state.online);
    }
    renderConnections();
    $('shared-website-row').hidden = !state.website && !state.domainTarget;
    $('shared-open-site').hidden = !state.website;
    $('shared-open-domain').hidden = !state.domainTarget;
    if (state.website) {
      $('shared-open-site').href = state.website;
      $('shared-open-site').textContent = 'Live website · ' + new URL(state.website).host;
    }
    $('shared-website-preview').hidden = !state.preview;
    if (state.preview) $('shared-open-preview').href = state.preview.url;
    for (const choice of previewChoices) {
      choice.disabled = !owner || savingPreview;
      choice.setAttribute('aria-pressed', String(choice.dataset.visibility === state.preview?.visibility));
    }
    const canSetUp = owner && !state.paired && !state.domainTarget;
    $('shared-driver-setup').hidden = !canSetUp;
    if (state.paired) displayInstall('');
    if (canSetUp && !installRequested) issueInstall().catch(error => notify(error.message));
    $('shared-verify-domain').hidden = !owner;
    showDomainPlan();
    renderDesignSkills();
    renderMembers(state.members);
  }

  function launch(mode, label, paste) {
    starting = true;
    return openTerminal(mode, label, { paste });
  }

  function launchRoot() {
    starting = true;
    return openRoot();
  }

  function activateDefaultTerminal() {
    if (starting || !state.online || !canDevelop(state.role)) return;
    if (state.role === 'owner') {
      if (state.rootAgent?.status === 'ready') return launchRoot();
      return;
    }
    return launch('shell', 'Driver terminal');
  }

  button('shared-chatgpt-unlink', () => unlinkAccount('codex', 'ChatGPT'));
  button('shared-chatgpt-connect', () => launch('codex-login', 'Connect ChatGPT'));
  button('shared-claude-connect', () => launch('claude-login', 'Connect Claude'));
  button('shared-copy-ssh', () => copyConnection('website'));
  button('shared-storage-copy', () => copyConnection('storage'));
  button('shared-generate', issueInstall);
  button('shared-copy-install', () => copy(installCommand, 'Install command copied.'));
  button('shared-copy-board', () => copy(location.origin + '/devboard/' + board, 'Board link copied.'));
  button('shared-add-person', openSharing);
  button('shared-open-domain', () => $('shared-talk-connections').showModal());

  for (const choice of previewChoices) choice.addEventListener('click', async () => {
    if (savingPreview || !canDevelop(state.role) || state.preview?.visibility === choice.dataset.visibility) return;
    savingPreview = true;
    render(state);
    try { applyStatus(await request('preview', { visibility: choice.dataset.visibility })); }
    catch (error) { notify(error.message); }
    finally {
      savingPreview = false;
      render(state);
    }
  });

  hostname.addEventListener('input', () => {
    $('shared-domain-status').textContent = '';
    showDomainPlan();
  });
  button('shared-copy-dns', () => copy(
    'In GoDaddy DNS, add an A record for ' + domainName() + ' pointing to ' + state.domainTarget +
    '. Use @ for the root domain or the prefix for a subdomain. Keep existing email records. ' +
    'For www on a root-domain setup, add a CNAME from www to @. Share the exact hostname in Talk for HTTPS setup.',
    'DNS instructions copied.'
  ));
  domain.addEventListener('submit', async event => {
    event.preventDefault();
    if (!canDevelop(state.role) || !state.domainTarget) return;
    const name = domainName();
    const notice = $('shared-domain-status');
    if (!name) {
      notice.textContent = 'Enter a hostname such as example.com.';
      return;
    }
    const verify = $('shared-verify-domain');
    verify.disabled = true;
    notice.textContent = 'Checking DNS and HTTPS…';
    try {
      applyStatus(await request('domain', { hostname: name }));
      notice.textContent = 'Live website address verified and saved.';
    } catch (error) { notice.textContent = error.message; }
    finally { verify.disabled = false; }
  });

  $('shared-invite-form').addEventListener('submit', async event => {
    event.preventDefault();
    try {
      const submit = event.currentTarget.querySelector('button');
      if (submit.disabled) return;
      submit.disabled = true;
      try { applyStatus(await request('people-email', Object.fromEntries(new FormData(event.currentTarget)))); }
      finally { submit.disabled = false; }
      $('shared-board-sharing').close();
      notify('Person added. They can sign in with Google using that email.');
    } catch (error) { notify(error.message); }
  });
  return {
    render, activateDefaultTerminal, openCodex: launchRoot,
  };
}
