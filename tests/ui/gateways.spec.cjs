const { test,expect }=require('@playwright/test');
const { serveGateways }=require('./gateway-api.cjs');

// Start a tab on a gateway (main page only, and only before the tab has chosen anything itself).
const pick=(page,id)=>page.addInitScript(target=>{if(window.top!==window||sessionStorage.getItem('picked'))return;sessionStorage.setItem('picked','1');sessionStorage.setItem('m3tering.console.target',target);},id);

test('central selector identifies the gateway and exposes uncertainty without sending relay commands',async({page})=>{
  const gateways=[
    {id:'gateway-one',name:'North gateway',online:true,revoked:false,enrolled:true,health:{mqtt:'connected',queueDepth:1,uncertain:3,reconciled:2,superseded:1}},
    {id:'gateway-two',name:'South gateway',online:false,revoked:false,enrolled:true,health:{mqtt:'disconnected',queueDepth:0,uncertain:0,reconciled:0,superseded:0}},
  ];
  await serveGateways(page,()=>gateways);
  await pick(page,'gateway-one');
  await page.goto('/?central=1');
  // Status lives only in the gateway menu: nothing floats over the desktop.
  await expect(page.locator('#gateway-status')).toHaveCount(0);
  await expect(page.locator('#gateway-switcher-name')).toHaveText('North gateway');
  await expect(page.locator('#gateway-menu')).toBeHidden();
  await page.locator('#gateway-switcher').click();
  await expect(page.locator('#gateway-menu')).toBeVisible();
  await expect(page.locator('#gateway-current .gw-stat',{hasText:'Uncertain'})).toContainText('3');
  await expect(page.locator('#gateway-current .gw-stat',{hasText:'Reconciled'})).toContainText('2');
  await page.keyboard.press('Escape');await expect(page.locator('#gateway-menu')).toBeHidden();
  await expect(page.locator('#gateway-switcher')).toBeFocused();
  await page.evaluate(()=>Desktop.launch('chirpstack'));
  await expect(page.locator('#chirpstack .window-title')).toContainText('North gateway');
  await page.locator('#gateway-switcher').click();
  await page.getByRole('option',{name:/South gateway/}).click();
  await expect(page.locator('#gateway-menu')).toBeHidden();
  await expect(page.locator('#gateway-switcher-name')).toHaveText('South gateway');
  await expect(page.locator('#chirpstack')).toBeHidden();
  await page.evaluate(()=>Desktop.launch('chirpstack'));
  await expect(page.locator('#chirpstack .window-title')).toContainText('South gateway');
  await expect(page.locator('#chirpstack-frame')).toHaveAttribute('src','/chirpstack/~gateway-two/');
  await page.locator('#gateway-switcher').click();
  await page.getByRole('button',{name:'Manage gateways'}).click();
  await expect(page.locator('#gateway-dialog')).toBeVisible();
  await expect(page.locator('#gateway-dialog')).toContainText('uncertainty never sends a relay command');
  await expect(page.locator('[data-gateway="gateway-one"] .gw-stat',{hasText:'Uncertain'})).toContainText('3');
  await page.setViewportSize({width:390,height:844});
  const bounds=await page.locator('#gateway-dialog').boundingBox();
  expect(bounds.x).toBeGreaterThanOrEqual(0);expect(bounds.x+bounds.width).toBeLessThanOrEqual(390);
});

test('the gateway can be deselected so apps open on the central server',async({page})=>{
  const gateways=[{id:'gateway-one',name:'North gateway',online:true,revoked:false,enrolled:true,health:{mqtt:'connected'},updates:[]}];
  await serveGateways(page,()=>gateways);
  await pick(page,'gateway-one');
  await page.goto('/?central=1');
  const target=()=>page.evaluate(()=>sessionStorage.getItem('m3tering.console.target'));
  await expect(page.locator('#gateway-switcher-name')).toHaveText('North gateway');
  await page.evaluate(()=>Desktop.launch('chirpstack'));
  await page.locator('#gateway-switcher').click();
  await page.getByRole('option',{name:/Central server/}).click();
  expect(await target()).toBeNull();
  await expect(page.locator('#gateway-switcher-name')).toHaveText('Central server');
  await expect(page.locator('#gateway-switcher')).toHaveAttribute('data-state','central');
  await expect(page.locator('#chirpstack')).toBeHidden();
  await page.evaluate(()=>Desktop.launch('chirpstack'));
  await expect(page.locator('#chirpstack .window-title')).toContainText('Central server');
  await expect(page.locator('#chirpstack-frame')).toHaveAttribute('src','/chirpstack/~central/');
  await page.locator('#gateway-switcher').click();
  await expect(page.locator('#gateway-current')).toContainText('open on the central server');
  await expect(page.getByRole('option',{name:/Central server/})).toHaveAttribute('aria-selected','true');
  await page.getByRole('option',{name:/North gateway/}).click();
  expect(await target()).toBe('gateway-one');
  await expect(page.locator('#gateway-switcher-name')).toHaveText('North gateway');
  // A reload keeps this tab's choice.
  await page.reload();await expect(page.locator('#gateway-switcher-name')).toHaveText('North gateway');
});

test('two tabs keep their own targets: switching in one never changes the other',async({context})=>{
  const gateways=[
    {id:'gateway-one',name:'North gateway',online:true,revoked:false,enrolled:true,health:{mqtt:'connected'},updates:[]},
    {id:'gateway-two',name:'South gateway',online:true,revoked:false,enrolled:true,health:{mqtt:'connected'},updates:[]},
  ];
  await serveGateways(context,()=>gateways);
  const first=await context.newPage(),second=await context.newPage();
  await first.goto('/?central=1');await second.goto('/?central=1');
  await first.locator('#gateway-switcher').click();await first.getByRole('option',{name:/North gateway/}).click();
  await second.locator('#gateway-switcher').click();await second.getByRole('option',{name:/South gateway/}).click();
  // Let the first tab refresh its gateway list: its choice must survive.
  await first.waitForTimeout(5500);
  await expect(first.locator('#gateway-switcher-name')).toHaveText('North gateway');
  await expect(second.locator('#gateway-switcher-name')).toHaveText('South gateway');
  for(const [page,id] of [[first,'gateway-one'],[second,'gateway-two']]){
    await page.evaluate(()=>Desktop.launch('chirpstack'));
    await expect(page.locator('#chirpstack-frame')).toHaveAttribute('src',`/chirpstack/~${id}/`);
    expect(await page.evaluate(()=>window.ConsoleTarget())).toBe(id);
  }
  // A third, new tab starts on the central server rather than inheriting either choice.
  const third=await context.newPage();await third.goto('/?central=1');
  await expect(third.locator('#gateway-switcher-name')).toHaveText('Central server');
});

test('on a phone the top bar fits and the gateway menu is a full-width sheet',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await serveGateways(page,()=>[{id:'g',name:'A gateway with a rather long site name',online:true,revoked:false,enrolled:true,health:{mqtt:'connected'},updates:[]}]);
  await pick(page,'g');
  await page.route('**/api/account',route=>route.fulfill({json:{username:'operator'}}));
  await page.goto('/?central=1');
  const topbar=await page.locator('.topbar').boundingBox();
  for(const selector of ['#gateway-switcher','#account-menu-button','[data-open-settings]']){
    const box=await page.locator('.topbar '+selector).first().boundingBox();
    expect(box.y).toBeGreaterThanOrEqual(topbar.y);expect(box.y+box.height).toBeLessThanOrEqual(topbar.y+topbar.height);
    expect(box.x+box.width).toBeLessThanOrEqual(390);
  }
  await expect(page.locator('#account-initial')).toHaveText('O');
  await page.locator('#gateway-switcher').click();
  const sheet=await page.locator('#gateway-menu').boundingBox();
  expect(sheet.x).toBeLessThanOrEqual(8);expect(sheet.x+sheet.width).toBeGreaterThanOrEqual(382);
  // Opening the account menu closes the gateway menu.
  await page.locator('#account-menu-button').click();
  await expect(page.locator('#account-menu')).toBeVisible();await expect(page.locator('#gateway-menu')).toBeHidden();
  await expect(page.getByRole('menuitem',{name:'Sign out'})).toBeVisible();
});

test('standalone desktop does not expose central enrollment or gateway controls',async({page})=>{
  await page.goto('/');
  await expect(page.locator('#gateway-select')).toHaveCount(0);
  await expect(page.locator('#gateway-dialog')).toHaveCount(0);
  await expect(page.locator('#chirpstack-icon')).toBeVisible();
});

test('gateways can be added, renamed and deleted from the management dialog',async({page})=>{
  let gateways=[
    {id:'gateway-one',name:'North gateway',online:true,revoked:false,enrolled:true,lastHeartbeat:Date.now(),version:'2.0.0',health:{mqtt:'connected',queueDepth:0,uncertain:0,reconciled:0,superseded:0},updates:[]},
  ];
  const calls=[];
  await serveGateways(page,()=>gateways,{onCreate:name=>{calls.push(['create',name]);
    gateways=[...gateways,{id:'gateway-new',name,online:false,revoked:false,enrolled:false,lastHeartbeat:null,version:null,health:null,updates:[]}];
    return {id:'gateway-new',name,token:'T'.repeat(43),lifetimeMs:30*60000};}});
  await page.route('**/api/gateways/*/rename',route=>{
    const id=route.request().url().split('/').at(-2),{name}=route.request().postDataJSON();calls.push(['rename',id,name]);
    gateways=gateways.map(g=>g.id===id?{...g,name}:g);return route.fulfill({json:gateways.find(g=>g.id===id)});
  });
  await page.route('**/api/gateways/*/delete',route=>{
    const id=route.request().url().split('/').at(-2);calls.push(['delete',id]);
    gateways=gateways.filter(g=>g.id!==id);return route.fulfill({json:{deleted:true}});
  });
  await page.goto('/?central=1');
  await page.locator('#gateway-switcher').click();await page.getByRole('button',{name:'Manage gateways'}).click();
  await expect(page.locator('#gateway-summary')).toHaveText('1 gateway · 1 online');

  await page.getByLabel('Gateway name').fill('Rooftop A');
  await page.getByRole('button',{name:'Add gateway'}).click();
  await expect(page.locator('#gateway-enrollment')).toBeVisible();
  await expect(page.locator('#gateway-enrollment-name')).toHaveText('Rooftop A');
  await expect(page.locator('#gateway-enrollment-token')).toHaveText('T'.repeat(43));
  await expect(page.locator('#gateway-enrollment-expiry')).toContainText('Expires in 29:5');
  await expect(page.locator('[data-gateway="gateway-new"] .gw-state')).toHaveText('Waiting to connect');

  await page.getByRole('button',{name:'Rename North gateway'}).click();
  const input=page.getByLabel('New name for North gateway');
  await expect(input).toBeFocused();
  await input.fill('North roof');await input.press('Enter');
  await expect(page.locator('[data-gateway="gateway-one"] .gw-name')).toHaveText('North roof');
  await expect(page.locator('#gateway-options [data-gateway="gateway-one"]')).toContainText('North roof');

  // Cancelling the confirmation leaves the gateway alone.
  await page.getByRole('button',{name:'Delete North roof'}).click();
  await expect(page.locator('#gateway-confirm')).toBeVisible();
  await page.locator('#gateway-confirm').getByRole('button',{name:'Cancel'}).click();
  expect(calls.filter(c=>c[0]==='delete')).toEqual([]);
  await page.getByRole('button',{name:'Delete North roof'}).click();
  await page.getByRole('button',{name:'Delete gateway'}).click();
  await expect(page.locator('[data-gateway="gateway-one"]')).toHaveCount(0);
  expect(calls).toEqual([['create','Rooftop A'],['rename','gateway-one','North roof'],['delete','gateway-one']]);

  // The enrollment secret is cleared when the dialog closes.
  await page.locator('#gateway-dialog-close').click();
  await expect(page.locator('#gateway-enrollment-token')).toHaveText('');
});

test('the account dialog changes the password and reports mistakes',async({page})=>{
  const posts=[];
  await serveGateways(page,()=>[]);
  await page.route('**/api/account',route=>route.fulfill({json:{username:'admin'}}));
  await page.route('**/api/account/password',route=>{const body=route.request().postDataJSON();posts.push(body);
    return body.current==='right-pass'?route.fulfill({json:{changed:true}}):route.fulfill({status:400,json:{error:'Your current password is incorrect.'}});});
  await page.goto('/?central=1');
  await expect(page.locator('#account-initial')).toHaveText('A');
  await page.locator('#account-menu-button').click();
  await page.getByRole('menuitem',{name:'Change password'}).click();
  await expect(page.locator('#account-menu')).toBeHidden();
  await expect(page.locator('#account-user')).toHaveText('Signed in as admin');
  await expect(page.getByLabel('Current password')).toBeFocused();
  await page.getByLabel('Current password').fill('right-pass');
  await page.getByLabel('New password',{exact:true}).fill('newpass1');
  await page.getByLabel('Confirm new password').fill('newpass2');
  await page.getByRole('button',{name:'Change password'}).click();
  await expect(page.locator('#password-message')).toHaveText('The new passwords don’t match.');
  expect(posts).toEqual([]);
  await page.getByLabel('Current password').fill('wrong-pass');
  await page.getByLabel('Confirm new password').fill('newpass1');
  await page.getByRole('button',{name:'Change password'}).click();
  await expect(page.locator('#password-message')).toHaveText('Your current password is incorrect.');
  await expect(page.getByLabel('Current password')).toHaveValue('');
  await page.getByLabel('Current password').fill('right-pass');
  await page.getByRole('button',{name:'Change password'}).click();
  await expect(page.locator('#password-message')).toContainText('Password changed.');
  expect(posts.at(-1)).toEqual({current:'right-pass',next:'newpass1'});
  await expect(page.getByLabel('New password',{exact:true})).toHaveValue('');
  await page.getByRole('button',{name:'Close',exact:true}).click();
  await expect(page.locator('#account-dialog')).toBeHidden();
});

test('Streamr follows this tab\'s target on central and refreshes when it changes',async({page})=>{
  const gateways=[{id:'gateway-one',name:'North gateway',online:true,revoked:false,enrolled:true,health:{mqtt:'connected'},updates:[]}];
  const targets=[];
  await serveGateways(page,()=>gateways);
  await page.route('**/api/apps/streamr/status',route=>{
    const target=route.request().headers()['x-console-target'];targets.push(target);
    const gateway=target==='gateway-one';
    return route.fulfill({json:{role:'central',scope:gateway?"Showing readings from North gateway's meters. Central publishes for every gateway together.":'Showing readings from every gateway. Central publishes them on the schedule below.',
      recordCount:gateway?2:5,pendingCount:gateway?0:3,uncertainCount:gateway?0:1,canPublish:true,lastPublishTime:null,lastPublishStatus:null}});
  });
  await page.goto('/?central=1');
  await page.evaluate(()=>Desktop.launch('streamr'));
  await expect(page.locator('[data-streamr-field="scope"]')).toContainText('every gateway');
  await expect(page.locator('[data-streamr-field="pending"]')).toHaveText('3');
  await expect(page.locator('[data-streamr-field="uncertain"]')).toContainText('1 with an uncertain outcome');
  await page.locator('#gateway-switcher').click();await page.getByRole('option',{name:/North gateway/}).click();
  await page.evaluate(()=>Desktop.launch('streamr'));
  await expect(page.locator('[data-streamr-field="scope"]')).toContainText("North gateway's meters");
  await expect(page.locator('[data-streamr-field="pending"]')).toHaveText('0');
  expect(targets).toContain('central');expect(targets).toContain('gateway-one');
});

test('with many gateways the menu searches on the server and the list pages',async({page})=>{
  // 1,000 gateways: the page must never ask for all of them at once.
  const gateways=[...Array(1000)].map((_,i)=>({id:`gw-${String(i).padStart(4,'0')}`,name:`Site ${String(i).padStart(4,'0')}`,
    online:i%3===0,revoked:i%50===49,enrolled:i%10!==9,lastHeartbeat:Date.now(),version:'2.0.0',health:{mqtt:'connected'},updates:[]}));
  gateways.push({id:'gw-roof',name:'Rooftop Lagos',online:true,revoked:false,enrolled:true,health:{mqtt:'connected'},updates:[]});
  const limits=[];
  page.on('request',request=>{const url=new URL(request.url());if(url.pathname==='/api/gateways')limits.push(Number(url.searchParams.get('limit')));});
  await serveGateways(page,()=>gateways);
  await page.goto('/?central=1');
  await page.locator('#gateway-switcher').click();
  await expect(page.locator('#gateway-menu-summary')).toHaveText('1,001 gateways · 335 online');
  await expect(page.locator('#gateway-options [data-gateway^="gw-"]')).toHaveCount(50);
  await page.getByRole('button',{name:'Show more'}).click();
  await expect(page.locator('#gateway-options [data-gateway^="gw-"]')).toHaveCount(100);
  // Find one gateway by name; Enter picks the first match.
  await page.locator('#gateway-search').fill('lagos');
  await expect(page.locator('#gateway-options [data-gateway^="gw-"]')).toHaveCount(1);
  await page.locator('#gateway-search').press('Enter');
  await expect(page.locator('#gateway-switcher-name')).toHaveText('Rooftop Lagos');
  // Revoked gateways are not offered as a target; a search with no match says so.
  await page.locator('#gateway-switcher').click();
  await expect(page.locator('#gateway-search')).toBeFocused();
  await page.locator('#gateway-search').fill('Site 0049');
  await expect(page.locator('#gateway-options')).toContainText('No gateway matches');
  expect(Math.max(...limits)).toBeLessThanOrEqual(200);

  // Management dialog: 25 per page, filter by status, search by ID.
  await page.locator('#gateway-search').fill('');
  await page.getByRole('button',{name:'Manage gateways'}).click();
  await expect(page.locator('#gateway-list .gw-card')).toHaveCount(25);
  await expect(page.locator('#gateway-range')).toHaveText('1–25 of 1,001');
  await page.getByRole('button',{name:'Next'}).click();
  await expect(page.locator('#gateway-range')).toHaveText('26–50 of 1,001');
  await page.locator('#gateway-list-status').selectOption('revoked');
  await expect(page.locator('#gateway-list .gw-card')).toHaveCount(20);
  await expect(page.locator('#gateway-list .gw-card[data-state="revoked"]')).toHaveCount(20);
  await expect(page.locator('#gateway-pager')).toBeHidden();
  await page.locator('#gateway-list-status').selectOption('');
  await page.locator('#gateway-list-search').fill('gw-0123');
  await expect(page.locator('#gateway-list .gw-card')).toHaveCount(1);
  await expect(page.locator('#gateway-list .gw-name')).toHaveText('Site 0123');
  await page.locator('#gateway-list-search').fill('nothing like this');
  await expect(page.locator('#gateway-list')).toContainText('No gateways match');
});

test('New gateway in the menu opens the add form ready to type',async({page})=>{
  await serveGateways(page,()=>[]);
  await page.goto('/?central=1');
  await page.locator('#gateway-switcher').click();
  await page.getByRole('button',{name:'New gateway'}).click();
  await expect(page.locator('#gateway-dialog')).toBeVisible();
  await expect(page.getByLabel('Gateway name')).toBeFocused();
  await expect(page.locator('#gateway-list')).toContainText('No gateways yet');
});

test('updates: one click, a ticked selection or all gateways, each confirmed first',async({page})=>{
  const latest='ghcr.io/fluxion9/console@sha256:'+'c'.repeat(64);
  const gateway=(id,name,updateState,online=true)=>({id,name,online,revoked:false,enrolled:true,lastHeartbeat:Date.now(),version:'2.0.0',
    health:{mqtt:'connected',queueDepth:0,uncertain:0,reconciled:0,superseded:0,updatesEnabled:updateState!=='disabled'},updates:[],updateState});
  const gateways=[gateway('g-old','Old gateway','available'),gateway('g-away','Away gateway','available',false),gateway('g-new','New gateway','current'),
    gateway('g-off','Off gateway','disabled'),gateway('g-mystery','Mystery gateway','unknown')];
  await serveGateways(page,()=>gateways);
  const posts=[];
  await page.route(url=>/^\/api\/gateways\/(release|updates|[^/]+\/updates)$/.test(new URL(url).pathname),route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    if(path==='/api/gateways/release')return route.fulfill({json:{image:latest,revision:'cccccccccccc',checkedAt:Date.now(),error:null}});
    posts.push({path,body:request.postDataJSON()});
    if(path==='/api/gateways/updates')return route.fulfill({status:202,json:{image:latest,queued:2,skipped:{current:1,disabled:1,pending:0,unknown:0}}});
    return route.fulfill({status:202,json:{id:'job',image:latest,status:'queued'}});
  });
  await page.goto('/?central=1');
  await page.locator('#gateway-switcher').click();
  await page.getByRole('button',{name:'Manage gateways'}).click();
  await expect(page.locator('#gateway-release-status')).toContainText('Latest build cccccccccccc');
  // States are shown per gateway; only gateways that can take the build get a checkbox and an enabled button.
  await expect(page.locator('[data-gateway="g-old"] .gw-pill.is-available')).toHaveText('Update available');
  await expect(page.locator('[data-gateway="g-new"] .gw-pill.is-current')).toHaveText('Up to date');
  await expect(page.locator('[data-gateway="g-off"] .gw-pill.is-disabled')).toHaveText('Updates off');
  await expect(page.getByRole('button',{name:'Update New gateway'})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Update Off gateway'})).toBeDisabled();
  await expect(page.getByRole('checkbox',{name:'Select New gateway for update'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Update Away gateway'})).toBeEnabled();// Offline: queued until it reconnects.
  // One gateway: cancelling the confirmation sends nothing.
  await page.getByRole('button',{name:'Update Old gateway'}).click();
  await expect(page.locator('#gateway-confirm')).toContainText('finishes even if it loses its connection to central');
  await page.locator('#gateway-confirm').getByRole('button',{name:'Cancel'}).click();expect(posts).toHaveLength(0);
  await page.getByRole('button',{name:'Update Old gateway'}).click();
  await page.locator('#gateway-confirm-action').click();
  await expect(page.locator('#gateway-release-result')).toHaveText('Update queued for Old gateway.');
  expect(posts[0]).toEqual({path:'/api/gateways/g-old/updates',body:{}});
  // A selection.
  await expect(page.locator('#gateway-update-selected')).toBeDisabled();
  await page.getByRole('checkbox',{name:'Select Away gateway for update'}).check();
  await page.getByRole('checkbox',{name:'Select Mystery gateway for update'}).check();
  await expect(page.locator('#gateway-update-selected')).toHaveText('Update selected (2)');
  await page.locator('#gateway-update-selected').click();
  await expect(page.locator('#gateway-confirm-title')).toHaveText('Update 2 gateways to build cccccccccccc?');
  await page.locator('#gateway-confirm-action').click();
  await expect(page.locator('#gateway-release-result')).toContainText('Queued 2 updates to build cccccccccccc. Skipped: 1 already up to date, 1 with updates turned off.');
  expect(posts[1]).toEqual({path:'/api/gateways/updates',body:{gateways:['g-away','g-mystery']}});
  await expect(page.locator('#gateway-update-selected')).toHaveText('Update selected');
  // Everything.
  await page.locator('#gateway-update-all').click();
  await expect(page.locator('#gateway-confirm-title')).toHaveText('Update all gateways to build cccccccccccc?');
  await page.locator('#gateway-confirm-action').click();
  await expect.poll(()=>posts.length).toBe(3);
  expect(posts[2]).toEqual({path:'/api/gateways/updates',body:{all:true}});
});
