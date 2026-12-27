const mainBase = '/superintellegence/controller';
const platforms = { macos: 'macOS', windows: 'Windows', linux: 'Linux' };

export function makeCommand(platform, code, checksum, origin, board = null) {
  if (!platforms[platform] || board !== null && !/^[a-f0-9]{32}$/.test(board) || !/^lc_pair_[A-Za-z0-9_-]{43}$/.test(code) ||
      !/^[a-f0-9]{64}$/.test(checksum) || origin !== 'https://lambdainstitute.com') {
    throw new Error('Could not verify the setup command.');
  }
  const base = board ? '/board/shared/api/' + board + '/controller' : mainBase;
  const target = board ? 'shared-controller-client.py' : 'multiagentcontroller.py';
  const boardArgument = board ? ",'" + board + "'" : '';
  const installer = "import hashlib,sys,urllib.request; " +
    "b=urllib.request.urlopen('" + origin + base + "/client.py',timeout=20).read(1048576); " +
    "hashlib.sha256(b).hexdigest()=='" + checksum + "' or sys.exit('Installer verification failed'); " +
    "sys.argv=['" + target + "','install','" + code + "'" + boardArgument + "]; " +
    "exec(compile(b,'multiagentcontroller.py','exec'),{'__name__':'__main__','INSTALL_SOURCE':b})";
  if (platform === 'windows') return 'py -3 -c "' + installer + '"';
  return "python3 -c '" + installer.replaceAll("'", "'\\''") + "'";
}

export function createController(button, board = null) {
  const base = board ? '/board/shared/api/' + board + '/controller' : mainBase;
  const dialog = document.getElementById('controller-dialog');
  const choices = document.getElementById('controller-platforms');
  const setup = document.getElementById('controller-setup');
  const command = document.getElementById('controller-command');
  const instructions = document.getElementById('controller-instructions');
  const status = document.getElementById('controller-status');
  const connections = document.getElementById('controller-connections');
  let generation = 0;

  async function request(action, data) {
    const response = await fetch(base + '/' + action, {
      method: data ? 'POST' : 'GET', cache: 'no-store', signal: AbortSignal.timeout(12000),
      headers: data ? { 'Content-Type': 'application/json', 'X-Lambda-Request': '1' } : {},
      body: data ? JSON.stringify(data) : undefined
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || 'The controller could not connect.');
    return payload;
  }


  async function refreshConnections() {
    const phase = generation;
    const { connections: rows } = await request('connections');
    if (phase !== generation || !dialog.open) return;
    const elements = rows.map(row => {
      const line = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = platforms[row.platform] || row.platform;
      const disconnect = document.createElement('button');
      disconnect.type = 'button';
      disconnect.className = 'button secondary';
      disconnect.textContent = 'Disconnect';
      disconnect.addEventListener('click', async () => {
        disconnect.disabled = true;
        try {
          await request('revoke', { id: row.id });
          await refreshConnections();
          status.textContent = 'Controller disconnected.';
        } catch (error) {
          status.textContent = error.message;
          disconnect.disabled = false;
        }
      });
      line.append(label, disconnect);
      return line;
    });
    connections.querySelector('ul').replaceChildren(...elements);
    connections.hidden = !elements.length;
  }

  function choosePlatform() {
    generation += 1;
    command.value = '';
    setup.hidden = true;
    choices.hidden = false;
    choices.disabled = false;
    status.textContent = '';
  }

  button.addEventListener('click', () => {
    choosePlatform();
    button.setAttribute('aria-expanded', 'true');
    dialog.showModal();
    void refreshConnections().catch(error => { status.textContent = error.message; });
  });

  dialog.addEventListener('close', () => {
    choosePlatform();
    button.setAttribute('aria-expanded', 'false');
  });

  choices.addEventListener('click', async event => {
    const platform = event.target.closest('[data-platform]')?.dataset.platform;
    if (!platform) return;
    const current = ++generation;
    choices.disabled = true;
    status.textContent = 'Creating setup command…';
    try {
      const { code, sha256 } = await request('pair', { platform });
      if (current !== generation || !dialog.open) return;
      command.value = makeCommand(platform, code, sha256, location.origin, board);
      instructions.textContent = 'Run this in ' + (platform === 'windows' ? 'PowerShell' : 'your terminal') +
        ' on the other device. The command expires in 10 minutes.';
      choices.hidden = true;
      setup.hidden = false;
      status.textContent = '';
      document.getElementById('controller-copy').focus();
    } catch (error) {
      if (current === generation) status.textContent = error.message;
    } finally {
      if (current === generation) choices.disabled = false;
    }
  });

  document.getElementById('controller-back').addEventListener('click', () => {
    choosePlatform();
    choices.querySelector('button').focus();
  });

  document.getElementById('controller-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(command.value);
      status.textContent = 'Setup command copied.';
    } catch {
      command.focus();
      command.select();
      status.textContent = 'Copy the selected command.';
    }
  });

  return { show(value) {
    button.hidden = !value;
    if (!value && dialog.open) dialog.close();
  } };
}
