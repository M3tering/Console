import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
// Exercise the real script with an isolated Docker command adapter; never touch host services.
test.each([false,true])('deployment preserves data and rolls back on readiness failure=%s', fail => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'console-deploy-'));
  try {
    for(const file of ['auto-compose.sh','compose.yaml'])fs.copyFileSync(file,path.join(dir,file));
    const environment = 'API_TOKEN=token\nAPPLICATION_ID=0b8c1a6e-4f2d-4c8a-9d3e-7a6b5c4d3e2f\nM3TER_MANAGER_PASSWORD=preserve-me\nMQTT_URL=mqtts://existing-broker:8883\nCHEFSTACK_URL=https://network.example\nM3TER_TELEMETRY_LIMIT=250\n';
    fs.writeFileSync(path.join(dir,'.env'),environment);
    fs.mkdirSync(path.join(dir,'.data')); fs.writeFileSync(path.join(dir,'.data','sentinel'),'keep');
    const log=path.join(dir,'calls');
    fs.writeFileSync(path.join(dir,'docker'),`#!/bin/bash
printf '%s\\n' "$*" >> "$DEPLOY_LOG"
case "$*" in
  *'ps -aq console'*) echo old-container ;;
  *'ps -q console'*) echo new-container ;;
  'inspect --format {{.Image}} old-container') echo sha256:old ;;
  'inspect --format {{.Image}} new-container') echo sha256:new ;;
  'inspect --format {{.Config.Image}} old-container') echo ghcr.io/m3tering/console:main ;;
  *'--wait --wait-timeout'*) [[ "$FAIL_READY" != true ]] ;;
esac
`,{mode:0o755});
    const run=spawnSync('bash',['auto-compose.sh','--project-name','existing'],{cwd:dir,encoding:'utf8',env:{...process.env,PATH:dir+':'+process.env.PATH,DEPLOY_LOG:log,FAIL_READY:String(fail)}});
    expect(run.status).toBe(fail?1:0);
    const calls=fs.readFileSync(log,'utf8');
    expect(calls).toContain('pull console');expect(calls).toContain('stop console');expect(calls).toContain('rm --force console');
    expect(calls).not.toMatch(/down|--volumes|system prune|build console/);
    expect(calls.indexOf('pull console')).toBeLessThan(calls.indexOf('stop console'));
    // Only the two role lines are added on success, so plain `docker compose logs -f` follows this role.
    expect(fs.readFileSync(path.join(dir,'.env'),'utf8')).toBe(fail?environment:environment+"# Set by ./auto-compose.sh: plain 'docker compose logs -f' follows the role running here.\nCOMPOSE_FILE=compose.yaml\nCOMPOSE_PROJECT_NAME=existing\n");
    if(!fail)expect(run.stdout).toContain("Logs: run 'docker compose logs -f' here");
    expect(fs.readFileSync(path.join(dir,'.data','sentinel'),'utf8')).toBe('keep');
    if(fail){expect(calls).toContain('logs --tail 80 console');expect(calls).toContain('--force-recreate console');expect(calls).not.toContain('image rm');}
    else expect(calls).toContain('image rm sha256:old');
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

// Central role is chosen from .env; shares the same isolated Docker adapter.
function runCentral(environment:string, existingDb=false, overrides:string[] = []) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'console-central-'));
  try {
    for(const file of ['auto-compose.sh','compose.yaml','compose.central.yaml','compose.external-tls.yaml'])fs.copyFileSync(file,path.join(dir,file));
    fs.writeFileSync(path.join(dir,'.env'),environment);
    for (const file of overrides) fs.writeFileSync(path.join(dir, file), 'services: {}\n');
    fs.mkdirSync(path.join(dir,'.data'));if(existingDb)fs.writeFileSync(path.join(dir,'.data','central.db'),'db');
    const log=path.join(dir,'calls');fs.writeFileSync(log,'');
    fs.writeFileSync(path.join(dir,'docker'),`#!/bin/bash
printf '%s|%s\\n' "$*" "$CONSOLE_IMAGE" >> "$DEPLOY_LOG"
case "$*" in *'ps -q console'*) echo new-container ;; esac
`,{mode:0o755});
    const run=spawnSync('bash',['auto-compose.sh','--project-name','central'],{cwd:dir,encoding:'utf8',env:{...process.env,PATH:dir+':'+process.env.PATH,DEPLOY_LOG:log}});
    return {run,calls:fs.readFileSync(log,'utf8'),environment:fs.readFileSync(path.join(dir,'.env'),'utf8')};
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
}
test('central role deploys console and TLS proxy from the central compose file', () => {
  const {run,calls}=runCentral('CONSOLE_ROLE=central\nCENTRAL_DOMAIN="console.example.test"\nCENTRAL_ADMIN_PASSWORD=a-very-long-password-1\n');
  expect(run.status).toBe(0);
  expect(calls).toContain('-f compose.central.yaml pull console|ghcr.io/fluxion9/console:main');
  expect(calls).toMatch(/up --detach tls-proxy/);
  expect(calls).not.toContain('-f compose.yaml');
  expect(run.stdout).toContain('https://console.example.test');
});
test('central first start refuses a short administrator password before touching Docker', () => {
  const {run,calls}=runCentral('CONSOLE_ROLE=central\nCENTRAL_DOMAIN=console.example.test\nCENTRAL_ADMIN_PASSWORD=short\n');
  expect(run.status).toBe(2);expect(run.stderr).toContain('at least 7 characters');expect(calls).toBe('');
  expect(runCentral('CONSOLE_ROLE=central\nCENTRAL_DOMAIN=console.example.test\nCENTRAL_ADMIN_PASSWORD=7chars!\n').run.status).toBe(0);
});
test('central ignores template ChirpStack placeholders but not other placeholders', () => {
  const base='CONSOLE_ROLE=central\nCENTRAL_DOMAIN=console.example.test\nCENTRAL_ADMIN_PASSWORD=a-very-long-password-1\nAPI_TOKEN=...\nAPPLICATION_ID=...\n';
  expect(runCentral(base).run.status).toBe(0);
  const missingKey=runCentral(base+'ETHEREUM_PRIVATE_KEY="..."\n');
  expect(missingKey.run.status).toBe(2);expect(missingKey.run.stderr).toContain('placeholder values in .env: ETHEREUM_PRIVATE_KEY');
});
test('central restart does not require the bootstrap password', () => {
  expect(runCentral('CONSOLE_ROLE=central\nCENTRAL_DOMAIN=console.example.test\n',true).run.status).toBe(0);
});
test('an unknown role is refused before touching Docker', () => {
  const {run,calls}=runCentral('CONSOLE_ROLE=manager\n');
  expect(run.status).toBe(2);expect(run.stderr).toContain('standalone, central or gateway');expect(calls).toBe('');
});

// Gateway role: Console + agent, owner-only secrets, safe fallback. Fake docker/sudo only.
function runGateway(environment:string,options:{existingUpdater?:boolean;credential?:boolean;journal?:boolean;agentState?:string;enrollOnUp?:boolean;remote?:string;oldFiles?:string;oldHasAgent?:boolean;busyPort?:string}={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'console-gateway-'));
  try {
    for(const file of ['auto-compose.sh','compose.yaml','compose.gateway.yaml','compose.updater.yaml'])fs.copyFileSync(file,path.join(dir,file));
    fs.writeFileSync(path.join(dir,'.env'),environment);
    if(options.remote){spawnSync('git',['init','-q'],{cwd:dir});spawnSync('git',['remote','add','origin',options.remote],{cwd:dir});}
    fs.mkdirSync(path.join(dir,'.data','agent'),{recursive:true,mode:0o700});
    if(options.credential)fs.writeFileSync(path.join(dir,'.data','agent','credential'),'existing-credential-'.padEnd(80,'x'),{mode:0o600});
    if(options.journal)fs.writeFileSync(path.join(dir,'.data','agent','operations.db'),'journal');
    fs.writeFileSync(path.join(dir,'.data','agent','fallback-secret'),'keep-this-existing-secret'.padEnd(43,'k'),{mode:0o644});
    const log=path.join(dir,'calls');fs.writeFileSync(log,'');
    fs.writeFileSync(path.join(dir,'sudo'),'#!/bin/bash\nexec "$@"\n',{mode:0o755});
    // Fake ss: reports a ChirpStack-style listener only when the test asks for a busy port.
    fs.writeFileSync(path.join(dir,'ss'),`#!/bin/bash
if [[ -n "$SS_BUSY" && "$*" == *"sport = :$SS_BUSY"* ]]; then echo 'LISTEN 0 4096 0.0.0.0:'"$SS_BUSY"' 0.0.0.0:* users:(("docker-proxy",pid=1600,fd=4))'; fi
`,{mode:0o755});
    fs.writeFileSync(path.join(dir,'docker'),`#!/bin/bash
printf '%s|%s|%s|%s|%s|remote=%s\\n' "$*" "$CONSOLE_IMAGE" "$UPDATER_IMAGE_REPOSITORY" "$UPDATER_SOURCE_REPOSITORY" "$UPDATER_IMAGE" "$REMOTE_UPDATES_ENABLED" >> "$DEPLOY_LOG"
case "$*" in
  *'service=updater') if [[ "$EXISTING_UPDATER" == true ]]; then echo updater-container; fi ;;
  *'ps -aq console'*) echo old-container ;;
  *'ps -q agent'*) echo agent-container ;;
  *'ps -q console'*) echo new-container ;;
  'inspect --format {{.Image}} old-container') echo sha256:old ;;
  'inspect --format {{.Image}} new-container') echo sha256:new ;;
  'inspect --format {{.Config.Image}} old-container') echo ghcr.io/m3tering/console:main ;;
  *'config_files'*' old-container') echo "$OLD_FILES" ;;
  *'.Config.Env'*' old-container') echo CONSOLE_ROLE=gateway ;;
  'run --rm --entrypoint test '*) [[ "$OLD_HAS_AGENT" != false ]] ;;
  *'{{.State.Status}}'*) echo "$AGENT_STATE" ;;
  *'compose.gateway.yaml up --detach'*'--wait'*) [[ "$ENROLL_ON_UP" == true ]] && printf 'gateway-id:credential' > .data/agent/credential; true ;;
esac
`,{mode:0o755});
    const run=spawnSync('bash',['auto-compose.sh','--project-name','site'],{cwd:dir,encoding:'utf8',env:{...process.env,PATH:dir+':'+process.env.PATH,DEPLOY_LOG:log,
      AGENT_SECRET_UID:String(process.getuid!()),AGENT_READY_INTERVAL:'0',AGENT_STABLE_CHECKS:'2',AGENT_READY_CHECKS:'4',
      AGENT_STATE:options.agentState||'running 0',ENROLL_ON_UP:String(!!options.enrollOnUp),
      OLD_FILES:options.oldFiles||'/site/compose.yaml',OLD_HAS_AGENT:String(options.oldHasAgent!==false),SS_BUSY:options.busyPort||'',EXISTING_UPDATER:String(!!options.existingUpdater),REMOTE_UPDATES_ENABLED:''}});
    const stat=(name:string)=>{try{return fs.statSync(path.join(dir,'.data','agent',name)).mode&0o777;}catch{return null;}};
    return {run,calls:fs.readFileSync(log,'utf8'),env:fs.readFileSync(path.join(dir,'.env'),'utf8'),
      fallback:fs.readFileSync(path.join(dir,'.data','agent','fallback-secret'),'utf8'),modes:{fallback:stat('fallback-secret'),updater:stat('updater-secret'),agentDir:fs.statSync(path.join(dir,'.data','agent')).mode&0o777}};
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
}
const gatewayEnv='CONSOLE_ROLE=gateway\nCENTRAL_URL=wss://console.example.test\nAPPLICATION_ID=0b8c1a6e-4f2d-4c8a-9d3e-7a6b5c4d3e2f\nAPI_TOKEN=token\n';
test('gateway role enrolls: secrets are owner-only, standalone stops before Console and agent start together', () => {
  const environment=gatewayEnv+'AGENT_ENROLLMENT_TOKEN='+'T'.repeat(43)+'\n';
  const {run,calls,env,fallback,modes}=runGateway(environment,{enrollOnUp:true});
  expect(run.stderr).toBe('');expect(run.status).toBe(0);
  expect(calls).toContain('-f compose.gateway.yaml pull console agent|ghcr.io/fluxion9/console:main');
  expect(calls.indexOf('stop console agent')).toBeGreaterThan(calls.indexOf('pull console agent'));
  expect(calls.indexOf('up --detach --no-deps --no-build --pull never --wait --wait-timeout 240 console agent')).toBeGreaterThan(calls.indexOf('rm --force console agent'));
  expect(calls).not.toContain('-f compose.yaml');
  expect(modes).toEqual({fallback:0o600,updater:0o600,agentDir:0o700});
  expect(fallback).toBe('keep-this-existing-secret'.padEnd(43,'k'));
  expect(env).toBe(environment+"# Set by ./auto-compose.sh: plain 'docker compose logs -f' follows the role running here.\nCOMPOSE_FILE=compose.gateway.yaml\nCOMPOSE_PROJECT_NAME=site\n");
  expect(run.stdout).toContain('remove the AGENT_ENROLLMENT_TOKEN line');
});
test('gateway role refuses to start without enrollment or with a bad central URL, before touching Docker', () => {
  const missing=runGateway(gatewayEnv);
  expect(missing.run.status).toBe(2);expect(missing.run.stderr).toContain('AGENT_ENROLLMENT_TOKEN');expect(missing.calls).toBe('');
  const badUrl=runGateway(gatewayEnv.replace('wss://console.example.test','https://console.example.test/agent'),{credential:true});
  expect(badUrl.run.status).toBe(2);expect(badUrl.run.stderr).toContain('CENTRAL_URL');expect(badUrl.calls).toBe('');
});
test('a failed first switch restores standalone only when the agent never handled reports', () => {
  const safe=runGateway(gatewayEnv,{credential:true,agentState:'restarting 1'});
  expect(safe.run.status).toBe(1);
  expect(safe.calls).toContain('stop agent');
  expect(safe.calls).toContain('-f compose.yaml up --detach --no-deps --no-build --pull never --force-recreate console|sha256:old');
  const journal=runGateway(gatewayEnv,{credential:true,journal:true,agentState:'restarting 1'});
  expect(journal.run.status).toBe(1);
  expect(journal.calls).not.toContain('-f compose.yaml up');
  expect(journal.run.stderr).toContain('standalone was NOT restarted');
});

// First run and configuration checks never reach Docker.
function runFresh(files:Record<string,string>) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'console-fresh-'));
  try {
    fs.copyFileSync('auto-compose.sh',path.join(dir,'auto-compose.sh'));
    for(const [name,content] of Object.entries(files))fs.writeFileSync(path.join(dir,name),content);
    const log=path.join(dir,'calls');fs.writeFileSync(log,'');
    fs.writeFileSync(path.join(dir,'docker'),'#!/bin/bash\nprintf "%s\\n" "$*" >> "$DEPLOY_LOG"\n',{mode:0o755});
    const run=spawnSync('bash',['auto-compose.sh'],{cwd:dir,encoding:'utf8',env:{...process.env,PATH:dir+':'+process.env.PATH,DEPLOY_LOG:log}});
    const env=path.join(dir,'.env');
    return {run,calls:fs.readFileSync(log,'utf8'),env:fs.existsSync(env)?fs.readFileSync(env,'utf8'):null,mode:fs.existsSync(env)?fs.statSync(env).mode&0o777:null};
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
}
test('first run creates an owner-only .env from the template and explains what to fill in', () => {
  const template=fs.readFileSync('.env.example','utf8');
  const {run,calls,env,mode}=runFresh({'.env.example':template});
  expect(run.status).toBe(0);expect(env).toBe(template);expect(mode).toBe(0o600);expect(calls).toBe('');
  expect(run.stdout).toContain('API_TOKEN, APPLICATION_ID');expect(run.stdout).toContain('docs/deployment-guide.md');
});
test('template placeholders and a malformed application ID are refused before touching Docker', () => {
  const placeholder=runFresh({'.env':fs.readFileSync('.env.example','utf8')});
  expect(placeholder.run.status).toBe(2);expect(placeholder.calls).toBe('');
  expect(placeholder.run.stderr).toContain('API_TOKEN, APPLICATION_ID, ETHEREUM_PRIVATE_KEY');
  const badId=runFresh({'.env':'API_TOKEN=token\nAPPLICATION_ID=not-a-uuid\n'});
  expect(badId.run.status).toBe(2);expect(badId.run.stderr).toContain('application UUID');expect(badId.calls).toBe('');
});

// The default image follows the GitHub repository this checkout came from.
function runFromRepo(remote:string|null,oldRef:string,extraEnv='') {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'console-repo-'));
  try {
    for(const file of ['auto-compose.sh','compose.yaml'])fs.copyFileSync(file,path.join(dir,file));
    fs.writeFileSync(path.join(dir,'.env'),'API_TOKEN=token\nAPPLICATION_ID=0b8c1a6e-4f2d-4c8a-9d3e-7a6b5c4d3e2f\n'+extraEnv);
    if(remote){spawnSync('git',['init','-q'],{cwd:dir});spawnSync('git',['remote','add','origin',remote],{cwd:dir});}
    const log=path.join(dir,'calls');fs.writeFileSync(log,'');
    fs.mkdirSync(path.join(dir,'bin'));
    fs.writeFileSync(path.join(dir,'bin','docker'),`#!/bin/bash
printf '%s|%s\\n' "$*" "$CONSOLE_IMAGE" >> "$DEPLOY_LOG"
case "$*" in
  *'ps -aq console'*) echo old-container ;;
  *'ps -q console'*) echo new-container ;;
  'inspect --format {{.Image}} old-container') echo sha256:old ;;
  'inspect --format {{.Image}} new-container') echo sha256:new ;;
  'inspect --format {{.Config.Image}} old-container') echo "$OLD_REF" ;;
esac
`,{mode:0o755});
    const run=spawnSync('bash',['auto-compose.sh','--project-name','site'],{cwd:dir,encoding:'utf8',env:{...process.env,CONSOLE_IMAGE:'',PATH:path.join(dir,'bin')+':'+process.env.PATH,DEPLOY_LOG:log,OLD_REF:oldRef}});
    const pulled=/pull console\|(\S+)/.exec(fs.readFileSync(log,'utf8'))?.[1];
    return {run,pulled};
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
}
test.each([
  ['an SSH remote is lower-cased into the GHCR name','git@github.com:Fluxion9/Console.git','ghcr.io/fluxion9/console:main','','ghcr.io/fluxion9/console:main'],
  ['a switched remote moves off the old repository image','https://github.com/fluxion9/Console','ghcr.io/m3tering/console:main','','ghcr.io/fluxion9/console:main'],
  ['a branch tag from the same repository is kept','https://github.com/M3tering/Console.git','ghcr.io/m3tering/console:feat-x','','ghcr.io/m3tering/console:feat-x'],
  ['CONSOLE_IMAGE in .env is ignored in favour of the repository','git@github.com:fluxion9/Console.git','ghcr.io/m3tering/console:main','CONSOLE_IMAGE=ghcr.io/m3tering/console:v2\n','ghcr.io/fluxion9/console:main'],
  ['without git the previous default is kept',null,'ghcr.io/m3tering/console:main','','ghcr.io/m3tering/console:main'],
  ['a container on the removed -browser image moves to the normal image','git@github.com:fluxion9/Console.git','ghcr.io/fluxion9/console-browser:main','BROWSER_ENABLED=true\n','ghcr.io/fluxion9/console:main'],
  ['without git a -browser image still moves to the normal default',null,'ghcr.io/m3tering/console-browser:feat-x','','ghcr.io/m3tering/console:main'],
])('%s',(_name,remote,oldRef,extraEnv,expected)=>{
  const {run,pulled}=runFromRepo(remote,oldRef,extraEnv);
  expect(run.stderr).toBe('');expect(run.status).toBe(0);expect(pulled).toBe(expected);
});

test('a leftover BROWSER_ENABLED line gets a note that the Browser app is gone',()=>{
  const {run}=runFromRepo('git@github.com:fluxion9/Console.git','ghcr.io/fluxion9/console:main','BROWSER_ENABLED=true\n');
  expect(run.status).toBe(0);expect(run.stdout).toContain('the Browser app has been removed');
});

test('remote updates: the updater runs with trust taken from the checkout repository',()=>{
  const {run,calls}=runGateway(gatewayEnv+'REMOTE_UPDATES_ENABLED=true\n',{credential:true,remote:'git@github.com:Fluxion9/Console.git'});
  expect(run.stderr).toBe('');expect(run.status).toBe(0);
  expect(calls).toContain('-f compose.gateway.yaml -f compose.updater.yaml');
  expect(calls.indexOf('stop updater')).toBeGreaterThan(-1);
  expect(calls.indexOf('stop updater')).toBeLessThan(calls.indexOf('stop console agent'));
  expect(calls).toContain('up --detach --no-deps --force-recreate updater|ghcr.io/fluxion9/console:main|ghcr.io/fluxion9/console|Fluxion9/Console|ghcr.io/fluxion9/console-updater:main');
});
test('remote updates are on by default, so central can update the gateway',()=>{
  const {run,calls}=runGateway(gatewayEnv,{credential:true,remote:'git@github.com:fluxion9/Console.git'});
  expect(run.stderr).toBe('');expect(run.status).toBe(0);
  expect(calls).toMatch(/compose\.updater\.yaml up --detach --no-deps --force-recreate updater\|.*\|remote=true/);
});
test('REMOTE_UPDATES_ENABLED=false keeps the updater off, and tells a running one to stop accepting updates',()=>{
  const off=runGateway(gatewayEnv+'REMOTE_UPDATES_ENABLED=false\n',{credential:true,remote:'git@github.com:fluxion9/Console.git'});
  expect(off.run.status).toBe(0);expect(off.calls).not.toContain('compose.updater.yaml');
  const running=runGateway(gatewayEnv+'REMOTE_UPDATES_ENABLED=false\n',{credential:true,remote:'git@github.com:fluxion9/Console.git',existingUpdater:true});
  expect(running.run.status).toBe(0);
  expect(running.calls).toMatch(/compose\.updater\.yaml up --detach --no-deps --force-recreate updater\|.*\|remote=false/);
});
test('by default a checkout without a GitHub remote still deploys, with remote updates off',()=>{
  const {run,calls}=runGateway(gatewayEnv,{credential:true});
  expect(run.status).toBe(0);expect(run.stdout).toContain('remote updates are off because this checkout has no GitHub origin remote');
  expect(calls).not.toContain('compose.updater.yaml');
});
test('an invalid REMOTE_UPDATES_ENABLED stops before anything changes',()=>{
  const {run,calls}=runGateway(gatewayEnv+'REMOTE_UPDATES_ENABLED=yes\n',{credential:true,remote:'git@github.com:fluxion9/Console.git'});
  expect(run.status).toBe(2);expect(run.stderr).toContain('must be true or false');expect(calls).not.toContain('pull');
});
test('remote updates are refused without a GitHub origin remote to trust',()=>{
  const {run,calls}=runGateway(gatewayEnv+'REMOTE_UPDATES_ENABLED=true\n',{credential:true});
  expect(run.status).toBe(2);expect(run.stderr).toContain('GitHub origin remote');expect(calls).not.toContain('pull');
});
test('the updater has no built-in trusted repository',async()=>{
  const saved={...process.env};
  try{
    Object.assign(process.env,{UPDATER_DEPLOY_DIRECTORY:'/deploy',UPDATER_STATE_DIRECTORY:'/state',UPDATER_SOCKET:'/agent/u.sock',UPDATER_SECRET_PATH:'/agent/s'});
    delete process.env.UPDATER_IMAGE_REPOSITORY;delete process.env.UPDATER_SOURCE_REPOSITORY;
    const { runUpdater }=await import('../../src/updater/index');
    await expect(runUpdater()).rejects.toThrow('UPDATER_IMAGE_REPOSITORY and UPDATER_SOURCE_REPOSITORY are required.');
  }finally{process.env=saved;}
});

test('a standalone container with CONSOLE_ROLE=gateway leaked from .env is still treated as standalone',()=>{
  // The incident: the restored standalone Console read CONSOLE_ROLE=gateway through env_file.
  const {run,calls}=runGateway(gatewayEnv,{credential:true,journal:true,agentState:'restarting 1',oldFiles:'/site/compose.yaml'});
  expect(run.status).toBe(1);
  expect(calls).not.toContain('--force-recreate console agent|sha256:old');
  expect(run.stderr).toContain('standalone was NOT restarted');
  expect(run.stderr).toContain('Agent check: the agent stopped or restarted (status restarting, restarts 1)');
});
test('a gateway pair is never rolled back onto an image without the agent',()=>{
  const {run,calls}=runGateway(gatewayEnv,{credential:true,journal:true,agentState:'restarting 1',oldFiles:'/site/compose.gateway.yaml',oldHasAgent:false});
  expect(run.status).toBe(1);
  expect(calls).toContain('run --rm --entrypoint test sha256:old -f /opt/app/dist/agent/index.js');
  expect(calls).not.toContain('--force-recreate console agent|sha256:old');
  expect(run.stderr).toContain('previous image has no agent');
});
test('a gateway pair rolls back to a previous image that does contain the agent',()=>{
  const {run,calls}=runGateway(gatewayEnv,{credential:true,journal:true,agentState:'restarting 1',oldFiles:'/site/compose.gateway.yaml'});
  expect(run.status).toBe(1);
  expect(calls).toContain('up --detach --no-deps --no-build --pull never --force-recreate console agent|sha256:old');
});
test('an agent that never enrolls is reported as such',()=>{
  const {run}=runGateway(gatewayEnv+'AGENT_ENROLLMENT_TOKEN='+'T'.repeat(43)+'\n');
  expect(run.status).toBe(1);expect(run.stderr).toContain('never stored a credential');
});

test('a fallback port taken by another program stops the switch and restores what was running',()=>{
  const {run,calls}=runGateway(gatewayEnv,{credential:true,busyPort:'3011'});
  expect(run.status).toBe(2);
  expect(run.stderr).toContain('Port 3011 is already used by docker-proxy');
  expect(calls).toContain('stop console agent');
  expect(calls).not.toContain('rm --force');expect(calls).not.toContain('up --detach');
  expect(calls).toContain('start console');
});
test('GATEWAY_FALLBACK_PORT in .env moves the check to that port',()=>{
  expect(runGateway(gatewayEnv+'GATEWAY_FALLBACK_PORT=3101\n',{credential:true,busyPort:'3011'}).run.status).toBe(0);
  expect(runGateway(gatewayEnv+'GATEWAY_FALLBACK_PORT=3101\n',{credential:true,busyPort:'3101'}).run.status).toBe(2);
});

test('the role lines in .env are updated in place, keep the file owner-only, and are not duplicated', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'console-role-'));
  try {
    for(const file of ['auto-compose.sh','compose.yaml','compose.central.yaml','compose.external-tls.yaml'])fs.copyFileSync(file,path.join(dir,file));
    fs.writeFileSync(path.join(dir,'.env'),'CONSOLE_ROLE=central\nCENTRAL_DOMAIN=console.example.test\nCOMPOSE_FILE=compose.yaml\n',{mode:0o600});
    fs.mkdirSync(path.join(dir,'.data'));fs.writeFileSync(path.join(dir,'.data','central.db'),'db');
    fs.writeFileSync(path.join(dir,'docker'),"#!/bin/bash\ncase \"$*\" in *'ps -q console'*) echo new-container ;; esac\n",{mode:0o755});
    const run=()=>spawnSync('bash',['auto-compose.sh','--project-name','central'],{cwd:dir,encoding:'utf8',env:{...process.env,PATH:dir+':'+process.env.PATH}});
    expect(run().status).toBe(0);expect(run().status).toBe(0);
    const env=fs.readFileSync(path.join(dir,'.env'),'utf8');
    expect(env.match(/^COMPOSE_FILE=/gm)).toHaveLength(1);expect(env).toContain('COMPOSE_FILE=compose.central.yaml');
    expect(env.match(/^COMPOSE_PROJECT_NAME=central$/gm)).toHaveLength(1);
    expect(fs.statSync(path.join(dir,'.env')).mode&0o777).toBe(0o600);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('prover-batch.sh runs the batch script in the running Console, using the role\'s compose file', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'console-prover-'));
  try {
    fs.copyFileSync('prover-batch.sh',path.join(dir,'prover-batch.sh'));fs.chmodSync(path.join(dir,'prover-batch.sh'),0o755);
    fs.mkdirSync(path.join(dir,'scripts'));fs.writeFileSync(path.join(dir,'scripts','prover-batch.cjs'),'// batch script\n');
    const log=path.join(dir,'calls');
    fs.writeFileSync(path.join(dir,'docker'),`#!/bin/bash
printf '%s\\n' "$*" >> "$DEPLOY_LOG"
case "$*" in *' ps -q console') [[ "$RUNNING" == true ]] && echo container ;; *' console node -') cat >> "$DEPLOY_LOG" ;; esac
`,{mode:0o755});
    const run=(env:string,running=true,args:string[]=[])=>{fs.writeFileSync(path.join(dir,'.env'),env);fs.writeFileSync(log,'');
      const r=spawnSync('bash',['prover-batch.sh',...args],{cwd:dir,encoding:'utf8',env:{...process.env,PATH:dir+':'+process.env.PATH,DEPLOY_LOG:log,RUNNING:String(running)}});
      return {r,calls:fs.readFileSync(log,'utf8')};};
    let {r,calls}=run('CONSOLE_ROLE=central\nCOMPOSE_FILE=compose.central.yaml\nCOMPOSE_PROJECT_NAME=console\n');
    expect(r.status).toBe(0);
    expect(calls).toContain('compose -f compose.central.yaml --project-name console exec -T -e PROVER_BATCH_LIMIT=100 console node -');
    expect(calls).toContain('// batch script');
    ({r,calls}=run('CONSOLE_ROLE=central\n',true,['--limit','250']));expect(calls).toContain('compose -f compose.central.yaml exec -T -e PROVER_BATCH_LIMIT=250 console node -');
    ({r,calls}=run('API_TOKEN=x\n',true,['--all']));expect(calls).toContain('compose -f compose.yaml exec -T -e PROVER_BATCH_LIMIT=0 console node -');
    for(const bad of [['--limit','0'],['--limit','x'],['--nope']]){({r,calls}=run('CONSOLE_ROLE=central\n',true,bad));expect(r.status).toBe(2);expect(calls).toBe('');}
    ({r,calls}=run('CONSOLE_ROLE=central\n',false));expect(r.status).toBe(1);expect(r.stderr).toContain("isn't running");expect(calls).not.toContain('exec -T');
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('the command scripts pass every file of a multi-file COMPOSE_FILE (central behind an external TLS proxy)', () => {
  for (const [script, helper] of [['prover-batch.sh','prover-batch.cjs'],['prover-pending.sh','prover-pending.cjs'],['journal-status.sh','journal-status.cjs']]) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'console-multi-'));
    try {
      fs.copyFileSync(script,path.join(dir,script));
      fs.mkdirSync(path.join(dir,'scripts'));fs.writeFileSync(path.join(dir,'scripts',helper),'// helper\n');
      const log=path.join(dir,'calls');fs.writeFileSync(log,'');
      fs.writeFileSync(path.join(dir,'docker'),`#!/bin/bash
printf '%s\\n' "$*" >> "$DEPLOY_LOG"
case "$*" in *' ps -q console') echo container ;; *' printenv AGENT_QUEUE_LIMIT') echo 50000 ;; *' console node -') cat >/dev/null ;; esac
`,{mode:0o755});
      fs.writeFileSync(path.join(dir,'.env'),'CONSOLE_ROLE=central\nCOMPOSE_FILE=compose.central.yaml:compose.external-tls.yaml\nCOMPOSE_PROJECT_NAME=console\n');
      const r=spawnSync('bash',[script],{cwd:dir,encoding:'utf8',env:{...process.env,PATH:dir+':'+process.env.PATH,DEPLOY_LOG:log}});
      expect(r.status).toBe(0);
      const calls=fs.readFileSync(log,'utf8');
      expect(calls).toContain('compose -f compose.central.yaml -f compose.external-tls.yaml --project-name console exec -T');
      expect(calls).not.toContain('compose.central.yaml:compose.external-tls.yaml');
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
  }
});

test('prover-pending.sh lists pending readings in the running Console, read-only', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'console-pending-'));
  try {
    fs.copyFileSync('prover-pending.sh',path.join(dir,'prover-pending.sh'));
    fs.mkdirSync(path.join(dir,'scripts'));fs.writeFileSync(path.join(dir,'scripts','prover-pending.cjs'),'// pending script\n');
    const log=path.join(dir,'calls');
    fs.writeFileSync(path.join(dir,'docker'),`#!/bin/bash
printf '%s\\n' "$*" >> "$DEPLOY_LOG"
case "$*" in *' ps -q console') echo container ;; *' console node -') cat >> "$DEPLOY_LOG" ;; esac
`,{mode:0o755});
    fs.writeFileSync(path.join(dir,'.env'),'CONSOLE_ROLE=central\nCOMPOSE_FILE=compose.central.yaml\n');
    const run=(...args:string[])=>{fs.writeFileSync(log,'');const r=spawnSync('bash',['prover-pending.sh',...args],{cwd:dir,encoding:'utf8',env:{...process.env,PATH:dir+':'+process.env.PATH,DEPLOY_LOG:log}});return {r,calls:fs.readFileSync(log,'utf8')};};
    let {r,calls}=run();expect(r.status).toBe(0);
    expect(calls).toContain('compose -f compose.central.yaml exec -T -e PROVER_PENDING_SHOW=10 console node -');expect(calls).toContain('// pending script');
    ({calls}=run('--show','0'));expect(calls).toContain('PROVER_PENDING_SHOW=0 console');
    ({calls}=run('--show','all'));expect(calls).toContain('PROVER_PENDING_SHOW=1000000000 console');
    for(const bad of [['--show','x'],['--show'],['--nope']]){({r,calls}=run(...bad));expect(r.status).toBe(2);expect(calls).toBe('');}
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('journal-status.sh shows the journal with the limit the running agent uses', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'console-journal-'));
  try {
    fs.copyFileSync('journal-status.sh',path.join(dir,'journal-status.sh'));
    fs.mkdirSync(path.join(dir,'scripts'));fs.writeFileSync(path.join(dir,'scripts','journal-status.cjs'),'// journal script\n');
    const log=path.join(dir,'calls');
    fs.writeFileSync(path.join(dir,'docker'),`#!/bin/bash
printf '%s\\n' "$*" >> "$DEPLOY_LOG"
case "$*" in *' ps -q console') echo container ;; *' agent printenv AGENT_QUEUE_LIMIT') echo 10000 ;; *' console node -') cat >> "$DEPLOY_LOG" ;; esac
`,{mode:0o755});
    fs.writeFileSync(path.join(dir,'.env'),'CONSOLE_ROLE=gateway\nCOMPOSE_FILE=compose.gateway.yaml\nCOMPOSE_PROJECT_NAME=console\n');
    const run=(...args:string[])=>{fs.writeFileSync(log,'');const r=spawnSync('bash',['journal-status.sh',...args],{cwd:dir,encoding:'utf8',env:{...process.env,PATH:dir+':'+process.env.PATH,DEPLOY_LOG:log}});return {r,calls:fs.readFileSync(log,'utf8')};};
    let {r,calls}=run();expect(r.status).toBe(0);
    expect(calls).toContain('compose -f compose.gateway.yaml --project-name console exec -T -e JOURNAL_SHOW=20 -e JOURNAL_LIMIT=10000 console node -');
    expect(calls).toContain('// journal script');
    ({calls}=run('--show','100'));expect(calls).toContain('JOURNAL_SHOW=100 -e JOURNAL_LIMIT=10000');
    for(const bad of [['--show','x'],['--nope']]){({r,calls}=run(...bad));expect(r.status).toBe(2);expect(calls).toBe('');}
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('external TLS keeps the bundled proxy off and records both Compose files', () => {
  const {run,calls} = runCentral('CONSOLE_ROLE=central\nCENTRAL_DOMAIN=console.example.test\nCENTRAL_EXTERNAL_TLS=true\nCENTRAL_ADMIN_PASSWORD=long-password\n');
  expect(run.status).toBe(0);
  expect(calls).toContain('-f compose.central.yaml -f compose.external-tls.yaml');
  expect(calls).not.toContain('up --detach tls-proxy');
});

test('central preserves operator overrides in order when switching the base file', () => {
  const overrides = ['compose.waku-edge.yaml', 'metrics & logs.yaml'];
  const settings = 'CONSOLE_ROLE=central\nCENTRAL_DOMAIN=console.example.test\nCENTRAL_EXTERNAL_TLS=true\n';
  const original = 'compose.yaml:./compose.external-tls.yaml:' + overrides.join(':');
  const deployed = runCentral(settings + 'COMPOSE_FILE=' + original + '\n', true, overrides);
  expect(deployed.run.status).toBe(0);
  expect(deployed.calls).toContain('-f compose.central.yaml -f compose.external-tls.yaml -f compose.waku-edge.yaml -f metrics & logs.yaml config --quiet');
  expect(deployed.environment.split('\n')).toContain('COMPOSE_FILE=compose.central.yaml:compose.external-tls.yaml:' + overrides.join(':'));
});

test('a missing operator override stops deployment before changing services or settings', () => {
  const environment = 'CONSOLE_ROLE=central\nCENTRAL_DOMAIN=console.example.test\nCOMPOSE_FILE=compose.central.yaml:missing.yaml\n';
  const deployed = runCentral(environment, true);
  expect(deployed.run.status).toBe(2);
  expect(deployed.run.stderr).toContain('Cannot read configured Compose override: missing.yaml');
  expect(deployed.calls).not.toMatch(/pull |stop |rm --force|up --detach/);
  expect(deployed.environment).toBe(environment);
});

test('the pending command lists from the finalized nonce even when the head has advanced', async () => {
  const nonce = jest.fn(async (_id: number, options?: {blockTag: string}) => options?.blockTag === 'finalized' ? 2 : 3);
  const readings = jest.fn((_id: number, confirmed: number) => [{nonce: 2}, {nonce: 3}].filter(row => row.nonce > confirmed));
  const log = jest.fn();
  const exit = jest.fn();
  class Database {
    prepare(sql: string) {
      return {all: sql.includes('FROM meters') ? () => [{tokenId: 7, devEui: 'meter7'}] : readings};
    }
  }
  const modules = {
    'better-sqlite3': Database,
    ethers: {JsonRpcProvider: class {destroy() {}}, Contract: class {nonce = nonce;}}
  };
  await require('node:vm').runInNewContext(fs.readFileSync('scripts/prover-pending.cjs', 'utf8'), {
    require: (name: keyof typeof modules) => modules[name],
    process: {env: {PROVER_PENDING_SHOW: '0'}, exit}, console: {log, error: log}
  });
  expect(nonce).toHaveBeenCalledWith(7, {blockTag: 'finalized'});
  expect(readings).toHaveBeenCalledWith(7, 2);
  expect(log).toHaveBeenCalledWith('1 reading(s) pending for the prover in total.');
  expect(exit).toHaveBeenCalledWith(0);
});
