(() => {
  const $=id=>document.getElementById(id);
  const switcher=$('gateway-switcher'),menu=$('gateway-menu'),options=$('gateway-options'),dialog=$('gateway-dialog'),list=$('gateway-list'),confirmDialog=$('gateway-confirm');
  const search=$('gateway-search'),more=$('gateway-options-more'),listSearch=$('gateway-list-search'),listStatus=$('gateway-list-status'),pager=$('gateway-pager');
  const NETWORK_APPS=['terminal','chirpstack'],CENTRAL_NAME='Central server';
  // Central can serve thousands or millions of gateways, so this page never loads them all:
  // the menu and the management list each fetch one page, filtered on the server.
  const MENU_PAGE=50,MENU_MAX=200,LIST_PAGE=25,TOKEN_LIFETIME=30*60000;
  // The target belongs to this tab only (sessionStorage): other tabs keep their own gateway or central.
  const TARGET_KEY='m3tering.console.target';
  const loadTarget=()=>{try{return sessionStorage.getItem(TARGET_KEY)||null;}catch{return null;}};
  let selected=loadTarget(),current=null,summary=null;
  let menuItems=[],menuLimit=MENU_PAGE,menuHasMore=false,menuLoaded=false,menuSeq=0;
  let listItems=[],listOffset=0,listHasMore=false,listLoaded=false,listSeq=0;
  let editing=null,focusRename=false,tokenTimer=null,polling=false;
  // Terminal and ChirpStack name this tab's target in their addresses; "central" means the central server.
  window.ConsoleTarget=()=>selected||'central';
  function applyTarget(){
    try{if(selected)sessionStorage.setItem(TARGET_KEY,selected);else sessionStorage.removeItem(TARGET_KEY);}catch{/* still works for this page */}
    const frame=$('chirpstack-frame'),src=`/chirpstack/~${encodeURIComponent(selected||'central')}/`;
    // Unload the previous target's ChirpStack; the next launch loads this one.
    if(frame&&frame.dataset.src!==src){frame.dataset.src=src;if(frame.hasAttribute('src')){frame.src='about:blank';frame.removeAttribute('src');}}
    // Apps that show per-gateway data (such as Streamr) refresh for the new target.
    document.dispatchEvent(new CustomEvent('console:target',{detail:{target:selected||'central'}}));
  }
  const openUpdates=new Set();
  // Updates: the newest published build, and the gateways ticked for "Update selected" (kept across pages).
  let release=null;const chosen=new Set();
  const UPDATE_LABELS={available:'Update available',current:'Up to date',unknown:'Build unknown',pending:'Updating…',disabled:'Updates off'};
  const UPDATE_HINTS={available:'A newer build is published',current:'Runs the latest build',unknown:'This gateway does not report its build yet; updating it makes it report one',
    pending:'An update is on its way or in progress',disabled:'Remote updates are turned off on this gateway (REMOTE_UPDATES_ENABLED=false in its .env), or it has not reported in yet'};
  const updatable=g=>g.enrolled&&!g.revoked&&['available','unknown'].includes(g.updateState);
  const build=image=>image?image.split('@sha256:')[1].slice(0,12):'';

  const error=message=>{$('gateway-error').textContent=message||'';};
  async function api(path,body){
    const response=await fetch(path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
    if(response.status===401){location.assign('/login');throw new Error('Session expired.');}
    const result=await response.json().catch(()=>({}));
    if(!response.ok){const failure=new Error(result.error||'Gateway request failed.');failure.status=response.status;throw failure;}
    return result;
  }
  const query=params=>new URLSearchParams(Object.entries(params).filter(([,value])=>value!==''&&value!==undefined&&value!==null)).toString();
  // Small DOM builder; all user-provided text goes through textContent.
  function el(tag,props={},...children){
    const node=document.createElement(tag);
    for(const [key,value] of Object.entries(props)){
      if(value===undefined||value===false)continue;
      if(key==='class')node.className=value;else if(key==='text')node.textContent=value;
      else if(key.startsWith('on'))node[key]=value;else if(key in node&&key!=='list')node[key]=value;else node.setAttribute(key,value===true?'':value);
    }
    node.append(...children.filter(child=>child!==null&&child!==undefined&&child!==false));return node;
  }
  const count=value=>Number(value||0).toLocaleString();
  function ago(time){
    if(!time)return 'Never connected';
    const seconds=Math.max(0,Math.round((Date.now()-time)/1000));
    if(seconds<60)return 'Seen just now';if(seconds<3600)return `Seen ${Math.round(seconds/60)} min ago`;
    if(seconds<86400)return `Seen ${Math.round(seconds/3600)} h ago`;return `Seen ${Math.round(seconds/86400)} d ago`;
  }
  function state(g){
    if(g.revoked)return ['revoked','Access revoked'];
    if(!g.enrolled)return ['pending','Waiting to connect'];
    return g.online?['online','Online']:['offline','Offline'];
  }
  function confirmAction({title,body,action}){
    $('gateway-confirm-title').textContent=title;$('gateway-confirm-body').textContent=body;$('gateway-confirm-action').textContent=action;
    confirmDialog.returnValue='';confirmDialog.showModal();
    return new Promise(resolve=>confirmDialog.addEventListener('close',()=>resolve(confirmDialog.returnValue==='confirm'),{once:true}));
  }
  async function run(work){
    error('');
    try{await work();}catch(e){error(e.message);}
    // A change can affect every view: the selected gateway, the menu and the list.
    await refresh({menu:menuLoaded,list:true});retitle();
  }

  function title(id){
    const win=$(id);if(!win)return;
    // With no gateway selected, network apps work on the central server itself.
    const name=current?.name||CENTRAL_NAME;
    win.dataset.gatewayBaseTitle ||= win.dataset.windowTitle;
    win.dataset.gatewayName=name;
    win.dataset.windowTitle=`${win.dataset.gatewayBaseTitle} · ${name}`;
    const label=win.querySelector('.window-title');if(label)label.textContent=win.dataset.windowTitle;
    document.title=`${win.dataset.windowTitle} · M3tering Console`;
    $('active-app-name').textContent=win.dataset.windowTitle;
  }
  // Keep titles of already-open network apps in step with a rename or a new choice.
  const retitle=()=>{for(const app of NETWORK_APPS)if($(app)&&!$(app).hidden)title(app);};

  const statTiles=(g)=>{
    const s=g.health||{},stat=(name,value,hint)=>el('div',{class:'gw-stat',title:hint},el('dt',{text:name}),el('dd',{text:String(value)}));
    return el('dl',{class:'gw-stats','aria-label':`${g.name} activity`},
      stat('MQTT',s.mqtt||'—','Broker connection reported by the agent'),
      stat('Pending',s.queueDepth||0,'Reports waiting for a decision'),
      stat('Uncertain',s.uncertain||0,'Replies held for reconciliation (uncertain seen)'),
      stat('Reconciled',s.reconciled||0,'Uncertain replies later resolved'),
      stat('Superseded',s.superseded||0,'Replies replaced by a newer report'));
  };
  function renderSummary(){
    const text=!summary?'Loading gateways…':summary.total?`${count(summary.total)} gateway${summary.total===1?'':'s'} · ${count(summary.online)} online`:'No gateways yet';
    $('gateway-summary').textContent=text;$('gateway-menu-summary').textContent=text;
  }
  // Top bar switcher and its menu: the only place the selected gateway's status is shown.
  function renderSwitcher(){
    const g=current;
    $('gateway-switcher-name').textContent=g?g.name:CENTRAL_NAME;
    switcher.querySelector('.gw-switcher-label').textContent=g?'Gateway':'No gateway';
    switcher.dataset.state=g?state(g)[0]:'central';
    switcher.setAttribute('aria-label',g?`Gateway: ${g.name}, ${state(g)[1]}. Open gateway menu`:'No gateway selected; apps open on the central server. Open gateway menu');
    const card=$('gateway-current');
    if(g){
      const [kind,label]=state(g);
      card.replaceChildren(el('div',{class:'gw-current-head','data-state':kind},
        el('span',{class:'gw-dot','aria-hidden':'true'}),
        el('div',{class:'gw-title'},el('strong',{class:'gw-name',text:g.name}),
          el('small',{text:[g.version&&`v${g.version}`,ago(g.lastHeartbeat)].filter(Boolean).join(' · ')})),
        el('span',{class:'gw-pill gw-state',text:label})),
        g.health?statTiles(g):el('p',{class:'gw-muted',text:'Activity appears once the agent reports in.'}));
    } else card.replaceChildren(el('div',{class:'gw-current-head','data-state':'central'},
        el('span',{class:'gw-dot','aria-hidden':'true'}),
        el('div',{class:'gw-title'},el('strong',{class:'gw-name',text:CENTRAL_NAME}),el('small',{text:'No gateway selected'}))),
      el('p',{class:'gw-current-empty',text:'Terminal and ChirpStack open on the central server. Choose a gateway to work on it instead.'}));
  }
  function option(g){
    const [kind,label]=state(g),isSelected=g.id===selected;
    return el('button',{class:'gw-option','data-state':kind,role:'option','aria-selected':String(isSelected),'data-gateway':g.id,
      onclick:()=>void chooseGateway(g)},
      el('span',{class:'gw-dot','aria-hidden':'true'}),
      el('span',{class:'gw-option-text'},el('strong',{text:g.name}),el('small',{text:g.online?label:`${label} · ${ago(g.lastHeartbeat)}`})),
      isSelected&&el('span',{class:'gw-check','aria-hidden':'true',text:'✓'}));
  }
  function renderOptions(){
    // A refresh rebuilds the list; keep keyboard focus on the same option.
    const focused=options.contains(document.activeElement)?document.activeElement.dataset.gateway:null;
    const text=search.value.trim();
    const central=el('button',{class:'gw-option','data-state':'central',role:'option','aria-selected':String(!selected),'data-gateway':'',
      onclick:()=>void chooseGateway(null)},
      el('span',{class:'gw-dot','aria-hidden':'true'}),
      el('span',{class:'gw-option-text'},el('strong',{text:CENTRAL_NAME}),el('small',{text:'No gateway · use this server'})),
      !selected&&el('span',{class:'gw-check','aria-hidden':'true',text:'✓'}));
    const empty=!menuLoaded?el('p',{class:'gw-current-empty',text:'Loading gateways…'}):
      text?el('p',{class:'gw-current-empty',text:`No gateway matches “${text}”.`}):
      el('p',{class:'gw-current-empty',text:'No gateways yet. Use New gateway to add one.'});
    options.replaceChildren(central,...(menuItems.length?menuItems.map(option):[empty]));
    if(menuHasMore&&menuLimit<MENU_MAX)more.replaceChildren(el('button',{class:'quiet-button',type:'button',text:'Show more',
      onclick:()=>{menuLimit=Math.min(MENU_MAX,menuLimit+MENU_PAGE);void loadMenu().then(render);}}));
    else if(menuHasMore)more.replaceChildren(el('p',{class:'gw-current-empty',text:`Showing the first ${MENU_MAX}. Type part of a name or ID to find others.`}));
    else more.replaceChildren();
    more.hidden=!more.childElementCount;
    if(focused!==null&&focused!==undefined)options.querySelector(`[data-gateway="${CSS.escape(focused)}"]`)?.focus();
  }
  function placeMenu(){
    // Phones get a full-width sheet from CSS; wider screens anchor the panel under the switcher.
    if(innerWidth<640){menu.style.left='';return;}
    const rect=switcher.getBoundingClientRect(),width=menu.offsetWidth||380;
    menu.style.left=`${Math.max(8,Math.min(innerWidth-width-8,rect.left+rect.width/2-width/2))}px`;
  }
  function setMenu(open){
    if(open===!menu.hidden)return;
    menu.hidden=!open;switcher.setAttribute('aria-expanded',String(open));
    if(open){document.dispatchEvent(new CustomEvent('topbar:menu',{detail:'gateway'}));placeMenu();void refresh({menu:true});
      // With a mouse or trackpad, start typing to find a gateway; on touch screens don't pop up the keyboard.
      requestAnimationFrame(()=>(matchMedia('(pointer:fine)').matches?search:(options.querySelector('[aria-selected="true"]')||options.querySelector('button')||$('manage-gateways'))).focus());}
  }
  async function chooseGateway(g){
    // null deselects the gateway.
    const id=g?.id||null;
    if(id===selected){setMenu(false);switcher.focus();return;}
    for(const app of NETWORK_APPS)Desktop.close(app);
    selected=id;current=g||null;applyTarget();render();setMenu(false);switcher.focus();
  }
  function stopEditing(){editing=null;if(list.contains(document.activeElement))document.activeElement.blur();}
  function startEditing(id){editing=id;focusRename=true;render();}
  function renameForm(g){
    const input=el('input',{class:'nes-input',value:g.name,maxLength:100,required:true,'aria-label':`New name for ${g.name}`,autocomplete:'off'});
    const form=el('form',{class:'gw-rename',onsubmit:event=>{event.preventDefault();
      const name=input.value.trim();if(!name||name===g.name){stopEditing();render();return;}
      void run(async()=>{await api(`/api/gateways/${encodeURIComponent(g.id)}/rename`,{name});stopEditing();});
    }},input,el('button',{class:'nes-btn is-primary',text:'Save'}),
      el('button',{class:'nes-btn',type:'button',text:'Cancel',onclick:()=>{stopEditing();render();}}));
    input.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();stopEditing();render();}});
    if(focusRename){focusRename=false;requestAnimationFrame(()=>{input.focus();input.select();});}
    return form;
  }

  function renderRelease(){
    const status=$('gateway-release-status');
    if(!release)status.textContent='Checking for the latest build…';
    else if(!release.image)status.textContent=release.error||'No published build is known yet.';
    else status.replaceChildren('Latest build ',el('code',{text:build(release.image)}),
      release.checkedAt?` · checked ${ago(release.checkedAt).replace(/^Seen /,'')}`:'',release.error?` · ${release.error}`:'');
    const ready=!!release?.image,selected=$('gateway-update-selected');
    selected.textContent=chosen.size?`Update selected (${count(chosen.size)})`:'Update selected';
    selected.disabled=!ready||!chosen.size;$('gateway-update-all').disabled=!ready;
  }
  async function loadRelease(force=false){
    try{release=await api(`/api/gateways/release${force?'?refresh=1':''}`);}catch(e){release={image:null,error:e.message};}
    // Update buttons depend on a known build: redraw the cards too.
    render();
  }
  const report=text=>{$('gateway-release-result').textContent=text||'';};
  // One gateway, a selection, or 'all'. Central skips gateways that are current, turned off or already updating.
  async function startUpdates(scope){
    if(!release?.image)return;
    const all=scope==='all',ids=all?[]:[...scope];
    const who=all?'all gateways':ids.length===1?(listItems.find(g=>g.id===ids[0])?.name||'this gateway'):`${count(ids.length)} gateways`;
    const ok=await confirmAction({title:`Update ${who} to build ${build(release.image)}?`,
      body:'Each gateway checks that the build is signed by your repository, downloads it, then restarts its Console and agent (a short pause; meter replies are covered meanwhile). '+
        'Offline gateways start when they reconnect. Once a gateway has started, it finishes even if it loses its connection to central. If the new build doesn’t come up healthy, it goes back to the previous one by itself.'+
        (all?' Gateways that are up to date, turned off or already updating are skipped.':''),
      action:'Update'});
    if(!ok)return;
    report('');
    await run(async()=>{
      if(ids.length===1){await api(`/api/gateways/${encodeURIComponent(ids[0])}/updates`,{});report(`Update queued for ${who}.`);}
      else{
        const result=await api('/api/gateways/updates',all?{all:true}:{gateways:ids}),skipped=result.skipped||{};
        const parts=[skipped.current&&`${count(skipped.current)} already up to date`,skipped.disabled&&`${count(skipped.disabled)} with updates turned off`,
          skipped.pending&&`${count(skipped.pending)} already updating`,skipped.unknown&&`${count(skipped.unknown)} not connected yet`].filter(Boolean);
        report(`Queued ${count(result.queued)} update${result.queued===1?'':'s'} to build ${build(result.image)}.${parts.length?` Skipped: ${parts.join(', ')}.`:''}`);
      }
      if(all)chosen.clear();else for(const id of ids)chosen.delete(id);
    });
  }

  function updatesPanel(g){
    const s=g.health,enabled=!!s?.updatesEnabled;
    const details=el('details',{class:'gw-updates',open:openUpdates.has(g.id)},
      el('summary',{},el('span',{text:'Update history and a specific build'}),el('span',{class:`gw-pill ${enabled?'is-on':''}`,text:enabled?'Enabled':'Disabled on gateway'})));
    details.addEventListener('toggle',()=>{details.open?openUpdates.add(g.id):openUpdates.delete(g.id);});
    if(!enabled)details.append(el('p',{class:'gw-muted',text:'Remote updates are off on this gateway: its .env sets REMOTE_UPDATES_ENABLED=false, or its updater isn’t running yet (run ./auto-compose.sh there). Central cannot turn this on.'}));
    else{
      details.append(el('p',{class:'gw-muted',text:'Update (above) installs the latest build. To install an older or specific signed build instead, enter its digest.'}));
      const image=el('input',{class:'nes-input',placeholder:'ghcr.io/owner/console@sha256:…',required:true,'aria-label':`Image digest for ${g.name}`});
      const check=el('input',{type:'checkbox',required:true});
      details.append(el('form',{class:'gw-update-form',onsubmit:event=>{event.preventDefault();
        void run(()=>api(`/api/gateways/${encodeURIComponent(g.id)}/updates`,{image:image.value.trim()}));}},
        image,el('label',{class:'gw-check'},check,el('span',{text:'Restart this gateway’s Console and agent'})),
        el('button',{class:'nes-btn',text:'Queue this digest'})));
    }
    for(const job of g.updates||[]){
      details.append(el('div',{class:'gw-job'},el('span',{class:'gw-pill',text:job.status}),el('code',{text:job.image}),
        job.status==='queued'&&el('button',{class:'nes-btn',text:'Cancel',onclick:()=>void run(()=>api(`/api/gateways/${encodeURIComponent(g.id)}/updates/${encodeURIComponent(job.id)}/cancel`,{}))})));
    }
    return details;
  }

  function card(g){
    const [kind,label]=state(g),id=encodeURIComponent(g.id);
    const heading=editing===g.id?renameForm(g):el('div',{class:'gw-title'},
      el('strong',{class:'gw-name',text:g.name}),
      el('small',{text:[g.version&&`v${g.version}`,ago(g.lastHeartbeat)].filter(Boolean).join(' · ')}));
    const tools=editing===g.id?null:el('div',{class:'gw-tools'},
      el('button',{class:'quiet-button',text:'Rename','aria-label':`Rename ${g.name}`,onclick:()=>startEditing(g.id)}),
      el('button',{class:'quiet-button gw-danger',text:'Delete','aria-label':`Delete ${g.name}`,onclick:()=>void deleteGateway(g)}));
    const stats=statTiles(g);
    const actions=el('div',{class:'gw-actions'});
    const managed=g.enrolled&&!g.revoked&&g.updateState;
    if(!updatable(g))chosen.delete(g.id);
    const select=updatable(g)&&el('input',{type:'checkbox',class:'gw-select',checked:chosen.has(g.id),'aria-label':`Select ${g.name} for update`,
      onchange:event=>{event.target.checked?chosen.add(g.id):chosen.delete(g.id);renderRelease();}});
    const updatePill=managed&&el('span',{class:`gw-pill is-${g.updateState}`,text:UPDATE_LABELS[g.updateState],title:UPDATE_HINTS[g.updateState]});
    if(managed)actions.append(el('button',{class:'nes-btn is-primary',text:g.updateState==='pending'?'Updating…':'Update',
      disabled:!updatable(g)||!release?.image,title:updatable(g)?(g.online?undefined:'Offline: the update starts when it reconnects'):UPDATE_HINTS[g.updateState],
      'aria-label':`Update ${g.name}`,onclick:()=>void startUpdates([g.id])}));
    if(g.enrolled&&!g.revoked){
      actions.append(el('button',{class:'nes-btn',text:'Rotate credential',disabled:!g.online,title:g.online?undefined:'The gateway must be online to rotate',
        onclick:()=>void run(()=>api(`/api/gateways/${id}/rotate`,{}))}),
      el('button',{class:'nes-btn',text:'Revoke access',onclick:async()=>{
        if(await confirmAction({title:`Revoke ${g.name}?`,body:'The agent is disconnected immediately and its credential stops working. You can reconnect it later with a new enrollment token.',action:'Revoke access'}))
          await run(()=>api(`/api/gateways/${id}/revoke`,{}));}}));
    } else {
      actions.append(el('button',{class:'nes-btn is-primary',text:g.revoked?'Re-enroll with new token':'New enrollment token',
        onclick:()=>void run(async()=>{const result=await api(`/api/gateways/${id}/enrollment`,{});showToken(result,g.name);})}));
    }
    return el('article',{class:'gw-card','data-state':kind,'data-gateway':g.id},
      el('div',{class:'gw-card-head'},select,el('span',{class:'gw-dot','aria-hidden':'true'}),heading,updatePill,el('span',{class:'gw-pill gw-state',text:label}),tools),
      // Activity and updates only mean something once an agent has reported in.
      g.health&&stats,actions,g.enrolled&&!g.revoked&&updatesPanel(g));
  }
  function renderList(){
    // Don't rebuild the list under someone who is typing in it (rename, image digest).
    const active=document.activeElement;
    if(list.contains(active)&&active.matches('input,select,textarea')&&active.type!=='checkbox')return;
    const filtered=listSearch.value.trim()||listStatus.value;
    if(!listLoaded)list.replaceChildren(el('div',{class:'gw-empty'},el('p',{text:'Loading gateways…'})));
    else if(listItems.length)list.replaceChildren(...listItems.map(card));
    else if(filtered)list.replaceChildren(el('div',{class:'gw-empty'},el('strong',{text:'No gateways match'}),el('p',{text:'Try another name, ID or status.'})));
    else list.replaceChildren(el('div',{class:'gw-empty'},el('strong',{text:'No gateways yet'}),el('p',{text:'Add your first gateway above to get its enrollment token.'})));
    pager.hidden=!listLoaded||(!listOffset&&!listHasMore);
    $('gateway-prev').disabled=!listOffset;$('gateway-next').disabled=!listHasMore;
    $('gateway-range').textContent=listItems.length?`${count(listOffset+1)}–${count(listOffset+listItems.length)}${filtered?'':` of ${count(summary?.total)}`}`:'';
  }
  function render(){renderSummary();renderSwitcher();if(menuLoaded||!menu.hidden)renderOptions();if(dialog.open){renderList();renderRelease();}}

  // The selected gateway only: this is all an idle tab polls for.
  async function loadCurrent(){
    if(!selected){current=null;summary=await api('/api/gateways/summary');return;}
    const asked=selected;
    try{const result=await api(`/api/gateways/${encodeURIComponent(asked)}`);if(asked!==selected)return;current=result.gateway;summary=result.summary;}
    catch(e){if(e.status!==404||asked!==selected)throw e;current=null;}
    // A gateway deleted or revoked elsewhere can't stay this tab's target.
    if(!current||current.revoked){for(const app of NETWORK_APPS)Desktop.close(app);selected=null;current=null;applyTarget();}
  }
  async function loadMenu(){
    const seq=++menuSeq;
    const result=await api(`/api/gateways?${query({status:'active',search:search.value.trim(),limit:menuLimit})}`);
    if(seq!==menuSeq)return;// A newer search has already been sent.
    menuItems=result.gateways;menuHasMore=!!result.hasMore;menuLoaded=true;if(result.summary)summary=result.summary;
  }
  async function loadList(){
    const seq=++listSeq;
    let result=await api(`/api/gateways?${query({search:listSearch.value.trim(),status:listStatus.value,offset:listOffset,limit:LIST_PAGE})}`);
    // The last gateway of the last page was deleted: show the page before it.
    if(!result.gateways.length&&listOffset){listOffset=Math.max(0,listOffset-LIST_PAGE);
      result=await api(`/api/gateways?${query({search:listSearch.value.trim(),status:listStatus.value,offset:listOffset,limit:LIST_PAGE})}`);}
    if(seq!==listSeq)return;
    listItems=result.gateways;listHasMore=!!result.hasMore;listLoaded=true;if(result.summary)summary=result.summary;
    if(editing&&!listItems.some(g=>g.id===editing))editing=null;
  }
  async function refresh({menu:withMenu=!menu.hidden,list:withList=dialog.open}={}){
    const work=[loadCurrent()];
    if(withMenu)work.push(loadMenu());
    if(withList&&dialog.open)work.push(loadList());
    const results=await Promise.allSettled(work);
    const failed=results.find(result=>result.status==='rejected');
    if(failed&&dialog.open)error(failed.reason.message);
    render();
  }
  // Typing in a search box waits for a short pause, then asks the server.
  function debounce(work,delay=200){let timer;return()=>{clearTimeout(timer);timer=setTimeout(work,delay);};}

  async function deleteGateway(g){
    const ok=await confirmAction({title:`Delete ${g.name}?`,
      body:'The gateway is disconnected, its credential is destroyed and it disappears from this list. Billing records and audit history are kept. To use the device again, add it as a new gateway.',
      action:'Delete gateway'});
    if(!ok)return;
    await run(async()=>{
      await api(`/api/gateways/${encodeURIComponent(g.id)}/delete`,{});
      if(g.id===selected)for(const app of NETWORK_APPS)Desktop.close(app);
      openUpdates.delete(g.id);
    });
  }

  function clearToken(){
    clearInterval(tokenTimer);tokenTimer=null;
    $('gateway-enrollment-token').textContent='';$('gateway-enrollment').hidden=true;
  }
  function showToken(result,name){
    clearInterval(tokenTimer);
    // The server says when the token expires; fall back to its standard lifetime.
    const expires=Date.now()+(Number(result.lifetimeMs)||TOKEN_LIFETIME),expiry=$('gateway-enrollment-expiry');
    $('gateway-enrollment-name').textContent=name||'your gateway';
    $('gateway-enrollment-url').textContent=`wss://${location.host}`;
    $('gateway-enrollment-token').textContent=result.token;$('gateway-enrollment').hidden=false;
    const tick=()=>{const left=Math.max(0,expires-Date.now());
      expiry.textContent=left?`Expires in ${Math.floor(left/60000)}:${String(Math.floor(left/1000)%60).padStart(2,'0')}`:'Expired: create a new token';
      expiry.classList.toggle('is-expired',!left);if(!left)clearInterval(tokenTimer);};
    tick();tokenTimer=setInterval(tick,1000);
    $('gateway-enrollment').scrollIntoView({block:'nearest',behavior:'smooth'});
  }
  function openDialog(){setMenu(false);if(!dialog.open)dialog.showModal();render();void refresh({list:true});void loadRelease();}

  switcher.onclick=()=>setMenu(menu.hidden);
  $('gateway-menu-close').onclick=()=>{setMenu(false);switcher.focus();};
  search.addEventListener('input',debounce(()=>{menuLimit=MENU_PAGE;void loadMenu().then(render).catch(()=>{});}));
  menu.addEventListener('keydown',event=>{
    if(event.key==='Escape'){event.stopPropagation();setMenu(false);switcher.focus();return;}
    // Enter in the search box picks the first gateway found.
    if(event.key==='Enter'&&event.target===search){event.preventDefault();const first=menuItems[0];if(first)void chooseGateway(first);return;}
    if(!['ArrowDown','ArrowUp'].includes(event.key))return;
    const items=[...options.querySelectorAll('button')];const index=items.indexOf(document.activeElement);if(!items.length)return;
    event.preventDefault();
    if(event.target===search){items[event.key==='ArrowDown'?0:items.length-1].focus();return;}
    if(index===0&&event.key==='ArrowUp'){search.focus();return;}
    items[(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length].focus();
  });
  document.addEventListener('pointerdown',event=>{if(!menu.hidden&&!menu.contains(event.target)&&!switcher.contains(event.target))setMenu(false);});
  // Escape closes the menu wherever focus is, except inside an open dialog, which handles its own.
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!menu.hidden&&!document.querySelector('dialog[open]')){setMenu(false);switcher.focus();}});
  document.addEventListener('topbar:menu',event=>{if(event.detail!=='gateway')setMenu(false);});
  addEventListener('resize',()=>{if(!menu.hidden)placeMenu();});
  $('manage-gateways').onclick=openDialog;
  $('new-gateway').onclick=()=>{openDialog();requestAnimationFrame(()=>$('gateway-name').focus());};
  $('gateway-dialog-close').onclick=()=>dialog.close();
  // The enrollment secret never outlives the dialog.
  dialog.addEventListener('close',()=>{clearToken();editing=null;error('');report('');});
  const reloadList=()=>{listOffset=0;void loadList().then(render).catch(e=>error(e.message));};
  listSearch.addEventListener('input',debounce(reloadList));
  listStatus.addEventListener('change',reloadList);
  $('gateway-prev').onclick=()=>{listOffset=Math.max(0,listOffset-LIST_PAGE);void loadList().then(render).catch(e=>error(e.message));};
  $('gateway-next').onclick=()=>{if(listHasMore){listOffset+=LIST_PAGE;void loadList().then(render).catch(e=>error(e.message));}};
  $('gateway-enrollment-dismiss').onclick=clearToken;
  // A fresh check can change which gateways need the update, so the list follows it.
  $('gateway-release-check').onclick=()=>void loadRelease(true).then(()=>refresh({list:true}));
  $('gateway-update-selected').onclick=()=>void startUpdates(chosen);
  $('gateway-update-all').onclick=()=>void startUpdates('all');
  $('gateway-copy-token').onclick=async event=>{
    const button=event.currentTarget;
    const lines=[...$('gateway-enrollment').querySelectorAll('.gw-token-line')].map(line=>line.textContent).join('\n');
    try{await navigator.clipboard.writeText(lines);
      button.textContent='Copied';setTimeout(()=>{button.textContent='Copy';},1500);}
    catch{error('Select and copy the token manually.');}
  };
  $('gateway-create').onsubmit=async event=>{
    event.preventDefault();const form=event.target,name=String(new FormData(form).get('name')||'').trim();
    await run(async()=>{const result=await api('/api/gateways',{name});showToken(result,result.name);form.reset();
      // Show the new gateway: clear filters that might hide it.
      if(listSearch.value||listStatus.value){listSearch.value='';listStatus.value='';listOffset=0;}});
  };
  window.addEventListener('desktop:open',event=>{if(NETWORK_APPS.includes(event.detail.id))title(event.detail.id);});
  applyTarget();render();
  // Poll only what is on screen: the selected gateway, plus the menu or list while open.
  const poll=()=>{if(polling||document.hidden)return;polling=true;void refresh().then(retitle).finally(()=>{polling=false;});};
  const timer=setInterval(poll,5000);window.addEventListener('pagehide',()=>clearInterval(timer));
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)poll();});
  void refresh().then(retitle);
})();
