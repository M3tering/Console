import 'dotenv/config';
import fs from 'fs';
import cron from 'node-cron';
import path from 'path';
import { connect, MqttClient } from 'mqtt';
import WebSocket from 'ws';
import { requireAgentConfig, gatewayFallbackPort } from '../central/config';
import { readOwnerSecret, writeOwnerSecret } from '../central/secrets';
import { OperationJournal, eventIdentity } from '../central/operations';
import { UplinkCoordinator } from '../central/coordinator';
import { LocalDecider } from '../central/local-channel';
import { SocketDecider, parseOperation } from '../central/rpc';
import { parseMessage, MAX_MESSAGE_BYTES, Health, UplinkEvent } from '../central/protocol';
import { Replication } from '../central/replication';
import { syncGatewayHistory } from '../central/history';
import { mqttConnection } from '../lib/mqtt-config';
import { applicationId } from '../lib/chirpstack-config';
import { managedQueue } from '../services/grpc';
import { createLogger } from '../utils/logger';
import { watchResolver, watchStaleDns } from '../utils/dns-watch';
import { watchLink } from './liveness';
import { describeReport, describeReply, errorText } from '../utils/report-log';
import type { ChirpstackQueue } from '../central/coordinator';
import { RateLimit } from '../central/auth';
import { UpdaterClient } from './updater-client';
import { TunnelMux, gatewayTarget } from '../central/tunnels';

const logger=createLogger('[agent]');
export async function runAgent():Promise<()=>Promise<void>> {
  const config=requireAgentConfig();
  let identity:string;
  if(fs.existsSync(config.credentialPath))identity=readOwnerSecret(config.credentialPath);
  else {
    const token=process.env.AGENT_ENROLLMENT_TOKEN;
    if(!token)throw new Error('Provide a one-time AGENT_ENROLLMENT_TOKEN for initial enrollment.');
    const url=new URL('/api/agent/enroll',config.centralUrl);url.protocol=url.protocol==='wss:'?'https:':'http:';
    const response=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{'Content-Type':'application/json'},body:JSON.stringify({token})});
    if(!response.ok)throw new Error('Agent enrollment failed; request a fresh token if its response was lost.');
    const result:unknown=await response.json();
    if(typeof result!=='object'||result===null||!('gateway' in result)||!('credential' in result)||typeof result.gateway!=='string'||
      !/^[\w-]{36}$/.test(result.gateway)||typeof result.credential!=='string'||!/^[\w-]{43}$/.test(result.credential))throw new Error('Invalid enrollment response.');
    identity=`${result.gateway}:${result.credential}`;writeOwnerSecret(config.credentialPath,identity);
  }
  const [gateway,credential]=identity.split(':');
  if(!/^[\w-]{36}$/.test(gateway)||!/^[\w-]{43}$/.test(credential||''))throw new Error('Invalid agent credential file.');
  let currentCredential=credential;
  const updater=new UpdaterClient(process.env.UPDATER_SOCKET||path.join(path.dirname(config.credentialPath),'updater.sock'),process.env.UPDATER_SECRET_PATH||path.join(path.dirname(config.credentialPath),'updater-secret'));
  let updatesEnabled=false;const updateStatuses=new Map<string,string>();
  const stateDirectory=path.dirname(config.credentialPath);
  const lastStates=new Map<string,string>();
  const journal=new OperationJournal(path.join(stateDirectory,'operations.db'),config.queueLimit,event=>{
    // The journal can record the same state twice (for example the decision); log each change once.
    if(lastStates.get(event.id)===event.state)return;
    lastStates.set(event.id,event.state);if(lastStates.size>1000)lastStates.delete(lastStates.keys().next().value!);
    const by=event.owner==='central'?' (decided by central)':event.owner==='local'?' (decided by this gateway: central unreachable)':'';
    logger.info(`Report ${event.id} is now ${event.state}${by}`);
  });
  const local=new LocalDecider(gatewayFallbackPort(),readOwnerSecret(config.fallbackSecretPath),config.decisionTimeoutMs);
  let socket:WebSocket|undefined,stopped=false,reconnect:ReturnType<typeof setTimeout>|undefined;
  let connectedAt=0,attempt=0,mqttState:Health['mqtt']='connecting',lastError:Health['lastError']='none';
  let historyAvailable=false;
  const central=new SocketDecider(()=>socket,config.decisionTimeoutMs);
  const healthy=()=>socket?.readyState===WebSocket.OPEN&&Date.now()-connectedAt>=config.recoveryHealthyMs;
  const replication=new Replication(journal,central,local,()=>socket?.readyState===WebSocket.OPEN);
  const rebroadcast = cron.schedule(process.env.ACTION_REBROADCAST_CRON || '0 * * * *', async () => {
    if (!healthy()) await local.rebroadcast().catch(() => logger.warn('Gateway fallback publication is unavailable.'));
  }, {name:'gateway-offline-rebroadcast', noOverlap:true});
  // Log every reply the agent puts in ChirpStack's queue, and every failed attempt.
  const queue:ChirpstackQueue={list:devEui=>managedQueue.list(devEui),enqueue:async decision=>{
    try{const id=await managedQueue.enqueue(decision);logger.info(`Reply enqueued to ChirpStack for ${decision.devEui} (queue id ${id}): ${describeReply(decision.bytes)}`);return id;}
    catch(error){logger.warn(`Reply for ${decision.devEui} may not have been enqueued (${errorText(error)}); it is held, never resent: ${describeReply(decision.bytes)}`);throw error;}
  }};
  const coordinator=new UplinkCoordinator(journal,replication.guarded('central'),replication.guarded('local'),queue,
    {centralHealthy:healthy,timeoutMs:config.decisionTimeoutMs,reconcileSnapshot:(owner,outcome)=>replication.observe(owner,outcome),log:message=>logger.warn(message)});
  const sendHealth=()=>{
    if(socket?.readyState!==WebSocket.OPEN)return;
    const counts=journal.counts(gateway);
    const version=(require('../../package.json') as {version:string}).version;
    const revision=process.env.CONSOLE_DEPLOY_IMAGE?.match(/@sha256:([a-f0-9]{12})/)?.[1];
    const health:Health={version:version+(revision?`+sha.${revision}`:''),uptime:Math.floor(process.uptime()),mqtt:mqttState,fallback:!healthy(),queueDepth:counts.pending,
      uncertain:counts.uncertain,reconciled:counts.reconciled,superseded:counts.superseded,updatesEnabled,lastError};
    socket.send(JSON.stringify({v:1,type:'health',health}));
    if(socket.bufferedAmount<MAX_MESSAGE_BYTES*8)for(const result of journal.results())socket.send(JSON.stringify({v:1,type:'result',...result}));
  };
  let failing:string|null=null;
  // Tells the updater how this build is getting on with central. Only network failures count as
  // "unreachable": then an update stands without central. A refusal (bad credential, protocol) doesn't.
  const NETWORK_FAILURES=['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ECONNRESET','ETIMEDOUT','EHOSTUNREACH','ENETUNREACH','ENETDOWN','EPIPE'];
  let linkState='';
  const recordLink=(state:'connected'|'unreachable')=>{
    if(!process.env.CONSOLE_DEPLOY_IMAGE||linkState===state)return;linkState=state;
    try{writeOwnerSecret(path.join(stateDirectory,'central-link.json'),JSON.stringify({image:process.env.CONSOLE_DEPLOY_IMAGE,state,time:Date.now()}));}
    catch{logger.warn('Could not record the central link state for the updater.');}
  };
  const connectCentral=()=>{
    if(stopped)return;
    historyAvailable=false;
    const ws=socket=new WebSocket(new URL('/agent',config.centralUrl),{headers:{Authorization:`Bearer ${currentCredential}`},maxPayload:MAX_MESSAGE_BYTES,
      perMessageDeflate:false,handshakeTimeout:8000,followRedirects:false});
    // Hearing nothing from central (it pings every 30 s) means the connection died without a close.
    const silentMs=Number(process.env.AGENT_CENTRAL_SILENCE_MS)||75000;
    watchLink(ws,silent=>{lastError='central';recordLink('unreachable');logger.warn(`No word from central for ${Math.round(silent/1000)} s; the connection is dead. Reconnecting.`);},silentMs);
    const inputLimit=new RateLimit(512,1000,1);
    ws.on('upgrade',response=>{historyAvailable=response.headers['x-console-history']==='1';});
    const tunnels=new TunnelMux(ws,request=>gatewayTarget(request));
    ws.on('open',()=>{connectedAt=Date.now();attempt=0;lastError='none';
      logger.info(failing?`Connected to central again (${config.centralUrl}).`:`Connected to central (${config.centralUrl}).`);failing=null;
      if(process.env.CONSOLE_DEPLOY_IMAGE)writeOwnerSecret(path.join(stateDirectory,'reconnected.json'),JSON.stringify({image:process.env.CONSOLE_DEPLOY_IMAGE,time:Date.now()}));
      recordLink('connected');
      updateStatuses.clear();sendHealth();});
    ws.on('message',data=>{
      if(!inputLimit.allow('frames')){ws.close(1008,'Central message rate exceeded');return;}
      try {
        const value:unknown=JSON.parse(data.toString());
        if(typeof value==='object'&&value!==null&&'type' in value&&value.type==='operation-result'){
          const result=parseOperation(data.toString());if(result.type==='operation-result')central.receive(result);return;
        }
        const message=parseMessage(data.toString(),'central');
        if(message.type==='tunnel-open'||message.type==='tunnel-data'||message.type==='tunnel-credit'||message.type==='tunnel-ready'||message.type==='tunnel-close'||message.type==='tunnel-end')tunnels.receive(message);
        else if(message.type==='ping')ws.send(JSON.stringify({v:1,type:'pong',id:message.id}));
        else if(message.type==='result-ack')journal.acknowledgeResult(message.id,message.outcome);
        else if(message.type==='update'||message.type==='update-cancel'){
          const operation=message.type==='update'?updater.request('POST','/jobs',{id:message.id,image:message.image}):updater.request('DELETE',`/jobs/${message.id}`);
          void operation.catch(async()=>{
            lastError='update';
            // A lost response or a cancellation race does not prove failure.
            // Recover the updater's durable status before reporting an outcome.
            try{const state=await updater.status();const job=state.jobs.find(job=>job.id===message.id);
              if(ws.readyState===WebSocket.OPEN&&(job||message.type==='update'))ws.send(JSON.stringify({v:1,type:'update-progress',id:message.id,status:job?.status||'failed'}));
            }catch{/* Keep the central job pending until its outcome is known. */}
          });
        }else if(message.type==='rotate'){
          writeOwnerSecret(config.credentialPath,`${gateway}:${message.credential}`);currentCredential=message.credential;
          ws.send(JSON.stringify({v:1,type:'rotated'}));
        } else if(message.type!=='pong')ws.close(1008,'Unsupported operation for this agent version');
      }catch{lastError='central';ws.close(1008,'Invalid central message');}
    });
    ws.on('error',error=>{lastError='central';
      // Say once that central can't be reached, and why; stay quiet while retrying.
      const reason=(error as NodeJS.ErrnoException).code||error.message;
      if(NETWORK_FAILURES.includes(reason)||/handshake has timed out/i.test(reason))recordLink('unreachable');
      if(failing!==reason){failing=reason;logger.warn(`Cannot reach central (${reason}); retrying.${['EAI_AGAIN','ENOTFOUND'].includes(reason)?' Its name does not resolve from this container.':''}`);}
    });
    ws.on('close',()=>{
      central.disconnect();connectedAt=0;lastError='central';
      if(!stopped){const delay=Math.min(60000,1000*2**Math.min(attempt++,6))*(.75+Math.random()*.5);reconnect=setTimeout(connectCentral,delay);}
    });
  };
  const broker=mqttConnection();
  const options={clientId:`m3tering-agent-${gateway}`,clean:false,resubscribe:false,reconnectPeriod:2000,connectTimeout:9000};
  const mqtt:MqttClient=typeof broker==='string'?connect(broker,options):connect({...broker,...options});
  const application=applicationId(),topic=`application/${application}/device/+/event/up`;
  mqtt.on('connect',()=>{mqtt.subscribe(topic,{qos:1},(error,granted)=>{
    if(error||granted?.some(grant=>grant.qos===128)){mqttState='disconnected';lastError='mqtt';mqtt.stream.destroy();}
    else {mqttState='connected';logger.info(`Listening for meter reports on ${topic}`);}sendHealth();
  });});
  mqtt.on('reconnect',()=>{mqttState='connecting';});mqtt.on('close',()=>{mqttState='disconnected';});
  mqtt.on('error',()=>{lastError='mqtt';logger.warn('MQTT connection unavailable; reconnecting.');});
  mqtt.handleMessage=(packet,done)=>{
    try {
      const match=packet.topic.match(/^application\/([^/]+)\/device\/([a-f0-9]{16})\/event\/up$/i);
      if(!match||match[1].toLowerCase()!==application||Buffer.byteLength(packet.payload)>MAX_MESSAGE_BYTES){done();return;}
      const parsed:unknown=JSON.parse(packet.payload.toString());
      if(typeof parsed!=='object'||parsed===null||Array.isArray(parsed)){done();return;}
      const event=parsed as UplinkEvent;
      // Only fPort 2 carries billing reports. MQTT can't filter by port (it isn't in the topic),
      // so other ports (telemetry, network-control frames) are dropped here, silently.
      if(event.fPort!==2){done();return;}
      if(typeof event.deviceInfo?.devEui!=='string'||typeof event.deviceInfo?.applicationId!=='string'||event.deviceInfo.devEui.toLowerCase()!==match[2].toLowerCase()||event.deviceInfo.applicationId.toLowerCase()!==application){
        logger.warn(`Report ignored: its device or application does not match its topic: ${describeReport(event)}`);done();return;}
      try{eventIdentity(event);}catch{logger.warn(`Invalid billing event ignored: ${describeReport(event)}`);done();return;}
      logger.info(`Report received from ChirpStack: ${describeReport(event)}`);
      // receive persists synchronously before returning its processing promise.
      const processing=coordinator.receive(gateway,event);
      done();void processing.then(sendHealth).catch(()=>{lastError='storage';logger.error('Managed operation unavailable; inspect gateway status.');});
    }catch(error){
      // Malformed packets are acknowledged; storage/identity failures retain the
      // broker delivery and stop the connection, rather than losing signed work.
      if(error instanceof SyntaxError){done();return;}
      lastError='storage';logger.error(`Agent journal refused a report (${errorText(error)}); MQTT delivery retained.`);mqtt.stream.destroy();done(new Error('Journal refused report.'));
    }
  };
  let draining:Promise<void>|undefined;
  let historySync:Promise<void>|undefined;
  let historyFailed=false;
  const timer=setInterval(()=>{
    sendHealth();
    // A bounded history batch runs independently of live decisions/replay. Slow
    // chain validation on central must not hold up the gateway's fallback loop.
    if(process.env.METER_FORMAT!=='0'&&healthy()&&historyAvailable&&!historySync){
      historySync=syncGatewayHistory(gateway,local,central).then(count=>{
        if(count)logger.info(`Central accepted ${count} historical readings.`);
        historyFailed=false;
      }).catch(()=>{
        if(!historyFailed)logger.warn('Historical synchronization deferred; readings stay on this gateway until central accepts them.');
        historyFailed=true;
      }).finally(()=>{historySync=undefined;});
    }
    if(draining)return;
    draining=(async()=>{
      try{const state=await updater.status();updatesEnabled=state.enabled;
        if(socket?.readyState===WebSocket.OPEN)for(const job of state.jobs){if(updateStatuses.get(job.id)!==job.status){socket.send(JSON.stringify({v:1,type:'update-progress',id:job.id,status:job.status}));updateStatuses.set(job.id,job.status);}}
      }catch{updatesEnabled=false;}
      try{await replication.flush('local');}catch{}if(socket?.readyState===WebSocket.OPEN)try{await replication.flush('central');}catch{}await coordinator.drain();})()
      .catch(()=>{lastError='storage';}).finally(()=>{draining=undefined;});
  },5000);timer.unref();connectCentral();
  // Settled history is removed regularly (default after 24 hours), so the journal never fills up and
  // stops the gateway. Settled reports are only needed briefly (to ignore a redelivered report);
  // anything in progress, uncertain, unacknowledged or not yet handed over is always kept.
  const retentionHours=Number(process.env.AGENT_JOURNAL_RETENTION_HOURS??24);
  if(!Number.isFinite(retentionHours)||retentionHours<1)throw new Error('AGENT_JOURNAL_RETENTION_HOURS must be at least 1.');
  const pruneJournal=()=>{
    try{
      // Near the limit (many meters, or central away for weeks): keep only the last hour, and let
      // outcomes central hasn't acknowledged go too. Handovers central still needs are always kept.
      const pressure=journal.size()>=config.queueLimit*0.9,hours=pressure?1:retentionHours;
      const removed=journal.prune(hours*3600000,Date.now(),!pressure);
      if(removed)logger[pressure?'warn':'info'](`Journal: removed ${removed} settled report(s) older than ${hours} hour(s)${pressure?' because it is near its limit':''}; ${journal.size()} kept (limit ${config.queueLimit}).`);
    }catch(error){logger.warn(`Journal pruning failed (${errorText(error)}); it will be retried.`);}
  };
  pruneJournal();
  const pruneTimer=setInterval(pruneJournal,60000);pruneTimer.unref();
  const stop=async()=>{stopped=true;rebroadcast.stop();clearInterval(pruneTimer);stopResolverWatch();stopStaleDnsWatch();clearTimeout(reconnect);clearInterval(timer);central.disconnect();socket?.terminate();await mqtt.endAsync(false);await coordinator.stop();await draining;await historySync;journal.close();};
  const stopResolverWatch=watchResolver(()=>{
    logger.error('This container has no DNS server (Docker copied the host\'s DNS settings before its network was up). Restarting so Docker provides fresh ones.');
    void stop().finally(()=>process.exit(1));
  });
  // The gateway moved to another network (new Wi-Fi) after this container started: its copy of the DNS
  // settings points at the old network's server, so central's name never resolves again until a restart.
  const stopStaleDnsWatch=watchStaleDns(detail=>{
    logger.error(`This container's DNS settings are out of date (${detail}); the gateway probably changed network. Restarting so Docker provides the current ones.`);
    void stop().finally(()=>process.exit(1));
  },{host:new URL(config.centralUrl).hostname});
  return stop;
}
if(require.main===module){
  void runAgent().then(stop=>{for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>{void stop().finally(()=>process.exit(0));});})
    .catch(()=>{logger.error('Agent startup failed. Check role, credential files and enrollment configuration.');process.exit(1);});
}
