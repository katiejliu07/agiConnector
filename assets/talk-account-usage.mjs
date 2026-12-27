import { workerRequest } from './worker-api.mjs';

const marks = { chatgpt: 'openai', claude: 'claude' };
const svgNamespace = 'http://www.w3.org/2000/svg';
const updateInterval = 45_000;

function circle(classes) {
  const node = document.createElementNS(svgNamespace, 'circle');
  node.setAttribute('class', classes);
  node.setAttribute('cx', '16');
  node.setAttribute('cy', '16');
  node.setAttribute('r', '13.5');
  node.setAttribute('pathLength', '100');
  return node;
}

export function talkAccountUsage(getUsage = (board, signal) =>
  workerRequest('/boards/' + encodeURIComponent(board) + '/claude-accounts', { signal })) {
  const strip = document.createElement('div');
  strip.className = 'talk-account-usage';
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', 'Account usage');
  strip.hidden = true;

  const details = document.createElement('div');
  details.className = 'talk-account-usage-details';
  details.popover = 'auto';
  const title = document.createElement('strong');
  const status = document.createElement('p');
  details.append(title, status);
  let session;
  let timer;
  let rendered = '';

  function render(accounts) {
    const snapshot = JSON.stringify(accounts);
    if (snapshot === rendered) return;
    rendered = snapshot;
    details.hidePopover();
    strip.replaceChildren();
    for (const account of accounts) {
      const mark = Object.hasOwn(marks, account?.provider) && marks[account.provider];
      if (!mark || typeof account.name !== 'string') continue;
      const remaining = Number.isFinite(account.used) && account.used >= 0 && account.used <= 100
        ? 100 - account.used : null;
      const text = account.reconnect ? 'Sign in again'
        : remaining === null ? 'Usage unavailable'
        : new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 }).format(remaining / 100) + ' remaining';
      const ring = document.createElement('button');
      ring.type = 'button';
      ring.className = 'talk-account-ring';
      ring.dataset.provider = account.provider;
      ring.dataset.unknown = String(remaining === null);
      ring.setAttribute('aria-label', account.name + ', ' + text);
      ring.title = account.name + ' · ' + text;

      const chart = document.createElementNS(svgNamespace, 'svg');
      chart.setAttribute('viewBox', '0 0 32 32');
      chart.setAttribute('aria-hidden', 'true');
      chart.append(circle('talk-account-ring-track'));
      if (remaining > 0) {
        const fill = circle('talk-account-ring-fill');
        fill.setAttribute('stroke-dasharray', remaining + ' 100');
        fill.setAttribute('transform', 'rotate(-90 16 16)');
        chart.append(fill);
      }
      const logo = document.createElement('span');
      logo.className = 'talk-account-ring-logo';
      logo.setAttribute('aria-hidden', 'true');
      if (mark === 'claude') {
        const image = document.createElement('img');
        image.src = new URL('./talk-usage-claude.svg', import.meta.url);
        image.alt = '';
        logo.append(image);
      }
      ring.append(chart, logo);
      ring.addEventListener('click', () => {
        title.textContent = account.name;
        status.textContent = text;
        details.showPopover();
        const anchor = ring.getBoundingClientRect();
        const width = details.getBoundingClientRect().width;
        details.style.left = Math.max(8, Math.min(
          anchor.left + (anchor.width - width) / 2, window.innerWidth - width - 8
        )) + 'px';
        details.style.bottom = window.innerHeight - anchor.top + 7 + 'px';
      });
      strip.append(ring);
    }
    strip.hidden = strip.childElementCount === 0;
  }

  async function refresh(active) {
    let delay = updateInterval;
    try {
      const data = await getUsage(active.board, active.controller.signal);
      if (session !== active) return;
      render(Array.isArray(data.usage_accounts) ? data.usage_accounts : []);
      if (data.usage_checking) delay = 2_000;
    } catch {
      if (session === active) render([]);
    } finally {
      if (session === active) timer = setTimeout(() => { void refresh(active); }, delay);
    }
  }

  function close() {
    session?.controller.abort();
    session = undefined;
    clearTimeout(timer);
    render([]);
  }

  return {
    strip, details, close,
    open(board) {
      if (session?.board === board) return;
      close();
      const active = { board, controller: new AbortController() };
      session = active;
      void refresh(active);
    }
  };
}
