const routeFormat = /^\/(?:[\w.-]+\/)*[\w.-]*$/;
const noteId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const position = value => Number.isFinite(value) && value >= 0 && value <= 1e7;
const percent = (part, whole) => Math.min(100, Math.max(0, Math.round(part / whole * 1000) / 10));
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle:'medium', timeStyle:'short' });

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function control(text, className = 'button secondary') {
  const button = element('button', className, text);
  button.type = 'button';
  return button;
}

export function mountStudioAnnotations({ root, frame, talk, session, sent }) {
  const bar = element('div','studio-tools');
  const routeLabel = element('span','studio-route');
  const place = control('Comment');
  place.title = 'Turn on Comment mode to place pins by clicking the page.';
  const notesButton = control('Comments');
  const original = control('Edit homepage');
  bar.append(routeLabel,place,notesButton,original);
  const viewport = frame.parentElement;
  root.insertBefore(bar,viewport);

  const pins = element('div','studio-pins');
  const panel = element('aside','studio-notes');
  panel.setAttribute('aria-label','Design comments');
  const header = element('header','studio-notes-heading');
  const closeList = control('Close');
  header.append(element('h3','','Comments'),closeList);
  const list = element('ul','studio-notes-list');
  const sendDrafts = control('Send drafts to Talk','button primary');
  panel.append(header,list,sendDrafts);

  const card = element('form','studio-note-card');
  card.setAttribute('aria-label','Pinned comment');
  const message = element('textarea');
  message.setAttribute('aria-label','Design comment');
  message.placeholder = 'Describe the website change';
  message.maxLength = 1800;
  message.required = true;
  const body = element('p','studio-note-body');
  const receipt = element('p','studio-note-status');
  receipt.setAttribute('role','status');
  const actions = element('div','studio-note-actions');
  const saveDraft = control('Save draft');
  const send = control('Send to Talk','button primary');
  send.type = 'submit';
  const remove = control('Delete comment');
  const closeCard = control('Close');
  closeCard.setAttribute('aria-label','Close comment');
  actions.append(send,saveDraft,remove,closeCard);
  card.append(message,body,receipt,actions);
  const notice = element('p','studio-note-notice');
  notice.setAttribute('role','status');
  bar.append(notice);
  viewport.append(pins,panel,card);

  let visible = false, placing = false, panelOpen = false, legacy = false, canSend = false;
  let board, scope, page = '/', geometry, active, notes;
  let delivery = {};
  const pinNodes = new Map();
  const draftPin = element('span','studio-pin studio-pin-draft','+');
  draftPin.setAttribute('aria-hidden','true');

  function track() {
    frame.contentWindow?.postMessage({type:'lambda:studio-track',active:visible,placing},'*');
  }

  function setMode(value) {
    if (placing === value) return;
    placing = value;
    track();
  }

  function persist(next) {
    const saved = session('save',JSON.stringify(next),undefined,scope).ok;
    if (saved) notes = next;
    notice.textContent = saved ? '' : 'This browser could not save your comments.';
    return saved;
  }

  function describe(note) {
    const result = delivery[note.id] || {};
    const time = note.deliveredAt || result.deliveredAt;
    if (time) return 'Delivered to Talk · ' + dateFormat.format(time);
    if (result.status === 'delivered' || result.status === 'seen') return 'Delivered to Talk';
    if (result.status === 'failed' || result.status === 'blocked') {
      return result.error || 'Talk could not deliver this comment.';
    }
    if (result.status) return result.error || 'Waiting for Talk delivery…';
    return note.sent ? 'Delivery unconfirmed' : 'Draft';
  }

  function isUnsent(note) {
    return !note.sent && !note.deliveredAt && !delivery[note.id];
  }

  function positionPin(node, note) {
    const left = geometry.width * note.x / 100 - geometry.left;
    const top = geometry.height * note.y / 100 - geometry.top;
    node.hidden = left < 0 || top < 0 || left > frame.clientWidth || top > frame.clientHeight;
    node.style.left = frame.offsetLeft + left + 'px';
    node.style.top = frame.offsetTop + top + 'px';
  }

  function positionCard(pin) {
    card.hidden = !pin || pin.hidden;
    if (card.hidden) return;
    const x = parseFloat(pin.style.left);
    const y = parseFloat(pin.style.top);
    const gap = 20;
    const edge = 8;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    const fitsRight = x + gap + card.offsetWidth <= width - edge;
    const fitsLeft = x - gap - card.offsetWidth >= edge;
    const left = fitsRight ? x + gap : fitsLeft ? x - gap - card.offsetWidth
      : Math.max(edge,Math.min(x,width - card.offsetWidth - edge));
    const top = fitsRight || fitsLeft ? y - 14
      : y + gap + card.offsetHeight <= height - edge ? y + gap : y - gap - card.offsetHeight;
    card.style.left = left + 'px';
    card.style.top = Math.max(edge,Math.min(top,height - card.offsetHeight - edge)) + 'px';
  }

  function render() {
    bar.hidden = !visible;
    original.hidden = !legacy;
    routeLabel.textContent = page;
    place.setAttribute('aria-pressed',String(placing));
    notesButton.setAttribute('aria-expanded',String(panelOpen));
    const onPage = notes?.filter(note => note.page === page) || [];
    notesButton.textContent = 'Comments · ' + onPage.length;
    pins.hidden = !visible;
    panel.hidden = !visible || !panelOpen;
    sendDrafts.hidden = !canSend || !notes?.some(isUnsent);
    const current = new Set(onPage.map(note => note.id));
    for (const [id,node] of pinNodes) {
      if (current.has(id)) continue;
      node.remove();
      pinNodes.delete(id);
    }
    onPage.forEach((note,index) => {
      let pin = pinNodes.get(note.id);
      if (!pin) {
        pin = control('','studio-pin');
        pinNodes.set(note.id,pin);
        pins.append(pin);
        pin.addEventListener('click',() => openSaved(note.id));
      }
      pin.textContent = String(index + 1);
      pin.setAttribute('aria-label','View comment ' + (index + 1));
      pin.setAttribute('aria-expanded',String(active?.id === note.id));
      pin.hidden = !geometry;
      if (geometry) positionPin(pin,note);
    });

    if (panelOpen) {
      list.replaceChildren(...onPage.map((note,index) => {
        const item = element('li');
        const select = control('Comment ' + (index + 1));
        select.addEventListener('click',() => openSaved(note.id));
        item.append(select,element('p','',note.text),element('small','',describe(note)));
        return item;
      }));
    }

    draftPin.remove();
    if (!visible || !geometry || !active || active.page !== page) {
      card.hidden = true;
      return;
    }
    const note = active.id ? notes.find(note => note.id === active.id) : null;
    const draft = !active.id;
    message.hidden = !draft;
    message.required = draft;
    body.hidden = draft;
    body.textContent = note?.text || '';
    const result = note && delivery[note.id];
    receipt.textContent = note ? describe(note) : '';
    saveDraft.hidden = !draft;
    remove.hidden = draft;
    send.hidden = !canSend || Boolean(note?.deliveredAt || result && result.status !== 'blocked');
    send.textContent = note?.sent || result ? 'Retry delivery' : 'Send to Talk';
    if (draft) {
      pins.append(draftPin);
      positionPin(draftPin,active);
    }
    positionCard(draft ? draftPin : pinNodes.get(active.id));
  }

  function closeEditor() {
    const pin = pinNodes.get(active?.id);
    active = null;
    message.value = '';
    render();
    (pin && !pin.hidden ? pin : place).focus();
  }

  function storeDraft() {
    const text = message.value.trim();
    if (!active || active.id || !text) return false;
    const note = { ...active,id:crypto.randomUUID(),text,sent:false };
    if (!persist([...notes,note])) return false;
    active = note;
    message.value = '';
    return true;
  }

  function keepDraft() {
    return !active || active.id || !message.value.trim() || storeDraft();
  }

  function openSaved(id) {
    if (!keepDraft()) return;
    active = notes.find(note => note.id === id);
    panelOpen = false;
    const pin = pinNodes.get(id);
    if (active && pin?.hidden && geometry) {
      frame.contentWindow?.postMessage({type:'lambda:studio-reveal',x:active.x,y:active.y},'*');
    }
    render();
    if (!card.hidden) closeCard.focus({preventScroll:true});
  }

  function syncTalk() {
    if (!visible) return;
    let reply = session('status',undefined,notes?.map(note => note.id));
    if (!reply.ok) return;
    let changed = false;
    if (!notes || scope !== reply.scope) {
      const saved = session('load');
      let value;
      try { value = JSON.parse(saved.code); } catch {}
      notes = Array.isArray(value) ? value.filter(note => note && noteId.test(note.id) &&
        typeof note.page === 'string' && routeFormat.test(note.page) &&
        typeof note.text === 'string' && position(note.x) && note.x <= 100 && position(note.y) && note.y <= 100) : [];
      active = null;
      message.value = '';
      scope = reply.scope;
      reply = session('status',undefined,notes.map(note => note.id));
      changed = true;
    }
    if (JSON.stringify(delivery) !== JSON.stringify(reply.delivery)) {
      delivery = reply.delivery || {};
      const next = notes.map(note => delivery[note.id]?.deliveredAt && !note.deliveredAt
        ? { ...note, deliveredAt:delivery[note.id].deliveredAt } : note);
      if (next.some((note,index) => note !== notes[index])) persist(next);
      changed = true;
    }
    if (changed) render();
  }

  frame.addEventListener('load',() => {
    geometry = null;
    track();
    render();
  });
  const resize = new ResizeObserver(render);
  resize.observe(viewport);
  resize.observe(frame);
  window.addEventListener('message',event => {
    const data = event.data;
    if (!visible || event.source !== frame.contentWindow || event.origin !== 'null') return;
    if (data?.type === 'lambda:studio-escape') {
      escape();
      return;
    }
    if (!['lambda:studio-position','lambda:studio-pin'].includes(data?.type) ||
        typeof data.path !== 'string' || data.path.length > 220 || !routeFormat.test(data.path) ||
        ![data.left,data.top,data.width,data.height].every(position) || !data.width || !data.height) return;
    page = data.path;
    geometry = data;
    if (placing && data.type === 'lambda:studio-pin' &&
        [data.x,data.y].every(position) && data.x <= frame.clientWidth && data.y <= frame.clientHeight) {
      syncTalk();
      if (!notes) notice.textContent = 'Talk is loading. Try again in a moment.';
      else if (keepDraft()) {
        active = { page,x:percent(data.x + data.left,data.width),y:percent(data.y + data.top,data.height) };
        panelOpen = false;
        render();
        message.focus({preventScroll:true});
        return;
      }
    }
    render();
  });

  place.addEventListener('click',() => {
    setMode(!placing);
    render();
  });
  notesButton.addEventListener('click',() => {
    if (!panelOpen && !keepDraft()) return;
    panelOpen = !panelOpen;
    if (panelOpen) active = null;
    render();
  });
  closeList.addEventListener('click',() => { panelOpen = false; render(); notesButton.focus(); });
  closeCard.addEventListener('click',closeEditor);
  function escape() {
    if (active) closeEditor();
    else if (panelOpen) closeList.click();
    else if (placing) place.click();
  }
  root.addEventListener('keydown',event => {
    if (event.key === 'Escape') escape();
  });
  saveDraft.addEventListener('click',() => { if (storeDraft()) closeEditor(); });
  remove.addEventListener('click',() => {
    if (active?.id && persist(notes.filter(note => note.id !== active.id))) closeEditor();
  });
  function sendNotes(selected) {
    const parts = selected.map(note => ({
      id:note.id, text:'Website feedback from Design Studio\n\nPage ' + note.page +
        ' · ' + note.x + '% across, ' + note.y + '% down\n\n' + note.text
    }));
    const result = session('send',null,parts,scope);
    syncTalk();
    if (result.queued?.length) sent();
    notice.textContent = result.ok ? '' : result.error || 'Talk could not queue all selected comments. Your drafts are saved.';
    render();
  }
  sendDrafts.addEventListener('click',() => sendNotes(notes.filter(isUnsent)));
  card.addEventListener('submit',event => {
    event.preventDefault();
    if (!active || !canSend || !active.id && !storeDraft()) return;
    sendNotes([active]);
  });
  talk?.addEventListener('board:aerofy-design-change',syncTalk);

  return {
    onOriginal(handler) { original.addEventListener('click',handler); },
    update(next) {
      const wasVisible = visible;
      const changedBoard = board !== next.board;
      visible = next.visible;
      legacy = next.legacy;
      canSend = Boolean(talk && next.canSend);
      if (changedBoard || wasVisible && !visible) {
        if (!changedBoard) keepDraft();
        board = next.board;
        notes = scope = geometry = active = null;
        delivery = {};
        message.value = '';
        notice.textContent = '';
        panelOpen = false;
        setMode(false);
      }
      if (!geometry) page = next.page;
      if (visible) syncTalk();
      if (wasVisible !== visible) track();
      render();
    }
  };
}
