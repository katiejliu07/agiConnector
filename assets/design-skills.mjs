const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1, minimumFractionDigits: 1 });

function element(tag, className, label) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (label) node.textContent = label;
  return node;
}

export function mountDesignSkills(root, { load, setSkill }) {
  const heading = element('h3', '', 'Web Design Skills');
  heading.id = root.id + '-title';
  const source = element('p', 'design-skills-caption', 'Ranked by skills.sh installs, measured December 12, 2026.');
  const header = element('header', 'design-skills-header');
  const description = element('div');
  description.append(heading, source);
  const count = element('span', 'design-skills-count');
  header.append(description, count);
  const list = element('ol', 'design-skills-list');
  const status = element('p', 'design-skills-status');
  status.setAttribute('role', 'status');
  const controls = new Map();
  const pending = new Set();
  let selected = new Set();
  let editable = false;

  function render() {
    count.textContent = selected.size + ' selected';
    for (const [id, switchInput] of controls) {
      switchInput.checked = selected.has(id);
      switchInput.disabled = !editable;
      switchInput.setAttribute('aria-busy', String(pending.has(id)));
    }
  }

  description.append(status);
  root.replaceChildren(header, list);
  status.textContent = 'Loading web design skills…';
  render();
  load().then(state => {
    for (const skill of state.catalogue) {
      const row = element('li', 'design-skill');
      const text = element('div', 'design-skill-text');
      const title = element('h3', '', skill.title);
      const summary = element('p', '', skill.summary);
      summary.id = root.id + '-' + skill.id;
      text.append(title, summary);

      const installs = element('a', 'design-skill-installs', compact.format(skill.installs) + ' installs');
      installs.href = 'https://www.skills.sh/' + skill.repository + '/' + skill.id;
      installs.target = '_blank';
      installs.rel = 'noopener noreferrer';
      installs.setAttribute('aria-label', skill.title + ', ' + installs.textContent + ' on skills.sh');

      const label = element('label', 'design-skill-switch');
      const input = element('input');
      input.type = 'checkbox';
      input.setAttribute('role', 'switch');
      input.setAttribute('aria-label', skill.title);
      input.setAttribute('aria-describedby', summary.id);
      label.append(input, element('span'));
      controls.set(skill.id, input);

      input.addEventListener('change', async () => {
        if (!editable || pending.has(skill.id)) {
          render();
          return;
        }
        const next = input.checked;
        pending.add(skill.id);
        if (next) selected.add(skill.id);
        else selected.delete(skill.id);
        render();
        try {
          await setSkill(skill.id, next);
          status.textContent = skill.title + (next ? ' selected.' : ' deselected.');
        } catch {
          if (next) selected.delete(skill.id);
          else selected.add(skill.id);
          status.textContent = 'Couldn’t save ' + skill.title + '. Try again.';
        } finally {
          pending.delete(skill.id);
          render();
        }
      });
      row.append(text, installs, label);
      list.append(row);
    }
    selected = new Set(state.selected.filter(id => controls.has(id)));
    editable = state.editable;
    status.textContent = editable ? 'Selections are saved for this board.' : '';
    render();
  }).catch(() => {
    status.textContent = 'Skill preferences are unavailable. Reload to try again.';
  });
}
