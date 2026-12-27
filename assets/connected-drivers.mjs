import { workerRequest } from './worker-api.mjs';
import { loadTerminal } from './terminal-connection.mjs';

const $ = id => document.getElementById(id);
const endpoint = '/superintellegence/api/board-workers';
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const driverOffline = 'Main driver unreachable. Paired devices will reconnect automatically.';
const setupHelp = {
  windows: 'Run this one-time command in PowerShell on the Windows device within 10 minutes. It needs 64-bit Python 3.9 or later.',
  macos: 'Run this one-time command in Terminal on the Mac within 10 minutes. It needs Python 3.9 or later and a signed-in macOS user.',
  linux: 'Run this one-time command in a Linux shell within 10 minutes. It needs Python 3.9 or later and curl.'
};
const element = (tag, text) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
};

function action(label, execute, { disabled = false } = {}) {
  const button = element('button', label);
  button.className = 'button secondary';
  button.type = 'button';
  button.disabled = disabled;
  button.addEventListener('click', () => execute(button));
  return button;
}

function row(label, detail, ...controls) {
  const container = element('div');
  container.className = 'plugin-row';
  const copy = element('div');
  copy.className = 'plugin-row-text';
  copy.append(element('strong', label), element('p', detail));
  container.append(copy, ...controls);
  return container;
}

function base(board) {
  return '/boards/' + encodeURIComponent(board) + '/drivers';
}

function fileLink(board, url, type) {
  const dest = new URL(url, location.origin);
  const root = endpoint + '/boards/' + encodeURIComponent(board) + '/files/';
  if (dest.origin !== location.origin || !dest.pathname.startsWith(root) || !dest.pathname.endsWith('/' + type)) {
    throw new Error('The board could not verify this file link.');
  }
  return dest.href;
}

export function s3ConsoleUrl(bucket, region) {
  return 'https://s3.console.aws.amazon.com/s3/buckets/' + encodeURIComponent(bucket) + '?region=' + encodeURIComponent(region);
}

export function initDevices({ boardId, request = workerRequest }) {
  const panel = $('devices-view');
  const status = $('driver-status');
  const list = $('drivers-list');
  const form = $('driver-pair');
  const command = $('driver-command');
  const mount = $('driver-terminal');
  let listTimer, visibleBoard, selected, terminal, refreshing;
  let knownDevices = [];
  let registryOnline = false;
  let setupRevision = 0;
  let updatingDevice;

  async function job(owner, operation, args = {}, { signal, keepalive = false } = {}) {
    const driver = base(owner.board);
    const data = { device: owner.device, operation, arguments: args };
    const queued = keepalive
      ? await fetch(endpoint + driver + '/jobs', {
        method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'Content-Type': 'application/json', 'X-Lambda-Request': '1' }, body: JSON.stringify(data)
      }).then(response => response.ok ? response.json() : null)
      : await request(driver + '/jobs', { data, signal });
    if (keepalive) return queued;
    let expiry = Date.now() + 185000;
    let activity = queued.activity;
    while (Date.now() < expiry) {
      signal?.throwIfAborted();
      await wait(operation === 'terminal.read' ? 180 : 350);
      let current;
      try {
        current = await request(driver + '/jobs/' + queued.id, { signal });
      } catch (error) {
        signal?.throwIfAborted();
        if (operation !== 'download' || !(error instanceof TypeError || error.status >= 500)) throw error;
        await wait(1000);
        continue;
      }
      if (current.status === 'done') return current.result;
      if (current.status === 'failed') throw new Error(current.error);
      if (operation === 'download' && current.activity > activity) {
        activity = current.activity;
        expiry = Date.now() + 185000;
      }
    }
    throw new Error('The device did not confirm the operation.');
  }

  async function run(button, execute) {
    if (button) button.disabled = true;
    status.textContent = '';
    try { await execute(); }
    catch (error) {
      if (visibleBoard && error.name !== 'AbortError') status.textContent = error.message;
    } finally { if (button) button.disabled = false; }
  }

  function closeTerminal({ remote = true } = {}) {
    const open = terminal;
    terminal = undefined;
    if (open) {
      open.controller.abort();
      open.xterm.dispose();
      if (remote) void job(open.owner, 'terminal.close', { session: open.id }, { keepalive: true }).catch(() => {});
    }
    mount.replaceChildren();
    mount.hidden = true;
    $('driver-terminal-close').hidden = true;
    $('driver-terminal-open').hidden = false;
  }

  function closeDevice() {
    closeTerminal();
    selected?.controller.abort();
    selected = undefined;
    $('driver-control').hidden = true;
    $('driver-name').textContent = '';
    $('driver-desktop').hidden = true;
    $('driver-screen-image').removeAttribute('src');
    $('driver-results').replaceChildren();
    $('driver-search').reset();
    $('driver-type').reset();
  }

  function select(device) {
    closeDevice();
    selected = { board: visibleBoard, device: device.id, controller: new AbortController() };
    $('driver-name').textContent = device.name;
    const ssh = device.transport === 'ssh';
    const mac = device.platform === 'macOS' && !ssh;
    const terminalName = ssh ? 'SSH terminal' : mac ? 'Mac terminal' : 'terminal';
    $('driver-screen').hidden = !mac;
    $('driver-terminal-open').textContent = 'Open ' + terminalName;
    $('driver-terminal-close').textContent = 'Close ' + terminalName;
    $('driver-control').hidden = false;
    $('driver-search').elements.query.focus();
  }

  function renderDevices(board, drivers, available) {
    registryOnline = available;
    $('driver-connect').disabled = !available;
    if (available && updatingDevice && drivers.some(device => device.id === updatingDevice && device.companion_update === false)) {
      clearSetup();
      status.textContent = 'Companion is up to date.';
    }
    if (available && selected && !drivers.some(device => device.id === selected.device)) {
      if (selected) closeDevice();
    }
    const focused = list.contains(document.activeElement) ? document.activeElement : null;
    const previous = focused?.getAttribute('data-device-action');
    list.replaceChildren(...drivers.map(device => {
      if (device.platform === 'Amazon S3') {
        const open = element('a', 'Open bucket');
        open.className = 'button secondary';
        open.href = s3ConsoleUrl(device.bucket, device.region);
        open.target = '_blank';
        open.rel = 'noopener noreferrer';
        return row(device.name, 'Amazon S3 ? ' + device.bucket + ' ? ' + device.region, open);
      }
      const online = available && device.online;
      const open = action('Open device', () => select(device), { disabled: !online });
      const revoke = action('Disconnect', button => run(button, async () => {
        if (!confirm('Disconnect ' + device.name + ' from all Boards?')) return;
        await request(base(board) + '/revoke', { data: { device: device.id } });
        if (selected?.device === device.id) closeDevice();
        refresh();
      }), { disabled: !available });
      open.dataset.deviceAction = device.id + '-open';
      revoke.dataset.deviceAction = device.id + '-disconnect';
      const connection = device.transport === 'ssh' ? ' · SSH' : '';
      const controls = [open];
      if (device.platform === 'macOS') {
        const label = available && device.companion_update === true ? 'Update companion' : 'Companion setup';
        const update = action(label, button => run(button, () => macUpdate(board, device)), { disabled: !available });
        update.dataset.deviceAction = device.id + '-update';
        controls.push(update);
      }
      const current = online && device.companion_update === false ? ' · Companion up to date' : '';
      controls.push(revoke);
      return row(device.name, device.platform + connection + (online ? ' · Online' : ' · Offline') + current, ...controls);
    }));
    if (previous) [...list.querySelectorAll('button')].find(button => button.dataset.deviceAction === previous)?.focus();
  }

  function refresh() {
    if (!visibleBoard || refreshing) return;
    const board = visibleBoard;
    const controller = new AbortController();
    refreshing = controller;
    request(base(board), { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]) }).then(({ drivers, main_driver_online }) => {
      if (controller.signal.aborted || visibleBoard !== board) return;
      const available = main_driver_online !== false;
      if (available || drivers.length) knownDevices = drivers;
      renderDevices(board, knownDevices, available);
      if (!available) status.textContent = driverOffline;
      else if (status.textContent === driverOffline) status.textContent = '';
    }).catch(error => {
      if (controller.signal.aborted || visibleBoard !== board) return;
      if (error.status === 401 || error.status === 403) {
        knownDevices = [];
        renderDevices(board, [], false);
        status.textContent = error.message;
      } else {
        renderDevices(board, knownDevices, false);
        status.textContent = driverOffline;
      }
    }).finally(() => { if (refreshing === controller) refreshing = undefined; });
  }

  function resetSetupCommand() {
    setupRevision++;
    updatingDevice = undefined;
    command.value = '';
    $('driver-setup').hidden = true;
  }

  function clearSetup() {
    resetSetupCommand();
    form.hidden = true;
    form.reset();
    $('driver-enroll-fields').hidden = false;
    $('driver-connect').setAttribute('aria-expanded', 'false');
  }

  function showSetup(value, instructions, access) {
    command.value = value;
    $('driver-setup-instructions').textContent = instructions;
    $('driver-setup-access').textContent = access;
    $('driver-setup').hidden = false;
    command.focus();
    command.select();
  }

  async function macUpdate(board, device) {
    resetSetupCommand();
    const revision = setupRevision;
    form.hidden = false;
    $('driver-enroll-fields').hidden = true;
    $('driver-connect').setAttribute('aria-expanded', 'true');
    const setup = await request(base(board) + '/pair', { data: { upgrade: device.id } });
    if (visibleBoard !== board || form.hidden || revision !== setupRevision) return;
    if (device.companion_update !== false) updatingDevice = device.id;
    showSetup(setup.command, 'Run this command in Terminal on ' + device.name + ' to install the latest companion.',
      'Your Mac reconnects using the same device entry on all Boards.');
  }

  function close() {
    clearInterval(listTimer);
    refreshing?.abort();
    refreshing = undefined;
    visibleBoard = undefined;
    registryOnline = false;
    clearSetup();
    closeDevice();
    list.replaceChildren();
    status.textContent = '';
  }

  function open() {
    const board = boardId();
    if (visibleBoard === board) return;
    if (visibleBoard) {
      refreshing?.abort();
      refreshing = undefined;
      clearSetup();
      if (selected) {
        selected.controller.abort();
        selected = { board, device: selected.device, controller: new AbortController() };
        $('driver-results').replaceChildren();
        $('driver-desktop').hidden = true;
        $('driver-screen-image').removeAttribute('src');
      }
      status.textContent = '';
    } else {
      listTimer = setInterval(refresh, 3500);
    }
    visibleBoard = board;
    if (knownDevices.length) renderDevices(board, knownDevices, registryOnline);
    refresh();
  }

  function sync() {
    if (!panel.hidden) open();
    else if (visibleBoard) close();
  }

  async function readTerminal(opened) {
    try {
      while (terminal === opened) {
        const chunk = await job(opened.owner, 'terminal.read', { session: opened.id }, { signal: opened.controller.signal });
        if (terminal !== opened) return;
        if (chunk.data) opened.xterm.write(Uint8Array.from(atob(chunk.data), value => value.charCodeAt(0)));
        if (chunk.closed) {
          closeTerminal({ remote: false });
          status.textContent = 'The terminal closed.';
          return;
        }
      }
    } catch (error) {
      if (terminal !== opened) return;
      closeTerminal();
      status.textContent = error.message;
    }
  }

  async function openTerminal(owner) {
    await loadTerminal();
    if (selected !== owner || terminal) return;
    status.textContent = 'Opening terminal…';
    const { session } = await job(owner, 'terminal.open', { path: '.' });
    if (selected !== owner) {
      void job(owner, 'terminal.close', { session }, { keepalive: true }).catch(() => {});
      return;
    }
    const controller = new AbortController();
    const xterm = new window.Terminal({
      scrollback: 1500, allowProposedApi: true, convertEol: false,
      theme: { background: '#181818', foreground: '#f1f1f1' }
    });
    const fit = new window.FitAddon.FitAddon();
    xterm.loadAddon(fit);
    const opened = { owner, id: session, controller, xterm };
    terminal = opened;
    mount.hidden = false;
    mount.style.minHeight = '270px';
    xterm.open(mount);
    fit.fit();
    try {
      await job(owner, 'terminal.resize', { session, rows: xterm.rows, cols: xterm.cols }, { signal: controller.signal });
    } catch (error) {
      if (terminal === opened) closeTerminal();
      throw error;
    }
    if (terminal !== opened) return;
    $('driver-terminal-close').hidden = false;
    $('driver-terminal-open').hidden = true;
    let queued = Promise.resolve();
    xterm.onData(text => {
      queued = queued.then(async () => {
        // Count Unicode code points so a pasted surrogate pair stays together.
        const points = Array.from(text);
        for (let start = 0; start < points.length; start += 2048) {
          const part = points.slice(start, start + 2048).join('');
          await job(owner, 'terminal.write', { session, text: part }, { signal: controller.signal });
        }
      }).catch(error => {
        if (terminal === opened) {
          closeTerminal();
          status.textContent = error.message;
        }
      });
    });
    status.textContent = '';
    xterm.focus();
    void readTerminal(opened);
  }

  async function screen(owner) {
    status.textContent = 'Getting Mac screen…';
    const { preview_url: preview } = await job(owner, 'screen', {}, { signal: owner.controller.signal });
    if (owner !== selected) return;
    const image = $('driver-screen-image');
    const url = new URL(preview, location.origin);
    const root = endpoint + base(owner.board) + '/jobs/';
    if (url.origin !== location.origin || !url.pathname.startsWith(root) || !/^[0-9a-f]{32}\/screen$/.test(url.pathname.slice(root.length))) {
      throw new Error('The board could not verify this screen capture.');
    }
    image.src = url.href;
    $('driver-desktop').hidden = false;
    status.textContent = '';
  }

  $('driver-connect').addEventListener('click', () => {
    if (!form.hidden) return clearSetup();
    form.hidden = false;
    $('driver-connect').setAttribute('aria-expanded', 'true');
    form.elements.name.focus();
  });
  form.elements.platform.addEventListener('change', resetSetupCommand);
  form.elements.name.addEventListener('input', resetSetupCommand);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const board = visibleBoard;
    const platform = form.elements.platform.value;
    const name = form.elements.name.value;
    resetSetupCommand();
    const revision = setupRevision;
    void run(event.submitter, async () => {
      const setup = await request(base(board) + '/pair', { data: { name, platform } });
      if (visibleBoard !== board || form.hidden || revision !== setupRevision) return;
      showSetup(setup.command, setupHelp[platform],
        'The device is shared across your Boards for file search, import, and terminal access. The device reconnects when your network returns or you sign in after a reboot.'
        + (platform === 'macos' ? ' Screen viewing and input also need macOS Privacy & Security permissions.' : ''));
    });
  });
  $('driver-copy').addEventListener('click', event => void run(event.currentTarget, async () => {
    await navigator.clipboard.writeText(command.value);
    status.textContent = 'Setup command copied.';
  }));
  $('driver-close').addEventListener('click', closeDevice);
  $('driver-terminal-close').addEventListener('click', () => closeTerminal());
  $('driver-terminal-open').addEventListener('click', event => void run(event.currentTarget, () => openTerminal(selected)));
  $('driver-screen').addEventListener('click', event => void run(event.currentTarget, () => screen(selected)));
  $('driver-search').addEventListener('submit', event => {
    event.preventDefault();
    const owner = selected;
    const { query, path } = event.currentTarget.elements;
    void run(event.submitter, async () => {
      status.textContent = 'Searching the device…';
      const results = await job(owner, 'search', { query: query.value, path: path.value || '.' }, { signal: owner.controller.signal });
      if (selected !== owner) return;
      $('driver-results').replaceChildren(...results.files.map(file => {
        const copy = action('Import to board', button => run(button, async () => {
          status.textContent = 'Importing ' + file.name + '…';
          const answer = await job(owner, 'download', { path: file.path }, { signal: owner.controller.signal });
          if (selected !== owner) return;
          const link = element('a', 'Download ' + answer.file.name);
          link.className = 'button secondary';
          link.href = fileLink(owner.board, answer.file.url, 'download');
          link.download = answer.file.name;
          button.replaceWith(link);
          status.textContent = 'Imported to this board’s files.';
        }));
        return row(file.name, file.path, copy);
      }));
      status.textContent = results.limited ? 'Showing partial results. Search a smaller folder for more.'
        : results.files.length ? '' : 'No matching files.';
    });
  });
  $('driver-screen-image').addEventListener('click', event => {
    const owner = selected;
    const rect = event.currentTarget.getBoundingClientRect();
    const args = { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
    void run(null, async () => {
      await job(owner, 'click', args, { signal: owner.controller.signal });
      if (selected === owner) await screen(owner);
    });
  });
  for (const operation of ['type', 'key']) {
    const controls = $(operation === 'type' ? 'driver-type' : 'driver-keys');
    controls.addEventListener('submit', event => {
      event.preventDefault();
      const owner = selected;
      const args = Object.fromEntries(new FormData(controls));
      void run(event.submitter, async () => {
        await job(owner, operation, args, { signal: owner.controller.signal });
        if (selected !== owner) return;
        if (operation === 'type') controls.reset();
        await screen(owner);
      });
    });
  }
  window.addEventListener('board:viewchange', sync);
  return { sync };
}
