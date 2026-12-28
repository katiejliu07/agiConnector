const html = document.documentElement;
const sessionLink = /^#session=([A-Za-z0-9_-]{43})$/;
window.addEventListener('hashchange', () => {
  if (sessionLink.test(location.hash)) location.reload();
});
const token = sessionLink.exec(location.hash)?.[1];
if (token) history.replaceState(null, '', location.pathname + location.search);

try {
  const response = await fetch('/api/session', token
    ? { method: 'POST', headers: { 'X-Connector-Session': token } }
    : {});
  if (!response.ok) throw new Error('Open the Board link printed by npm start.');
  await import('./board.mjs?v=claude-dot-settings-20261224');
  html.removeAttribute('data-local-loading');
} catch (error) {
  document.getElementById('local-launch-status').textContent = error.message;
}
