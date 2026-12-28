const endpoint = '/board/api/human-chat/';
const narrow = '(max-width: 1060px)';
const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });

function element(tag, text = '', className = '') {
  const item = document.createElement(tag);
  item.textContent = text;
  item.className = className;
  return item;
}

function button(label, className) {
  const item = element('button', label, className);
  item.type = 'button';
  return item;
}

async function request(board, query = '', data, signal) {
  const sent = data !== undefined;
  const response = await fetch(endpoint + encodeURIComponent(board) + query, {
    credentials: 'same-origin', cache: 'no-store', signal,
    method: sent ? 'POST' : 'GET',
    headers: sent ? { 'Content-Type':'application/json', 'X-Lambda-Request':'1' } : {},
    body: sent ? JSON.stringify(data) : undefined
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(Error(value.error || 'People chat is unavailable.'), { status: response.status });
  return value;
}

export function createPeopleChat(root, transport = request, prepareBoard) {
  const listener = new AbortController();
  const watch = (target, name, action) => target.addEventListener(name, action, { signal: listener.signal });
  const media = matchMedia(narrow);
  const toggle = button('People', 'talk-people-toggle');
  toggle.hidden = true;
  toggle.setAttribute('aria-controls','talk-people');
  toggle.setAttribute('aria-expanded','false');
  const panel = element('aside', '', 'talk-people-panel');
  panel.id = 'talk-people';
  panel.setAttribute('aria-labelledby','talk-people-title');
  panel.hidden = true;
  const top = element('header', '', 'talk-people-top');
  const title = element('h2', 'People chat');
  title.id = 'talk-people-title';
  const hide = button('Close', 'talk-people-close');
  hide.setAttribute('aria-label', 'Close People chat');
  top.append(title, hide);
  const older = button('Earlier messages', 'talk-people-earlier');
  older.hidden = true;
  const transcript = element('div', '', 'talk-people-scroll');
  transcript.tabIndex = 0;
  transcript.setAttribute('aria-label','Human conversation');
  const welcome = element('p', 'Start a conversation with people on this board.', 'talk-people-empty');
  const list = element('ol', '', 'talk-people-list');
  list.setAttribute('aria-label','People chat messages');
  list.setAttribute('aria-live','polite');
  transcript.append(older, welcome, list);
  const form = element('form', '', 'talk-people-form');
  const feedback = element('p', '', 'talk-people-feedback');
  feedback.setAttribute('role','status');
  const controls = element('div', '', 'talk-people-compose');
  const textbox = element('textarea');
  textbox.rows = 2;
  textbox.maxLength = 4000;
  textbox.placeholder = 'Message people';
  textbox.setAttribute('aria-label','Message people');
  const send = element('button','Send','button primary');
  send.type = 'submit';
  controls.append(textbox,send);
  form.append(feedback,controls);
  panel.append(top,transcript,form);
  root.append(panel,toggle);

  let board, session, pending, timer;
  let heldView = false;
  let open = false;
  let more = false;
  let sent = false;
  let ready = false;
  let draft = { text:'', client:null };
  const messages = new Map();

  function draftKey() {
    return 'lambda-board:people:draft:' + encodeURIComponent(board) + ':' + encodeURIComponent(session.id);
  }
  function saveDraft() {
    if (!session) return;
    try { localStorage.setItem(draftKey(),JSON.stringify(draft)); } catch {}
  }
  function selectSender(me) {
    if (!me?.id) throw Error('The signed-in account is unavailable.');
    if (session?.id !== me.id) {
      const different = Boolean(session);
      session = me;
      if (different) { messages.clear(); list.replaceChildren(); more = sent = ready = false; }
      try { draft = JSON.parse(localStorage.getItem(draftKey())) || { text:'', client:null }; }
      catch { draft = { text:'', client:null }; }
      textbox.value = typeof draft.text === 'string' ? draft.text : '';
    }
  }

  function controlsState() {
    textbox.disabled = !session || !ready;
    send.disabled = textbox.disabled || sent || !textbox.value.trim();
    welcome.hidden = messages.size > 0 || !ready;
    older.hidden = !more;
    older.disabled = Boolean(pending);
  }

  function addMessages(items) {
    for (const item of items || []) {
      if (!Number.isSafeInteger(item?.id) || !item.author?.id || typeof item.text !== 'string' ||
          messages.has(item.id)) continue;
      const row = element('li','', 'talk-people-item');
      row.dataset.message = String(item.id);
      if (item.author.id === session?.id) row.dataset.mine = '';
      const metadata = element('header','', 'talk-people-author');
      const author = element('span',item.author.name,'talk-people-name');
      const time = element('time',timeFormat.format(item.created));
      time.dateTime = new Date(item.created).toISOString();
      metadata.append(author,time);
      row.append(metadata,element('p',item.text,'talk-people-text'));
      messages.set(item.id,row);
      const next = [...list.children].find(node => Number(node.dataset.message) > item.id);
      list.insertBefore(row,next || null);
    }
  }

  function visible() {
    return heldView && Boolean(board) && (!media.matches || open) && !document.hidden;
  }

  async function load(earlier = false) {
    const target = board;
    if (!visible() || pending) return;
    const abort = new AbortController();
    pending = abort;
    controlsState();
    const anchored = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 75;
    const oldHeight = transcript.scrollHeight;
    const edge = earlier ? list.firstElementChild : list.lastElementChild;
    const query = edge ? (earlier ? '?before=' : '?after=') + edge.dataset.message : '';
    let fetchAgain = false;
    try {
      const result = await transport(target,query,undefined,
        AbortSignal.any([abort.signal,AbortSignal.timeout(9000)]));
      if (abort.signal.aborted || target !== board) return;
      const switched = session && session.id !== result.me?.id;
      selectSender(result.me);
      if (switched && query) { fetchAgain = true; return; }
      addMessages(result.messages);
      if (earlier || !query) more = Boolean(result.more);
      else fetchAgain = Boolean(result.more);
      ready = true;
      feedback.textContent = '';
      controlsState();
      if (earlier) transcript.scrollTop += transcript.scrollHeight - oldHeight;
      else if (anchored || !query) transcript.scrollTop = transcript.scrollHeight;
    } catch (error) {
      if (abort.signal.aborted || target !== board) return;
      if (error.status === 401 || error.status === 403) {
        ready = more = sent = false;
        session = undefined;
        messages.clear();
        list.replaceChildren();
        textbox.value = '';
      }
      feedback.textContent = error.message;
    } finally {
      if (pending === abort) pending = undefined;
      controlsState();
      if (fetchAgain) void load();
    }
  }

  function updateVisibility() {
    const enabled = heldView && Boolean(board);
    root.classList.toggle('talk-people-enabled',enabled);
    toggle.hidden = !enabled || !media.matches;
    panel.hidden = !enabled || (media.matches && !open);
    toggle.setAttribute('aria-expanded',String(enabled && open));
    clearInterval(timer);
    if (!visible()) {
      pending?.abort();
      pending = undefined;
      return;
    }
    void load();
    timer = setInterval(load,2900);
  }

  function setBoard(id) {
    if (id === board) return;
    pending?.abort();
    pending = undefined;
    board = id;
    session = undefined;
    ready = more = sent = false;
    draft = { text:'', client:null };
    messages.clear();
    list.replaceChildren();
    textbox.value = feedback.textContent = '';
    controlsState();
    updateVisibility();
  }

  watch(toggle,'click',() => {
    open = !open;
    updateVisibility();
    if (open) hide.focus();
  });
  watch(hide,'click',() => {
    open = false;
    updateVisibility();
    toggle.focus();
  });
  watch(panel,'keydown',event => { if (media.matches && event.key === 'Escape') hide.click(); });
  watch(media,'change',updateVisibility);
  watch(document,'visibilitychange',updateVisibility);
  watch(older,'click',() => void load(true));
  watch(textbox,'input',() => {
    draft = { text:textbox.value, client:null };
    saveDraft();
    controlsState();
  });
  watch(textbox,'keydown',event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!send.disabled) form.requestSubmit();
    }
  });
  watch(form,'submit',async event => {
    event.preventDefault();
    if (send.disabled || sent || !session) return;
    const target = board;
    const id = session.id;
    const text = textbox.value.trim();
    const client = draft.client || crypto.randomUUID();
    draft = { text:textbox.value,client };
    saveDraft();
    sent = true;
    controlsState();
    try {
      await prepareBoard?.(target);
      await transport(target,'',{ as:id, client, text },AbortSignal.timeout(14000));
      if (board !== target || session?.id !== id) return;
      // A concurrent sender can have inserted lower IDs first. Pull the ordered range before advancing the cursor.
      if (draft.client === client) {
        draft = { text:'',client:null };
        textbox.value = '';
        saveDraft();
      }
      feedback.textContent = '';
      void load();
    } catch (error) {
      if (board === target && session?.id === id) feedback.textContent = error.message;
    } finally {
      if (board === target && session?.id === id) { sent = false; controlsState(); }
    }
  });

  controlsState();
  return {
    setBoard,
    setView(value) { heldView = value; updateVisibility(); },
    close() { listener.abort(); pending?.abort(); clearInterval(timer); panel.remove(); toggle.remove(); }
  };
}
