import { mountStudioAnnotations } from './studio-annotations.mjs?v=studio-comments';

const aerofyBoards = new Set([
  "0b0918d9-ca7a-44b2-9848-896321b52e0e",
  "bf31d54280e50059123fa4ed66204591",
]);
// Keep the original homepage canvas on a reviewed, immutable build while
// Studio browses and annotates the active site's ordinary preview.
const homepageEditor = '3df43236344ee88358e4c8013942325a7b0ccccd83dbed4301fbbde07de8ba70/#/design-studio';
const commentPrefix = "Aerofy Web Design comments on the redesigned homepage.";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function mountAerofyDesign({ root, tab, frame, onChange, status, canSendDesign }) {
  const terminal = document.getElementById("terminal-tab");
  const tabGroup = tab.parentElement;
  const originalNext = tab.nextSibling;
  const tools = root.querySelector(".web-dev-icon-actions");
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "button secondary web-dev-label-button";
  toggle.id = "web-dev-design-studio";
  toggle.hidden = true;
  toggle.title = "Open Design Studio";
  toggle.setAttribute("aria-label", "Design Studio");
  toggle.setAttribute("aria-pressed", "false");
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.classList.add("web-dev-icon");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M4 5h16v14H4zM9 5v14m0-5h11");
  icon.append(path);
  const label = document.createElement("span");
  label.textContent = "Design Studio";
  toggle.append(icon, label);
  tools?.prepend(toggle);

  const talk = document.getElementById("talk-view");
  const talkTab = document.getElementById("talk-tab");
  const dock = document.createElement("button");
  dock.type = "button";
  dock.className = "button secondary aerofy-design-talk-button";
  dock.hidden = true;
  dock.setAttribute("aria-controls", "talk-view");
  const chatIcon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  chatIcon.classList.add("web-dev-icon");
  chatIcon.setAttribute("viewBox", "0 0 24 24");
  chatIcon.setAttribute("aria-hidden", "true");
  const bubble = document.createElementNS("http://www.w3.org/2000/svg", "path");
  bubble.setAttribute("d", "M4 4h16v12H9l-5 4zM8 9h8m-8 3h5");
  chatIcon.append(bubble);
  dock.append(chatIcon);
  root.append(dock);

  let match = false;
  let active = false;
  let available = false;
  let editing = false;
  let homepage = false;
  let page = '/';
  let previousBoard;
  let talkOpen = false;
  const back = document.createElement('button');
  back.type = 'button';
  back.hidden = true;
  back.className = 'button secondary studio-return';
  back.textContent = 'Browse site';
  root.insertBefore(back, frame.parentElement);
  back.addEventListener('click', () => { homepage = false; onChange(); });

  function session(action, code, parts, channel, scope) {
    const request = { action, code, parts, channel, scope, board:previousBoard,
      result:{ok:false,error:'Talk is unavailable. Try again from the Aerofy board.'} };
    if (talk && talkTab && !talkTab.hidden) {
      talk.dispatchEvent(new CustomEvent('board:aerofy-design', {detail:request}));
    }
    return request.result;
  }

  function commentsSent() {
    talkOpen = true;
    showTalkDock();
    status('Design comments queued in Talk.');
  }

  const annotations = mountStudioAnnotations({root,frame,talk,
    session:(action,code,parts,scope) => session(action,code,parts,'site-annotations',scope),
    sent:() => {
      talkOpen = true;
      showTalkDock();
    }});
  annotations.onOriginal(() => { homepage = true; onChange(); });

  function showTalkDock() {
    const designVisible = match && active && editing;
    if (!designVisible) talkOpen = false;
    back.hidden = !designVisible || !homepage;
    annotations.update({ board:previousBoard, page, visible:designVisible && !homepage,
      legacy:available, canSend:Boolean(talkTab && !talkTab.hidden && canSendDesign()) });
    root.classList.toggle('studio-open',designVisible);
    const hasTalk = designVisible && talk && talkTab && !talkTab.hidden;
    if (!hasTalk) talkOpen = false;
    document.body.classList.toggle("aerofy-design-active", designVisible);
    document.body.classList.toggle("aerofy-design-talk-open", Boolean(hasTalk && talkOpen));
    dock.hidden = !hasTalk;
    dock.setAttribute("aria-expanded", String(talkOpen));
    dock.setAttribute("aria-label", talkOpen ? "Close Talk" : "Open Talk");
    dock.title = talkOpen ? "Close Talk" : "Open Talk";
    if (talk) talk.inert = Boolean(hasTalk && !talkOpen);
  }

  dock.addEventListener("click", () => {
    talkOpen = !talkOpen;
    showTalkDock();
  });
  talk?.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !talkOpen) return;
    talkOpen = false;
    showTalkDock();
    dock.focus();
  });
  const matches = (board) => aerofyBoards.has(board);

  toggle.addEventListener("click", () => {
    if (!available) return;
    editing = !editing;
    homepage = false;
    onChange();
  });

  window.addEventListener("message", (event) => {
    if (!match || !active || !editing || !homepage || event.source !== frame.contentWindow ||
        (event.origin !== "null" && event.origin !== location.origin) || event.data?.type !== "aerofy:design-session") return;
    const { id, action, code, parts } = event.data;
    if (typeof id !== "string" || !uuid.test(id) || !["load", "save", "send"].includes(action)) return;
    if (action === "save" && (typeof code !== "string" || code.length > 380_000 || !/^[\w-]+$/.test(code))) return;
    if (action === "send" && (!Array.isArray(parts) || parts.length < 1 || parts.length > 5 ||
      !parts.every((part) => part && typeof part.id === "string" && uuid.test(part.id) &&
        typeof part.text === "string" && part.text.startsWith(commentPrefix) && part.text.length <= 13_000))) return;
    const result = session(action,code,parts);
    if (action === 'send' && result.queued?.length) commentsSent();
    event.source.postMessage({ type: "aerofy:design-reply", id, result },
      event.origin === "null" ? "*" : event.origin);
  });

  return {
    matches,
    setVisible: (visible) => { active = visible; showTalkDock(); },
    isEditing: () => editing,
    homepageEditor: () => editing && homepage ? homepageEditor : null,
    update({ board, available:hasBuild, picked, visible }) {
      if (previousBoard !== board || !hasBuild) editing = homepage = false;
      previousBoard = board;
      match = matches(board);
      active = visible;
      available = match && hasBuild;
      page = picked;
      toggle.hidden = !available;
      toggle.setAttribute("aria-pressed", String(editing));
      toggle.setAttribute("aria-label", editing ? "Site preview" : "Design Studio");
      label.textContent = editing ? "Site preview" : "Design Studio";
      showTalkDock();
      toggle.title = editing ? "Return to the website preview" : "Open Design Studio";
      if (terminal && tabGroup && terminal.parentElement === tabGroup) {
        if (match && terminal.nextElementSibling !== tab) terminal.after(tab);
        else if (!match && terminal.nextElementSibling === tab) tabGroup.insertBefore(tab, originalNext);
      }
    },
  };
}
