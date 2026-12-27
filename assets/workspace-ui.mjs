import { isAgent } from './model.mjs';

// Shared presentation only. Capabilities and data transports belong to each deployment's backend adapter, never this module.
export const workspaceViews=Object.freeze([
  {id:'dashboard-tab',panel:'canvas-view',name:'Dashboard'},
  {id:'terminal-tab',panel:'terminal-view',name:'Terminal'},
  {id:'web-dev-tab',panel:'web-preview-view',name:'Web Design'},
  {id:'talk-tab',panel:'talk-view',name:'Talk'},
  {id:'integrations-tab',panel:'integrations-view',name:'Integrations'}
]);
function styles(){
  if(document.querySelector('[data-workspace-style]'))return;
  const link=document.createElement('link');link.rel='stylesheet';link.href=new URL('./board-surface.css',import.meta.url).href;link.dataset.workspaceStyle='';document.head.append(link);
}
export function workspaceModeTabs(nav=document.getElementById('view-tabs')){
  styles();nav.classList.add('workspace-mode-tabs');
  return workspaceViews.map(view=>{
    let button=document.getElementById(view.id);
    if(!button){button=document.createElement('button');button.id=view.id;button.type='button';button.setAttribute('role','tab');button.setAttribute('aria-controls',view.panel);}
    button.textContent=view.name;nav.append(button);return button;
  });
}
export function mountWorkspaceModes(onChange){
  const tabs=workspaceModeTabs();
  function open(id){
    const next=workspaceViews.find(view=>view.id===id);if(!next)return;
    for(const view of workspaceViews){const selected=view.id===id,button=document.getElementById(view.id);button.setAttribute('aria-selected',String(selected));button.tabIndex=selected?0:-1;document.getElementById(view.panel).hidden=!selected;}
    onChange?.(next);
  }
  for(const button of tabs){
    button.addEventListener('click',()=>open(button.id));
    button.addEventListener('keydown',event=>{const direction=event.key==='ArrowRight'?1:event.key==='ArrowLeft'?-1:0;if(!direction)return;event.preventDefault();const next=tabs[(tabs.indexOf(button)+direction+tabs.length)%tabs.length];open(next.id);next.focus();});
  }
  open('dashboard-tab');return {open};
}
export function mountCanvasShortcuts(stage,{add,edit}){
  styles();const panel=document.createElement('div');panel.className='canvas-primary-tools';panel.setAttribute('role','group');panel.setAttribute('aria-label','Canvas modes');
  for(const [tool,label,key] of [['select','Cursor','V'],['pan','Pan','H'],['pen','Draw','P']]){
    const button=document.createElement('button');button.type='button';button.className='chrome-button';button.dataset.tool=tool;button.title=label+' ('+key+')';button.setAttribute('aria-label',label);button.setAttribute('aria-keyshortcuts',key);panel.append(button);
  }
  const action=(name,label,text,callback)=>{const button=document.createElement('button');button.type='button';button.dataset.canvasAction=name;button.className='chrome-button';button.textContent=text;button.title=label;button.setAttribute('aria-label',label);button.addEventListener('click',callback);panel.append(button);return button;};
  const create=action('add','New architecture node','+',add),rename=action('edit','Edit selected card','✎',edit);
  stage.parentElement.append(panel);
  return {buttons:[...panel.querySelectorAll('[data-tool]')],update(count,editable){create.disabled=!editable;rename.disabled=!editable||count!==1;panel.querySelector('[data-tool="pen"]').disabled=!editable;}};
}
export function diagramTextPatch(item,title,notes){
  // Labels are presentation metadata. Never rename a managed execution ID, model, provider, run or worker through a diagram edit.
  return {notes,...(isAgent(item)?{}:{title}),values:{...item.values,...(isAgent(item)?{diagram_title:title}:{})}};
}
