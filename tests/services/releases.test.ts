import { ReleaseCheck, runningRevision, updateState } from '../../src/central/releases';

const digest=`sha256:${'e'.repeat(64)}`;
function registry(answers:Array<{status:number;digest?:string}>){
  const calls:Array<{url:string;init?:{method?:string;headers?:Record<string,string>}}>=[];
  const fetcher=jest.fn(async(url:string,init?:{method?:string;headers?:Record<string,string>})=>{
    calls.push({url,init});
    if(url.includes('/token'))return {ok:true,status:200,headers:{get:()=>null},json:async()=>({token:'anonymous'})};
    const answer=answers.shift()!;
    return {ok:answer.status<300,status:answer.status,headers:{get:(name:string)=>name==='docker-content-digest'?answer.digest??null:null},json:async()=>({})};
  });
  return {fetcher,calls};
}

test('the latest build is the multi-platform digest of the tag, checked with one HEAD request and cached',async()=>{
  let now=1000;const {fetcher,calls}=registry([{status:200,digest},{status:200,digest:`sha256:${'f'.repeat(64)}`}]);
  const check=new ReleaseCheck('ghcr.io/fluxion9/console','main',fetcher,60000,()=>now);
  expect(check.current()).toMatchObject({image:null,error:null});
  const release=await check.latest();
  expect(release).toEqual({image:`ghcr.io/fluxion9/console@${digest}`,revision:'eeeeeeeeeeee',checkedAt:1000,error:null});
  expect(calls[0].url).toBe('https://ghcr.io/token?service=ghcr.io&scope=repository:fluxion9/console:pull');
  expect(calls[1]).toMatchObject({url:'https://ghcr.io/v2/fluxion9/console/manifests/main',init:{method:'HEAD'}});
  expect(calls[1].init!.headers!.Accept.startsWith('application/vnd.oci.image.index.v1+json')).toBe(true);
  now+=30000;await check.latest();expect(fetcher).toHaveBeenCalledTimes(2);// Cached.
  expect((await check.latest(true)).revision).toBe('ffffffffffff');expect(fetcher).toHaveBeenCalledTimes(4);
});

test('concurrent checks share one request; a failed check keeps the last good build',async()=>{
  const {fetcher}=registry([{status:200,digest},{status:503}]);
  const check=new ReleaseCheck('ghcr.io/fluxion9/console','main',fetcher,0);
  await Promise.all([check.latest(),check.latest(),check.latest()]);expect(fetcher).toHaveBeenCalledTimes(2);
  const failed=await check.latest();
  expect(failed.image).toBe(`ghcr.io/fluxion9/console@${digest}`);expect(failed.error).toContain('registry answered 503');
});

test('a missing tag, a missing digest and an unconfigured repository are reported, never invented',async()=>{
  expect((await new ReleaseCheck('ghcr.io/fluxion9/console','main',registry([{status:404}]).fetcher).latest()).error).toContain('tag main is not published');
  expect((await new ReleaseCheck('ghcr.io/fluxion9/console','main',registry([{status:200}]).fetcher).latest()).error).toContain('no digest');
  const none=new ReleaseCheck(null);expect((await none.latest()).error).toContain('No release repository');
  for(const bad of ['docker.io/x/y','ghcr.io/x','ghcr.io/X/y'])expect(()=>new ReleaseCheck(bad)).toThrow();
  expect(()=>new ReleaseCheck('ghcr.io/x/y','../main')).toThrow();
});

test('a gateway update state follows its reported build, its owner switch and its jobs',()=>{
  const release={image:`ghcr.io/x/y@${digest}`,revision:'eeeeeeeeeeee',checkedAt:1,error:null};
  const health=(version:string,updatesEnabled=true)=>({version,updatesEnabled});
  expect(runningRevision('2.0.0+sha.eeeeeeeeeeee')).toBe('eeeeeeeeeeee');expect(runningRevision('2.0.0')).toBeNull();
  expect(updateState(health('2.0.0+sha.eeeeeeeeeeee'),null,[],release)).toBe('current');
  expect(updateState(health('2.0.0+sha.aaaaaaaaaaaa'),null,[],release)).toBe('available');
  expect(updateState(health('2.0.0'),null,[],release)).toBe('unknown');
  expect(updateState(health('2.0.0+sha.aaaaaaaaaaaa',false),null,[],release)).toBe('disabled');
  expect(updateState(null,null,[],release)).toBe('disabled');
  expect(updateState(health('2.0.0+sha.aaaaaaaaaaaa'),null,[{status:'downloading'}],release)).toBe('pending');
  expect(updateState(health('2.0.0+sha.aaaaaaaaaaaa'),null,[{status:'rolled-back'}],release)).toBe('available');
  expect(updateState(health('2.0.0+sha.aaaaaaaaaaaa'),null,[],{...release,image:null,revision:null})).toBe('unknown');
});
