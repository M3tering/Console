import type http from 'http';
import express, { Express } from 'express';
import WebSocket from 'ws';
import { registerSocket } from '../services/socket-router';
import { CentralAuth, RateLimit } from './auth';
import { ENROLLMENT_TTL_MS } from './identity-store';
import type { IdentityStore, GatewayIdentity, GatewayStatus } from './identity-store';
import { parseMessage, MAX_MESSAGE_BYTES } from './protocol';
import { parseOperation, serveOperation } from './rpc';
import type { Decider } from './processor';
import { TunnelMux, GatewayStream } from './tunnels';
import type { Duplex } from 'stream';
import type { TunnelPurpose } from './protocol';

export class GatewayHub {
  readonly sockets=new Map<string,WebSocket>();
  private tunnels=new Map<string,TunnelMux>();
  private rotations=new Map<string,{credential:string;socket:WebSocket;timer:ReturnType<typeof setTimeout>}>();
  private clearRotation(gateway:string):void{const pending=this.rotations.get(gateway);if(pending)clearTimeout(pending.timer);this.rotations.delete(gateway);}
  private connections=new WeakMap<http.IncomingMessage,string>();
  private enrollmentLimit=new RateLimit(5,60000);
  // Keyed by address: room for a large fleet reconnecting at once (for example after central restarts).
  private upgradeLimit=new RateLimit(30,60000,500000);
  constructor(readonly identities:IdentityStore,readonly auth:CentralAuth,private processor:()=>Decider,private development=false) {}
  machineRoutes=(app:Express):void=>{
    app.post('/api/agent/enroll',(req,res,next)=>{
      if(!this.enrollmentLimit.allow(req.socket.remoteAddress||'unknown')){res.status(429).json({error:'Try enrollment later.'});return;}next();
    },express.json({limit:'1kb'}),(req,res)=>{
      if(typeof req.body?.token!=='string'){res.status(400).json({error:'Enrollment token required.'});return;}
      const identity=this.identities.exchange(req.body.token);
      if(!identity){res.status(401).json({error:'Invalid or expired enrollment token.'});return;}
      res.json(identity);
    });
  };
  /** What the console UI shows for one gateway. Only called for the gateways on screen. */
  private view(g:GatewayIdentity){
    return {...g,online:this.sockets.get(g.id)?.readyState===WebSocket.OPEN,health:this.identities.health(g.id),updates:this.identities.updates(g.id)};
  }
  private summary(){
    let online=0;for(const socket of this.sockets.values())if(socket.readyState===WebSocket.OPEN)online++;
    return {total:this.identities.countGateways(),online};
  }
  private token(gateway:string,actor:string){
    return {token:this.identities.enrollment(gateway,actor),expiresAt:Date.now()+ENROLLMENT_TTL_MS,lifetimeMs:ENROLLMENT_TTL_MS};
  }
  mount(app:Express,server:http.Server):void {
    const wss=new WebSocket.Server({noServer:true,maxPayload:MAX_MESSAGE_BYTES,perMessageDeflate:false});
    // Capability negotiation keeps upgraded gateways from sending new RPCs to
    // older central servers, which would close the live billing connection.
    wss.on('headers',headers=>headers.push('X-Console-History: 1'));
    registerSocket(server,'/agent',wss,req=>{
      if((!this.development&&!this.auth.secure(req))||!this.upgradeLimit.allow(req.socket.remoteAddress||'unknown'))return false;
      const token=req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
      const gateway=token?this.identities.authenticateAgent(token):null;
      if(!gateway)return false;this.connections.set(req,gateway);return true;
    },true);
    wss.on('connection',(socket,req)=>{
      const gateway=this.connections.get(req)!;
      // Replacement of an authenticated session fences the old socket first.
      this.sockets.get(gateway)?.close(1008,'Session replaced');this.sockets.set(gateway,socket);this.identities.setConnected(gateway,true);
      const token=req.headers.authorization!.slice(7);this.identities.acknowledgeRotation(gateway,token);
      const tunnels=new TunnelMux(socket);this.tunnels.set(gateway,tunnels);
      let alive=true;const rate=new RateLimit(512,1000,1);let inFlight=0;
      socket.on('pong',()=>{alive=true;});
      const heartbeat=setInterval(()=>{if(!alive){socket.terminate();return;}alive=false;socket.ping();},30000);heartbeat.unref();
      socket.on('message',data=>{
        if(this.sockets.get(gateway)!==socket)return;
        if(!rate.allow('frames')||inFlight>=64){socket.close(1008,'Agent rate limit exceeded');return;}
        let value:unknown;try{value=JSON.parse(data.toString());}catch{socket.close(1008,'Invalid frame');return;}
        if(typeof value==='object'&&value!==null&&'type' in value&&value.type==='operation'){
          let message;try{message=parseOperation(data.toString());if(message.type!=='operation')throw new Error();}catch{socket.close(1008,'Invalid operation');return;}
          inFlight++;
          void serveOperation(this.processor(),gateway,message).then(reply=>{// Learn which gateway serves a meter, also from reports it decided while central was away.
            if(!reply.error&&(message.action==='offer'||message.action==='reconcile')&&message.event)this.identities.observeDevice(message.event.deviceInfo.devEui,gateway);
            if(!reply.error&&message.action==='history-import'&&message.history?.meter?.devEui)this.identities.observeDevice(message.history.meter.devEui,gateway);
            if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify(reply));}).catch(()=>socket.close(1011,'Operation storage unavailable')).finally(()=>inFlight--);
          return;
        }
        try {
          const message=parseMessage(data.toString(),'agent');
          if(message.type==='tunnel-data'||message.type==='tunnel-credit'||message.type==='tunnel-ready'||message.type==='tunnel-close'||message.type==='tunnel-end')tunnels.receive(message);
          else if(message.type==='health'){this.identities.heartbeat(gateway,message.health);if(message.health.updatesEnabled)for(const job of this.identities.updates(gateway).filter(job=>job.status==='queued'))socket.send(JSON.stringify({v:1,type:'update',id:job.id,image:job.image}));}
          else if(message.type==='update-progress')this.identities.updateStatus(gateway,message.id,message.status);
          else if(message.type==='ping')socket.send(JSON.stringify({v:1,type:'pong',id:message.id}));
          else if(message.type==='rotated'){
            // The authenticated agent acknowledges only after an atomic owner-file
            // write. Keep the live transport and its SSH streams uninterrupted.
            const pending=this.rotations.get(gateway);
            if(pending?.socket===socket){this.identities.acknowledgeRotation(gateway,pending.credential);this.clearRotation(gateway);}
          } else if(message.type==='result'){this.identities.recordDownlink(gateway,message.id,message.outcome);socket.send(JSON.stringify({v:1,type:'result-ack',id:message.id,outcome:message.outcome}));}
        }catch{socket.close(1008,'Invalid agent frame');}
      });
      socket.once('close',()=>{if(this.rotations.get(gateway)?.socket===socket)this.clearRotation(gateway);clearInterval(heartbeat);tunnels.close();if(this.sockets.get(gateway)===socket){this.sockets.delete(gateway);this.tunnels.delete(gateway);this.identities.setConnected(gateway,false);}});
      socket.on('error',()=>socket.terminate());
    });
    server.once('close',()=>{for(const gateway of this.rotations.keys())this.clearRotation(gateway);for(const socket of this.sockets.values())socket.terminate();wss.close();});
    // One page at a time, so the list stays fast with thousands or millions of gateways.
    // ?search= matches part of a name or the start of an ID; ?status= active (not revoked),
    // online, offline, pending (never connected) or revoked.
    app.get('/api/gateways',(req,res)=>{
      const text=(value:unknown)=>typeof value==='string'?value:'';
      const status=text(req.query.status);
      if(status&&!['active','online','offline','pending','revoked'].includes(status)){res.status(400).json({error:'Status must be active, online, offline, pending or revoked.'});return;}
      const offset=Number(text(req.query.offset)||0),limit=Number(text(req.query.limit)||50);
      const page=this.identities.findGateways({search:text(req.query.search),status:(status||undefined) as GatewayStatus|undefined,offset,limit});
      res.json({gateways:page.gateways.map(g=>this.view(g)),hasMore:page.hasMore,offset:Math.max(0,Math.floor(offset)||0),summary:this.summary()});
    });
    app.get('/api/gateways/summary',(_req,res)=>res.json(this.summary()));
    app.get('/api/gateways/:id',(req,res)=>{
      const g=this.identities.gateway(req.params.id);
      if(!g){res.status(404).json({error:'Gateway not found.'});return;}
      res.json({gateway:this.view(g),summary:this.summary()});
    });
    app.get('/api/devices/gateways',(_req,res)=>res.json({devices:this.identities.devices()}));
    app.post('/api/devices/:devEui/gateway',(req,res)=>{try{if(req.body?.gateway!==null&&typeof req.body?.gateway!=='string')throw new Error();this.identities.assignDevice(req.params.devEui,req.body.gateway,res.locals.centralUser.id);res.json({devices:this.identities.devices()});}catch{res.status(400).json({error:'Choose an observed device and available gateway, or null to restore discovery.'});}});
    app.post('/api/gateways',(req,res)=>{
      try{const g=this.identities.createGateway(String(req.body?.name||''),res.locals.centralUser.id);res.status(201).json({...g,...this.token(g.id,res.locals.centralUser.id)});}
      catch{res.status(400).json({error:'Provide a valid gateway name.'});}
    });
    app.post('/api/gateways/:id/rename',(req,res)=>{
      try{res.json(this.identities.renameGateway(req.params.id,String(req.body?.name??''),res.locals.centralUser.id));}
      catch{res.status(400).json({error:'Provide a name of 1–100 printable characters for an existing gateway.'});}
    });
    app.post('/api/gateways/:id/delete',(req,res)=>{
      try{this.identities.deleteGateway(req.params.id,res.locals.centralUser.id);}catch{res.status(404).json({error:'Gateway not found.'});return;}
      // Same fencing as revocation: the credential is gone, so drop the live link and its tunnels now.
      this.clearRotation(req.params.id);this.sockets.get(req.params.id)?.terminate();res.json({deleted:true});
    });
    app.post('/api/gateways/:id/revoke',(req,res)=>{this.identities.revoke(req.params.id,res.locals.centralUser.id);this.sockets.get(req.params.id)?.terminate();res.json({revoked:true});});
    app.post('/api/gateways/:id/enrollment',(req,res)=>{
      try{res.json(this.token(req.params.id,res.locals.centralUser.id));}catch{res.status(409).json({error:'Revoke the previous identity before enrolling again.'});}
    });
    app.post('/api/gateways/:id/updates',(req,res)=>{
      const socket=this.sockets.get(req.params.id);if(!socket||socket.readyState!==WebSocket.OPEN){res.status(409).json({error:'Gateway must be online.'});return;}
      try{const job=this.identities.queueUpdate(req.params.id,req.body?.image,res.locals.centralUser.id);socket.send(JSON.stringify({v:1,type:'update',id:job.id,image:job.image}));res.status(202).json(job);}
      catch{res.status(409).json({error:'Update refused. Check the digest, local owner policy and pending jobs.'});}
    });
    app.post('/api/gateways/:id/updates/:job/cancel',(req,res)=>{
      const job=this.identities.updates(req.params.id).find(job=>job.id===req.params.job),socket=this.sockets.get(req.params.id);
      if(!job||job.status!=='queued'||!socket||socket.readyState!==WebSocket.OPEN){res.status(409).json({error:'Only online queued updates can be cancelled.'});return;}
      socket.send(JSON.stringify({v:1,type:'update-cancel',id:job.id}));res.json({pending:true});
    });
    app.post('/api/gateways/:id/rotate',(req,res)=>{
      const socket=this.sockets.get(req.params.id);if(!socket||socket.readyState!==WebSocket.OPEN){res.status(409).json({error:'Gateway must be connected for rotation.'});return;}
      try{const credential=this.identities.rotate(req.params.id,res.locals.centralUser.id);this.clearRotation(req.params.id);const timer=setTimeout(()=>this.clearRotation(req.params.id),120000);timer.unref();this.rotations.set(req.params.id,{credential,socket,timer});socket.send(JSON.stringify({v:1,type:'rotate',credential}));res.json({pending:true});}
      catch{res.status(409).json({error:'Credential rotation is already pending or unavailable.'});}
    });
  }
  /** Each browser tab names its own target, so tabs never change each other's.
   * Empty or "central" means the central server; otherwise an available gateway.
   * Returns null for a gateway that is unknown, deleted or revoked. */
  target(raw:string|null|undefined):{gateway:string|null}|null {
    if(!raw||raw==='central')return {gateway:null};
    // Indexed lookup: this runs for every ChirpStack request and Terminal connection.
    const g=this.identities.gateway(raw);return g&&!g.revoked?{gateway:raw}:null;
  }
  /** The target a WebSocket (such as Terminal) asked for in its address: /terminal?gateway=ID. */
  socketTarget(req:http.IncomingMessage):{gateway:string|null}|null {
    return this.target(new URL(req.url||'/','http://console.invalid').searchParams.get('gateway'));
  }
  open(gateway:string,purpose:TunnelPurpose,host:string,port:number):Promise<GatewayStream>{
    const tunnels=this.tunnels.get(gateway);if(!tunnels)return Promise.reject(new Error('Gateway is offline.'));return tunnels.open(purpose,host,port);
  }
}
