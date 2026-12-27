import { loadProfiles, profileLabel } from './local-accounts.mjs';

export function createLocalTeam() {
  const dialog = document.createElement('dialog');
  dialog.className = 'talk-dot-dialog talk-team-dialog';
  dialog.setAttribute('aria-labelledby', 'talk-team-title');
  dialog.innerHTML = `<form>
    <h2 id="talk-team-title">Run a team under Root</h2>
    <label>Goal<textarea name="goal" required rows="3" maxlength="12000"></textarea></label>
    <div class="talk-team-roles"></div>
    <button class="button secondary" type="button" data-add>Add a worker assignment</button>
    <p class="talk-dot-status" role="status"></p>
    <div class="talk-dot-actions">
      <button class="button secondary" type="button" data-cancel>Cancel</button>
      <button class="button primary" type="submit">Run team</button>
    </div>
  </form>`;
  const form = dialog.querySelector('form');
  const rows = form.querySelector('.talk-team-roles');
  const add = form.querySelector('[data-add]');
  const feedback = form.querySelector('[role="status"]');
  let profiles = [];
  let session;

  add.addEventListener('click', () => {
    if (rows.children.length >= 4) return;
    const row = document.createElement('fieldset');
    row.className = 'talk-dot-model-fields';
    row.innerHTML = `<label>Worker role<input name="title" maxlength="80" required></label>
      <label>Assignment<textarea name="task" rows="2" maxlength="3500" required></textarea></label>
      <label>Account<select name="accountId"></select></label>
      <button class="button secondary" type="button">Remove worker</button>`;
    row.querySelector('select').append(new Option('Use Root’s account', ''),
      ...profiles.map(profile => new Option(profileLabel(profile), profile.id)));
    row.querySelector('button').addEventListener('click', () => {
      row.remove();
      add.disabled = false;
      add.focus();
    });
    rows.append(row);
    add.disabled = rows.children.length >= 4;
    row.querySelector('input').focus();
  });
  form.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
  form.addEventListener('submit', event => {
    event.preventDefault();
    const goal = form.elements.goal.value.trim();
    if (!goal) { feedback.textContent = 'Enter the team’s goal.'; return; }
    const team = [...rows.children].map(row => ({
      title: row.querySelector('input').value.trim(),
      task: row.querySelector('textarea').value.trim(),
      accountId: row.querySelector('select').value,
    }));
    if (team.some(row => !row.title || !row.task)) { feedback.textContent = 'Fill in each role and assignment.'; return; }
    if (session(goal, team.length ? team : undefined)) dialog.close();
    else feedback.textContent = 'The team request could not be saved to Talk.';
  });

  return {
    element: dialog,
    async open(draft, submit) {
      form.reset();
      rows.replaceChildren();
      feedback.textContent = 'Loading accounts…';
      profiles = [];
      session = submit;
      add.disabled = true;
      form.elements.goal.value = draft.replace(/^\/team\s*/i, '');
      dialog.showModal();
      try {
        const available = await loadProfiles();
        if (session !== submit || !dialog.open) return;
        profiles = available.filter(profile => profile.state === 'connected');
        feedback.textContent = '';
      } catch (error) {
        if (session === submit && dialog.open) feedback.textContent = error.message;
      } finally {
        if (session === submit && dialog.open) add.disabled = false;
      }
    },
  };
}
