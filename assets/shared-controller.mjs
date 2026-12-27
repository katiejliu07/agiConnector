import { sharedRequest } from './shared-workspace-api.mjs';

const $ = id => document.getElementById(id);

export function createSharedController(board) {
  const open = $('open-shared-controller');
  const dialog = $('shared-controller-dialog');
  const form = $('shared-controller-form');
  const status = $('shared-controller-status');
  const output = $('shared-controller-setup');
  const config = $('shared-controller-config');
  const list = $('shared-controller-links');
  let generation = 0;
  let busy = false;
  const request = body => sharedRequest(board + '/controller', body, AbortSignal.timeout(10000));

  function clearToken() {
    config.value = '';
    output.hidden = true;
  }
  async function run(action) {
    if (busy) return;
    const version = generation;
    busy = true;
    form.querySelector('button').disabled = true;
    status.textContent = '';
    try {
      const result = await action();
      if (version !== generation || !dialog.open) return;
      list.replaceChildren(...result.links.map(link => {
        const row = document.createElement('li');
        const label = document.createElement('span');
        label.textContent = link.label;
        const revoke = document.createElement('button');
        revoke.type = 'button';
        revoke.className = 'button secondary board-account-unlink';
        revoke.textContent = '\u00d7';
        revoke.setAttribute('aria-label', 'Unlink Controller ' + link.label);
        revoke.addEventListener('click', () => {
          clearToken();
          void run(() => request({ action: 'revoke', id: link.id }));
        });
        row.append(label, revoke);
        return row;
      }));
      list.parentElement.hidden = !result.links.length;
      if (result.token) {
        const name = 'lambda-board-' + board.slice(0, 12);
        config.value = JSON.stringify({ mcpServers: { [name]: { type: 'http',
          url: location.origin + '/board/shared/api/' + board + '/controller/mcp',
          headers: { Authorization: 'Bearer ' + result.token } } } }, null, 2);
        output.hidden = false;
        $('shared-controller-copy').focus();
      }
    } catch (error) {
      if (version === generation && dialog.open) status.textContent = error.message || 'Controller request failed.';
    } finally {
      if (version === generation) {
        busy = false;
        form.querySelector('button').disabled = false;
      }
    }
  }

  open.addEventListener('click', () => {
    list.parentElement.hidden = true;
    dialog.showModal();
    open.setAttribute('aria-expanded', 'true');
    void run(() => request());
  });
  dialog.addEventListener('close', () => {
    generation += 1;
    busy = false;
    form.querySelector('button').disabled = false;
    form.reset();
    clearToken();
    open.setAttribute('aria-expanded', 'false');
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const label = form.elements.label.value.trim();
    clearToken();
    void run(() => request({ action: 'create', label }));
  });
  $('shared-controller-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(config.value);
      status.textContent = 'MCP configuration copied.';
    } catch {
      config.focus();
      config.select();
      status.textContent = 'Copy the selected configuration.';
    }
  });
  return { show(owner) { open.hidden = !owner; if (!owner && dialog.open) dialog.close(); } };
}
