import { execFile } from 'child_process';
import { promisify } from 'util';
import { validImageDigest } from '../central/protocol';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { readOwnerSecret } from '../central/secrets';
import type { UpdatePolicy, UpdateDriver } from './controller';
const exec=promisify(execFile);
export type Runner=(program:string,args:string[],env?:NodeJS.ProcessEnv)=>Promise<string>;
const run:Runner=async(program,args,env)=>{
  try{const result=await exec(program,args,{env:env||process.env,timeout:10*60000,maxBuffer:1024*1024});return result.stdout;}
  catch{throw new Error('Updater command failed; deployment held or rolled back.');}
};
/** CLI arguments are fixed locally. Remote input contributes only a validated
 * image digest, never shell text, paths, flags, Compose files or commands. */
/** Network work (signature check, download) is retried over about eight minutes, so a gateway on a
 * flaky link still finishes an update it has been given. */
const RETRY_DELAYS_MS=[15000,30000,60000,120000,240000];
const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
/** Downloads an image's Sigstore bundles from GitHub's attestations API. A public repository's
 * attestations need no login; a token, if the owner set one, only raises GitHub's rate limit. */
export type BundleSource=(repository:string,digest:string)=>Promise<unknown[]>;
const githubBundles:BundleSource=async(repository,digest)=>{
  const token=process.env.GH_TOKEN;
  const response=await fetch(`https://api.github.com/repos/${repository}/attestations/${digest}`,{redirect:'error',signal:AbortSignal.timeout(30000),
    headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',...(token?{Authorization:`Bearer ${token}`}:{})}});
  if(!response.ok)throw new Error(`Attestations unavailable (HTTP ${response.status}).`);
  const body:unknown=await response.json();
  const list=typeof body==='object'&&body!==null&&'attestations' in body&&Array.isArray(body.attestations)?body.attestations:[];
  return list.map((item:unknown)=>typeof item==='object'&&item!==null&&'bundle' in item?item.bundle:null).filter(Boolean);
};
// The container's file system is read-only apart from its tmpfs mounts; gh caches Sigstore's
// trusted root under XDG_CACHE_HOME, so point that at /tmp.
const ghCache=path.join(os.tmpdir(),'updater-gh-cache');
export class DockerDriver implements UpdateDriver {
  private compose:string[];
  private linkFile:string;
  constructor(private policy:UpdatePolicy,private reconnectFile:string,private execute:Runner=run,private wait:(ms:number)=>Promise<void>=sleep,private bundles:BundleSource=githubBundles){
    this.linkFile=path.join(path.dirname(reconnectFile),'central-link.json');
    if(!/^[a-z0-9][a-z0-9_-]*$/.test(policy.project)||!path.isAbsolute(policy.directory)||!/^[-\w.]+\/[-\w.]+$/.test(policy.sourceRepository))throw new Error('Invalid local updater configuration.');
    this.compose=['compose','--project-name',policy.project,'--project-directory',policy.directory,'--env-file',path.join(policy.directory,'.env'),'-f',path.join(policy.directory,'compose.gateway.yaml')];
  }
  private async retrying(work:()=>Promise<void>):Promise<void>{
    for(let attempt=0;;attempt++){
      try{await work();return;}catch(error){if(attempt>=RETRY_DELAYS_MS.length)throw error;await this.wait(RETRY_DELAYS_MS[attempt]);}
    }
  }
  async verify(image:string):Promise<void>{
    if(!validImageDigest(image)||image.split('@')[0]!==this.policy.imageRepository)throw new Error('Image is outside the local trust policy.');
    await this.retrying(()=>this.verifyOnce(image));
  }
  private async verifyOnce(image:string):Promise<void>{
    // The bundles are fetched here and handed to gh as a file: given --bundle, gh needs no GitHub
    // login, so a public repository's gateways need no token. The download itself is not trusted:
    // gh verifies certificate identity, repository, trusted Sigstore roots, signed subject digest
    // and source ref. There is no unsigned fallback.
    const bundles=await this.bundles(this.policy.sourceRepository,image.split('@')[1]);
    if(!bundles.length)throw new Error('Image provenance is missing.');
    fs.mkdirSync(ghCache,{recursive:true,mode:0o700});
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'updater-bundle-'));
    try{
      const file=path.join(directory,'bundles.jsonl');
      fs.writeFileSync(file,bundles.map(bundle=>JSON.stringify(bundle)).join('\n')+'\n',{mode:0o600});
      for(const ref of this.policy.allowedRefs){
        try{await this.execute('gh',['attestation','verify',`oci://${image}`,'--bundle',file,'--repo',this.policy.sourceRepository,
          '--signer-workflow',`${this.policy.sourceRepository}/.github/workflows/ci.yml`,'--source-ref',ref,
          '--cert-oidc-issuer','https://token.actions.githubusercontent.com','--deny-self-hosted-runners','--format','json'],
          {...process.env,XDG_CACHE_HOME:ghCache});return;}
        catch{/* A different locally permitted ref may have signed this digest. */}
      }
    }finally{fs.rmSync(directory,{recursive:true,force:true});}
    throw new Error('Image provenance is missing or does not match the local trust policy.');
  }
  async pull(image:string):Promise<void>{await this.retrying(async()=>{await this.execute('docker',['pull',image]);});}
  async current():Promise<string>{
    const ids=(await this.execute('docker',[...this.compose,'ps','-q','console','agent'])).trim().split(/\s+/);
    if(ids.length!==2||ids.some(id=>!/^[a-f0-9]{12,64}$/.test(id)))throw new Error('Both managed services must be identifiable.');
    const images=await Promise.all(ids.map(id=>this.execute('docker',['inspect','--format','{{.Image}}',id])));
    if(images[0].trim()!==images[1].trim())throw new Error('Agent and Console images differ; manual reconciliation is required.');return images[0].trim();
  }
  async replace(image:string):Promise<void>{
    await this.execute('docker',[...this.compose,'up','--detach','--no-deps','--no-build','--pull','never','--force-recreate','--wait','--wait-timeout','240','console','agent'],
      {...process.env,CONSOLE_IMAGE:image,CONSOLE_DEPLOY_IMAGE:image});
  }
  async healthy():Promise<boolean>{
    try{const output=await this.execute('docker',[...this.compose,'ps','--format','json','console','agent']);
      const text=output.trim();const values:unknown[]=text.startsWith('[')?JSON.parse(text):text.split('\n').filter(Boolean).map(line=>JSON.parse(line));
      return values.length===2&&values.every(item=>typeof item==='object'&&item!==null&&'State' in item&&item.State==='running'&&(!('Health' in item)||!item.Health||item.Health==='healthy'));
    }catch{return false;}
  }
  /** The new agent reconnected to central; or, by the deadline, it reported that central is out of
   * reach for network reasons (no route, DNS, timeout). Then the update stands: the agent works and
   * bills locally, and reports the result when the link returns. A refused connection never counts. */
  async connected(image:string,since:number):Promise<boolean>{
    const until=Date.now()+this.policy.reconnectMs;
    const mark=(file:string)=>{try{const value:unknown=JSON.parse(readOwnerSecret(file));
      return typeof value==='object'&&value!==null&&'image' in value&&value.image===image&&'time' in value&&typeof value.time==='number'&&value.time>=since?value:null;
    }catch{return null;}};
    do{
      if(mark(this.reconnectFile))return true;
      await this.wait(500);
    }while(Date.now()<until);
    const link=mark(this.linkFile);
    return !!link&&'state' in link&&link.state==='unreachable';
  }
}
