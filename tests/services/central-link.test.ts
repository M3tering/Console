import express from 'express';
import http from 'http';
import { once } from 'events';
import WebSocket from 'ws';
import { SqliteIdentityStore } from '../../src/central/identity-store';
import { CentralAuth } from '../../src/central/auth';
import { GatewayHub } from '../../src/central/hub';
import { SocketDecider, parseOperation } from '../../src/central/rpc';
import { DurableProcessor } from '../../src/central/processor';
import { LocalDecider, fallbackServer } from '../../src/central/local-channel';
import { protectSessionSockets, registerSocket } from '../../src/services/socket-router';
import { hashPassword } from '../../src/central/secrets';
import type { UplinkEvent } from '../../src/central/protocol';
import { syncGatewayHistory } from '../../src/central/history';
import { ReleaseCheck } from '../../src/central/releases';

const report:UplinkEvent={deduplicationId:'wire-report',fPort:2,deviceInfo:{applicationId:'11111111-1111-4111-8111-111111111111',devEui:'0102030405060708'},data:Buffer.alloc(74).toString('base64')};
const start=async(server:http.Server)=>{await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));return `http://127.0.0.1:${(server.address() as import('net').AddressInfo).port}`;};
const close=async(server:http.Server)=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));};

async function fixture(releases?:ReleaseCheck){
  const store=new SqliteIdentityStore(':memory:');store.addUser('test',await hashPassword('test-only-password-long'));
  const cookie=`console_dev_session=${store.createSession(store.user('test')!.id)}`;
  const auth=new CentralAuth(store,{development:true,trustedProxies:[]});
  const compute=jest.fn(async(event,sink)=>sink({devEui:event.deviceInfo.devEui,fPort:2,confirmed:false,bytes:[1,0,0,0,0,0,0,0,0]}));
  const processor=new DurableProcessor(':memory:',compute);
  const hub=new GatewayHub(store,auth,()=>processor,true,releases),app=express(),server=http.createServer(app);
  auth.mount(app,hub.machineRoutes);app.use(express.json());protectSessionSockets(server,auth.authorize);hub.mount(app,server);
  const terminal=new WebSocket.Server({noServer:true});registerSocket(server,'/terminal',terminal);
  const base=await start(server);
  const g=store.createGateway('Fixture gateway','test'),token=store.enrollment(g.id,'test');
  const response=await fetch(base+'/api/agent/enroll',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token})});
  const enrolled=await response.json() as {gateway:string;credential:string};
  const sockets:WebSocket[]=[];
  const connect=async()=>{const ws=new WebSocket(base.replace('http:','ws:')+'/agent',{headers:{authorization:`Bearer ${enrolled.credential}`}});
    ws.on('upgrade',response=>expect(response.headers['x-console-history']).toBe('1'));
    sockets.push(ws);await once(ws,'open');return ws;};
  return {store,cookie,processor,hub,compute,base,enrolled,token,connect,close:async()=>{
    for(const ws of sockets)ws.terminate();for(const ws of hub.sockets.values())ws.terminate();
    terminal.close();await close(server);processor.close();store.close();
  }};
}

test('authenticated outbound link returns the same stored decision by ChirpStack ID; health and revocation work',async()=>{
  const f=await fixture();let client:SocketDecider|undefined;
  try{
    const ws=await f.connect();client=new SocketDecider(()=>ws,500);
    ws.on('message',bytes=>{const frame=parseOperation(bytes.toString());if(frame.type==='operation-result')client!.receive(frame);});
    await client.offer(f.enrolled.gateway,report);const first=await client.commit(f.enrolled.gateway,report.deduplicationId!);
    expect(await client.outcome(f.enrolled.gateway,report.deduplicationId!)).toEqual(first);
    expect(await client.commit(f.enrolled.gateway,report.deduplicationId!)).toEqual(first);expect(f.compute).toHaveBeenCalledTimes(1);
    ws.send(JSON.stringify({v:1,type:'health',health:{version:'test',uptime:10,mqtt:'connected',fallback:false,queueDepth:1,uncertain:2,reconciled:1,superseded:1,updatesEnabled:false,lastError:'none'}}));
    // Ordered RPC response confirms that the preceding heartbeat was handled.
    await client.outcome(f.enrolled.gateway,report.deduplicationId!);
    const response=await fetch(f.base+'/api/gateways',{headers:{cookie:f.cookie}});const body=await response.text();
    expect(JSON.parse(body).gateways[0]).toMatchObject({online:true,health:{uncertain:2,reconciled:1,superseded:1,queueDepth:1}});
    expect(body).not.toContain(f.enrolled.credential);expect(body).not.toContain(f.token);
    const closed=once(ws,'close');
    const revoked=await fetch(`${f.base}/api/gateways/${f.enrolled.gateway}/revoke`,{method:'POST',headers:{cookie:f.cookie,origin:f.base}});
    expect(revoked.status).toBe(200);await closed;
    expect(f.store.authenticateAgent(f.enrolled.credential)).toBeNull();
  }finally{client?.disconnect();await f.close();}
});

test('historical batches traverse authenticated local HTTP and the central socket without billing a new report',async()=>{
  const f=await fixture();
  const local=new DurableProcessor(':memory:',jest.fn());
  const batch={meter:{publicKey:`0x${'ab'.repeat(32)}`,tokenId:7,devEui:'0102030405060708',latestNonce:2},
    transactions:[{identifier:7,nonce:2,receivedAt:1,raw:'00'.repeat(74)}]};
  let acknowledged=false;
  local.history=jest.fn(async(_gateway,action)=>{
    if(action==='history-read')return acknowledged?null:batch;
    acknowledged=true;return null;
  });
  f.processor.history=jest.fn(async()=>null);
  const server=fallbackServer(local,'history-test-secret',f.enrolled.gateway);
  const base=await start(server);
  let client:SocketDecider|undefined;
  try{
    const ws=await f.connect();client=new SocketDecider(()=>ws,1000);
    ws.on('message',data=>{const response=parseOperation(data.toString());if(response.type==='operation-result')client!.receive(response);});
    const fallback=new LocalDecider(Number(new URL(base).port),'history-test-secret',1000);
    expect(await syncGatewayHistory(f.enrolled.gateway,fallback,client)).toBe(1);
    expect(f.processor.history).toHaveBeenCalledWith(f.enrolled.gateway,'history-import',batch);
    expect(f.store.devices()).toEqual(expect.arrayContaining([expect.objectContaining({devEui:batch.meter.devEui,gateway:f.enrolled.gateway})]));
    expect(await syncGatewayHistory(f.enrolled.gateway,fallback,client)).toBe(0);
    expect(f.compute).not.toHaveBeenCalled();
    const unauthenticated=await fetch(base+'/operation',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({v:1,type:'operation',requestId:'test',id:'history',action:'history-read'})});
    expect(unauthenticated.status).toBe(401);
  }finally{client?.disconnect();await close(server);local.close();await f.close();}
});

test('rename updates the list; delete disconnects the agent and removes the gateway',async()=>{
  const f=await fixture();
  try{
    const ws=await f.connect();
    const post=(path:string,body?:unknown)=>fetch(f.base+path,{method:'POST',headers:{cookie:f.cookie,origin:f.base,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    const renamed=await post(`/api/gateways/${f.enrolled.gateway}/rename`,{name:'Renamed gateway'});
    expect(renamed.status).toBe(200);expect(await renamed.json()).toMatchObject({name:'Renamed gateway'});
    expect((await post(`/api/gateways/${f.enrolled.gateway}/rename`,{name:''})).status).toBe(400);
    const closed=once(ws,'close');
    expect((await post(`/api/gateways/${f.enrolled.gateway}/delete`)).status).toBe(200);await closed;
    const list=await (await fetch(f.base+'/api/gateways',{headers:{cookie:f.cookie}})).json() as {gateways:unknown[]};
    expect(list.gateways).toEqual([]);
    expect(f.store.authenticateAgent(f.enrolled.credential)).toBeNull();
    expect((await post(`/api/gateways/${f.enrolled.gateway}/delete`)).status).toBe(404);
    expect((await fetch(`${f.base}/api/gateways/${f.enrolled.gateway}/delete`,{method:'POST',headers:{cookie:f.cookie,origin:'https://foreign.invalid'}})).status).toBe(403);
  }finally{await f.close();}
});

test('each tab names its own target: central, an available gateway, or nothing that has gone',async()=>{
  const f=await fixture();
  try{
    expect(f.hub.target(null)).toEqual({gateway:null});
    expect(f.hub.target('central')).toEqual({gateway:null});
    expect(f.hub.target(f.enrolled.gateway)).toEqual({gateway:f.enrolled.gateway});
    expect(f.hub.target('not-a-gateway')).toBeNull();
    expect(f.hub.socketTarget({url:`/terminal?gateway=${f.enrolled.gateway}`} as never)).toEqual({gateway:f.enrolled.gateway});
    expect(f.hub.socketTarget({url:'/terminal'} as never)).toEqual({gateway:null});
    // There is no shared, cookie-based selection any more.
    const list=await (await fetch(f.base+'/api/gateways',{headers:{cookie:f.cookie}})).json() as Record<string,unknown>;
    expect(list).not.toHaveProperty('selected');
    expect((await fetch(f.base+'/api/gateways/select',{method:'POST',headers:{cookie:f.cookie,origin:f.base,'Content-Type':'application/json'},body:'{"id":null}'})).status).toBe(404);
    f.store.revoke(f.enrolled.gateway,'test');expect(f.hub.target(f.enrolled.gateway)).toBeNull();
  }finally{await f.close();}
});

test('central routes and socket upgrades refuse missing credentials and cross-site sessions',async()=>{
  const f=await fixture();
  try{
    for(const route of ['/api/gateways','/chirpstack/','/js/desktop.js','/healthz'])expect((await fetch(f.base+route)).status).toBe(401);
    expect((await fetch(f.base+'/api/gateways',{headers:{cookie:f.cookie,origin:'https://foreign.invalid'}})).status).toBe(403);
    for(const [endpoint,headers] of [
      ['/agent',{}],['/terminal',{origin:f.base}],['/terminal',{cookie:f.cookie,origin:'https://foreign.invalid'}],
    ] as const){
      const status=await new Promise<number>(resolve=>{
        const ws=new WebSocket(f.base.replace('http:','ws:')+endpoint,{headers});
        ws.on('unexpected-response',(request,response)=>{const code=response.statusCode!;response.resume();request.destroy();resolve(code);});
        ws.on('error',()=>{});ws.on('open',()=>{ws.terminate();resolve(101);});
      });expect(status).toBe(403);
    }
  }finally{await f.close();}
});

test('loopback fallback requires its own credential and returns persisted outcomes on repeated commits',async()=>{
  const compute=jest.fn(async(event,sink)=>sink({devEui:event.deviceInfo.devEui,fPort:2,confirmed:false,bytes:[1,0,0,0,0,0,0,0,0]}));
  const processor=new DurableProcessor(':memory:',compute),server=fallbackServer(processor,'test-local-secret','gateway');
  const base=await start(server),client=new LocalDecider(Number(new URL(base).port),'test-local-secret',500);
  try{
    expect((await fetch(base+'/operation',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status).toBe(401);
    await client.offer('gateway',report);const outcome=await client.commit('gateway',report.deduplicationId!);
    expect(await client.outcome('gateway',report.deduplicationId!)).toEqual(outcome);
    expect(await client.commit('gateway',report.deduplicationId!)).toEqual(outcome);expect(compute).toHaveBeenCalledTimes(1);
  }finally{await close(server);processor.close();}
});

test('gateway update jobs are authenticated, owner-gated and retain actual progress',async()=>{
  const f=await fixture();
  try{
    const ws=await f.connect(),image=`ghcr.io/fluxion9/console@sha256:${'a'.repeat(64)}`;
    const request=()=>fetch(`${f.base}/api/gateways/${f.enrolled.gateway}/updates`,{method:'POST',headers:{cookie:f.cookie,origin:f.base,'Content-Type':'application/json'},body:JSON.stringify({image})});
    expect((await request()).status).toBe(409);
    f.store.heartbeat(f.enrolled.gateway,{version:'fixture',uptime:1,mqtt:'connected',fallback:false,queueDepth:0,uncertain:0,reconciled:0,superseded:0,updatesEnabled:true,lastError:'none'});
    const received=once(ws,'message'),response=await request();expect(response.status).toBe(202);
    const job=await response.json() as {id:string};const [frame]=await received;
    expect(JSON.parse(frame.toString())).toEqual({v:1,type:'update',id:job.id,image});
    expect((await request()).status).toBe(409);
    f.store.updateStatus(f.enrolled.gateway,job.id,'restarting');f.store.updateStatus(f.enrolled.gateway,job.id,'rolled-back');
    f.store.updateStatus(f.enrolled.gateway,job.id,'queued');
    expect(f.store.updates(f.enrolled.gateway)[0].status).toBe('rolled-back');
    expect((await fetch(`${f.base}/api/gateways/${f.enrolled.gateway}/updates/${job.id}/cancel`,{method:'POST',headers:{cookie:f.cookie,origin:f.base}})).status).toBe(409);
  }finally{await f.close();}
});

// A registry stand-in that serves one digest for the :main tag.
function registry(digest:string){
  const fetcher=jest.fn(async(url:string)=>url.includes('/token')?{ok:true,status:200,headers:{get:()=>null},json:async()=>({token:'t'})}
    :{ok:true,status:200,headers:{get:(name:string)=>name==='docker-content-digest'?digest:null},json:async()=>({})});
  return {fetcher,releases:new ReleaseCheck('ghcr.io/fluxion9/console','main',fetcher)};
}
const health=(version:string,updatesEnabled=true)=>({version,uptime:1,mqtt:'connected' as const,fallback:false,queueDepth:0,uncertain:0,reconciled:0,superseded:0,updatesEnabled,lastError:'none' as const});

test('one click updates a gateway to the latest build, and an offline gateway gets it on reconnect',async()=>{
  const latest=`sha256:${'c'.repeat(64)}`,image=`ghcr.io/fluxion9/console@${latest}`,{releases}=registry(latest);
  const f=await fixture(releases);
  try{
    const post=(path:string,body:unknown={})=>fetch(`${f.base}${path}`,{method:'POST',headers:{cookie:f.cookie,origin:f.base,'Content-Type':'application/json'},body:JSON.stringify(body)});
    const view=async()=>(await (await fetch(`${f.base}/api/gateways/${f.enrolled.gateway}`,{headers:{cookie:f.cookie}})).json()).gateway;
    expect(await (await fetch(`${f.base}/api/gateways/release`,{headers:{cookie:f.cookie}})).json()).toMatchObject({image,revision:'cccccccccccc',error:null});
    // Offline, running an older build: the update is queued and delivered when the agent connects.
    f.store.heartbeat(f.enrolled.gateway,health('2.0.0+sha.aaaaaaaaaaaa'));
    expect((await view()).updateState).toBe('available');
    const response=await post(`/api/gateways/${f.enrolled.gateway}/updates`);expect(response.status).toBe(202);
    const job=await response.json() as {id:string;image:string};expect(job.image).toBe(image);
    expect((await view()).updateState).toBe('pending');
    const ws=await f.connect(),delivered=once(ws,'message');
    ws.send(JSON.stringify({v:1,type:'health',health:health('2.0.0+sha.aaaaaaaaaaaa')}));
    expect(JSON.parse((await delivered)[0].toString())).toEqual({v:1,type:'update',id:job.id,image});
    // The gateway reports the outcome when it can; then it runs the latest build.
    ws.send(JSON.stringify({v:1,type:'update-progress',id:job.id,status:'succeeded'}));
    await new Promise(resolve=>setTimeout(resolve,50));
    f.store.heartbeat(f.enrolled.gateway,health('2.0.0+sha.cccccccccccc'));
    expect((await view()).updateState).toBe('current');
    expect((await post(`/api/gateways/${f.enrolled.gateway}/updates`)).status).toBe(202);// A re-install is allowed on request.
  }finally{await f.close();}
});

test('bulk updates queue only gateways that need the build and report the rest',async()=>{
  const latest=`sha256:${'d'.repeat(64)}`,{releases}=registry(latest);
  const f=await fixture(releases);
  try{
    const make=(name:string,version:string|null,enabled=true)=>{
      const g=f.store.createGateway(name,'test');const token=f.store.enrollment(g.id,'test');f.store.exchange(token);
      if(version)f.store.heartbeat(g.id,health(version,enabled));return g.id;};
    const old=make('Old','2.0.0+sha.aaaaaaaaaaaa'),current=make('Current','2.0.0+sha.dddddddddddd'),off=make('Off','2.0.0+sha.aaaaaaaaaaaa',false),unknown=make('Unknown','2.0.0');
    const post=(body:unknown)=>fetch(`${f.base}/api/gateways/updates`,{method:'POST',headers:{cookie:f.cookie,origin:f.base,'Content-Type':'application/json'},body:JSON.stringify(body)});
    expect((await post({gateways:[]})).status).toBe(400);
    expect((await post({gateways:'all'})).status).toBe(400);
    const selected=await (await post({gateways:[old,current,off]})).json();
    expect(selected).toMatchObject({queued:1,skipped:{current:1,disabled:1,pending:0}});
    expect(f.store.updates(old)).toHaveLength(1);expect(f.store.updates(current)).toHaveLength(0);expect(f.store.updates(off)).toHaveLength(0);
    // Everything: the fixture's own gateway never reported health, so it counts as turned off; the old one is already updating.
    const all=await (await post({all:true})).json();
    expect(all).toMatchObject({queued:1,skipped:{current:1,disabled:2,pending:1}});
    expect(f.store.updates(unknown)).toHaveLength(1);
  }finally{await f.close();}
});

test('without a known build, update buttons are refused with the reason',async()=>{
  const fetcher=jest.fn(async()=>({ok:false,status:503,headers:{get:()=>null},json:async()=>({})}));
  const f=await fixture(new ReleaseCheck('ghcr.io/fluxion9/console','main',fetcher));
  try{
    f.store.heartbeat(f.enrolled.gateway,health('2.0.0+sha.aaaaaaaaaaaa'));
    const response=await fetch(`${f.base}/api/gateways/updates`,{method:'POST',headers:{cookie:f.cookie,origin:f.base,'Content-Type':'application/json'},body:JSON.stringify({all:true})});
    expect(response.status).toBe(409);expect((await response.json()).error).toContain('Could not check for a new build');
    expect(f.store.updates(f.enrolled.gateway)).toHaveLength(0);
  }finally{await f.close();}
});

test('credential rotation acknowledges on the existing link without interrupting sessions',async()=>{
  const f=await fixture();
  try{
    const ws=await f.connect(),rotation=once(ws,'message');
    const response=await fetch(`${f.base}/api/gateways/${f.enrolled.gateway}/rotate`,{method:'POST',headers:{cookie:f.cookie,origin:f.base}});
    expect(response.status).toBe(200);const [frame]=await rotation;const credential=JSON.parse(frame.toString()).credential as string;
    expect(f.store.authenticateAgent(f.enrolled.credential)).toBe(f.enrolled.gateway);expect(f.store.authenticateAgent(credential)).toBe(f.enrolled.gateway);
    const barrier=once(ws,'message');ws.send(JSON.stringify({v:1,type:'rotated'}));ws.send(JSON.stringify({v:1,type:'ping',id:'rotation-barrier'}));
    expect(JSON.parse((await barrier)[0].toString())).toEqual({v:1,type:'pong',id:'rotation-barrier'});
    expect(ws.readyState).toBe(WebSocket.OPEN);expect(f.store.authenticateAgent(f.enrolled.credential)).toBeNull();expect(f.store.authenticateAgent(credential)).toBe(f.enrolled.gateway);
  }finally{await f.close();}
});
