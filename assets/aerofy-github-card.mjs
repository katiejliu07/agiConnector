const aerofy = 'bf31d54280e50059123fa4ed66204591';

export function aerofyGitHubCard(board, request) {
  if (board !== aerofy) return () => {};
  const card = document.createElement('section');
  card.className = 'board-integration-card';
  card.hidden = true;
  const heading = document.createElement('h3');
  heading.textContent = 'GitHub';
  const repo = document.createElement('p');
  repo.textContent = 'JasonITB0/aerofy-evidence-review-hub · main';
  const status = document.createElement('p');
  status.setAttribute('role','status');
  const actions = document.createElement('div');
  actions.className = 'board-integration-actions';
  const buttons = [];
  let busy = false;
  let nextRead = 0;
  let owner = false;
  function button(label, action) {
    const item = document.createElement('button');
    item.className = 'button secondary';
    item.type = 'button';
    item.textContent = label;
    item.hidden = true;
    item.addEventListener('click',()=>run(action));
    buttons.push(item);
    return item;
  }
  const register = button('Connect GitHub','github-register');
  const install = button('Install GitHub App','github-install');
  const connect = button('Verify installation','github-connect');
  const refresh = button('Fetch now','github-fetch');
  const disconnect = button('Disconnect','github-disconnect');
  actions.append(register, install, connect, refresh, disconnect);
  card.append(heading, repo, status, actions);
  document.querySelector('.shared-integrations-overview')?.append(card);

  async function run(action) {
    if (busy || !owner) return;
    busy = true;
    buttons.forEach(item=>item.disabled=true);
    try {
      const result = await request(action);
      if (!owner) return;
      if (action==='github-register') {
        const url=new URL(result.url);
        if (url.origin!=='https://github.com' || url.pathname!=='/settings/apps/new') throw Error('Unexpected GitHub registration link.');
        const form=document.createElement('form');
        const input=document.createElement('input');
        form.method='post'; form.action=url.href;
        input.type='hidden'; input.name='manifest'; input.value=JSON.stringify(result.manifest);
        form.append(input); card.append(form); form.submit();
        return;
      }
      if (action==='github-install') {
        const url=new URL(result.installUrl);
        if (url.origin!=='https://github.com' || !/^\/apps\/[a-z0-9-]+\/installations\/new$/.test(url.pathname)) throw Error('Unexpected GitHub installation link.');
        location.assign(url.href);
        return;
      }
      const connected = result.status==='connected';
      register.hidden=result.status!=='setup-required';
      install.hidden = connect.hidden = connected || !result.installUrl;
      refresh.hidden = disconnect.hidden = !connected;
      if (result.status==='setup-required') status.textContent='Register a private App while signed into GitHub as JasonITB0.';
      else if (!connected) status.textContent='Install the app for this repository, then verify the installation.';
      else status.textContent=`Candidate ${result.candidateCommit.slice(0,12)} · checks every ${result.pollSeconds / 60} minutes.`;
      if (result.problem) status.textContent+=' '+result.problem;
      if (connected) {
        status.textContent+=result.deliveredCommit===result.candidateCommit
          ? ' Candidate delivered to Lightsail.' : ' Waiting for the Lightsail candidate worker.';
        const sync=result.sync;
        if (!sync || sync.mode==='disabled') status.textContent+=' Git sync is staged.';
        else {
          const phases={clean:'In sync with main',pending:'Pending local changes',pushed:'Pushed to main',conflict:'Conflict on Lightsail',stale:'Sync status is stale'};
          status.textContent+=' '+(phases[sync.phase] ?? 'Waiting for the sync worker')+'.';
        }
      }
      if (new URLSearchParams(location.search).get('github')==='setup-error' && !connected) {
        status.textContent=register.hidden ? 'Confirm that GitHub installed the App on only the Aerofy repository, then select Verify installation.' : 'Register a private App owned by JasonITB0, then try again.';
      }
    } catch (error) { if (owner) status.textContent=error.message; }
    finally { busy=false; buttons.forEach(item=>item.disabled=false); }
  }
  let returned = false;
  return role => {
    owner=role==='owner';
    card.hidden=!owner;
    if (owner && !returned && ['connected','setup-error'].includes(new URLSearchParams(location.search).get('github'))) {
      returned=true;
      queueMicrotask(()=>document.getElementById('integrations-tab')?.click());
    }
    if (owner && Date.now()>=nextRead && !busy) {
      nextRead=Date.now()+30000;
      run('github-status');
    }
  };
}
