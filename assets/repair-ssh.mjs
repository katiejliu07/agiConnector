import { terminalConnection } from './terminal-connection.mjs';

const $ = id => document.getElementById(id);
const signIn = $('repair-ssh-signin');
const retry = $('repair-ssh-retry');
const terminal = terminalConnection($('repair-terminal'), $('repair-ssh-status'), {
  idle: '',
  service: '/superintellegence/api/board-ssh',
  onExit: () => { retry.hidden = false; },
  onError: error => {
    signIn.hidden = error.status !== 401;
    retry.hidden = !signIn.hidden;
  }
});

function connect() {
  signIn.hidden = true;
  retry.hidden = true;
  terminal.openRepair();
}

retry.addEventListener('click', async () => {
  await terminal.closeRemote();
  connect();
});
window.addEventListener('pagehide', () => terminal.closeRemote());
window.addEventListener('pageshow', event => { if (event.persisted) connect(); });
connect();
