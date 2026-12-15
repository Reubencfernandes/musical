import type {Client} from '@gradio/client';
import type {Download} from '@/lib/types';
import {ENGINE,FLASH,FLASH_SPACE,FLASH_SPACE_LONGEST,JOBS,type Engine,type Input,type Job,type Spec,asFile,explain,num,route,text} from '@/lib/jobs';
import {encodeWav} from './audio';
import type {Model} from './models';

/** Raised when the session has lapsed, so the studio can show sign-in without losing the project. */
export class SignedOut extends Error{}

/** How far a job has got: the engine's own fraction when it reports one, and the queue's estimate of the time left. */
export type Progress={fraction:number|null;eta:number|null;queue:number|null;running:boolean};
/** A stretch of a song Flash has just made, as planar 48 kHz float samples, in order. */
export type Chunk={rate:number;channels:Float32Array[]};
/**
 * `job` hears the server's ID for a Modal job as soon as it exists, so the
 * caller can keep it and pick the job up again after a refresh (resumeJob).
 * Jobs on the Hugging Face Spaces run in the page itself and have no such ID.
 * `stream` hears each new stretch of audio while Flash makes the song on ZeroGPU,
 * and `restart` that anything heard so far is void because the job moved to Modal.
 */
type Call={signal:AbortSignal;status:(text:string)=>void;progress?:(p:Progress)=>void;job?:(id:string)=>void;
 stream?:(chunk:Chunk)=>void;restart?:()=>void};

/**
 * Abort with this reason when the page is going away rather than the user
 * stopping the job: a Modal job then keeps running, to be picked up again.
 */
export const LEAVING='leaving';

let cached:{token:string;expires:number}|null=null;
/**
 * The signed-in user's Hugging Face token. The browser calls the engines
 * itself, so each user's requests come from their own connection and count
 * against their own GPU allowance.
 */
export async function hfToken(){
 if(cached&&cached.expires-60000>Date.now())return cached.token;
 const response=await fetch('/api/auth/token',{cache:'no-store'});
 const data=await response.json().catch(()=>({}));
 if(response.status===401){cached=null;throw new SignedOut(data.error||'Sign in again to continue.');}
 if(!response.ok||typeof data.token!=='string')throw new Error('Could not reach Kiku AI. Check your connection and try again.');
 cached={token:data.token,expires:Number(data.expires)||Date.now()+600000};
 return cached.token;
}

/** Drop the cached token, after the user signs in again (perhaps with more permissions). */
export function forgetToken(){cached=null;}

const pause=(ms:number,signal:AbortSignal)=>new Promise<void>(done=>{
 const timer=setTimeout(done,ms);
 signal.addEventListener('abort',()=>{clearTimeout(timer);done();},{once:true});
});

/**
 * Failures that are Hugging Face's gateway or a Space waking up, not the job:
 * rate limits, 5xx answers (often as an HTML error page) and dropped
 * connections. These are worth retrying; anything else is a real error.
 */
const PASSING=/\b(429|50[0234])\b|too many requests|starting|bad gateway|<!doctype html|<html|fetch failed|failed to fetch|network/i;

/** Connect to a Space by its own URL, riding out short gateway refusals with a jittered backoff. */
async function connect(engine:Engine,token:string,status:(text:string)=>void,signal:AbortSignal){
 const {Client}=await import('@gradio/client');
 const waits=[3000,6000,12000,24000];
 for(let attempt=0;;attempt++){
  try{return await Client.connect(engine.origin,{events:['status','data'],token:token as `hf_${string}`});}
  catch(error){
   const message=error instanceof Error?error.message:String(error);
   if(!PASSING.test(message)||attempt>=waits.length||signal.aborted)throw error;
   status('Hugging Face is busy. Trying again in a moment…');
   await pause(waits[attempt]+Math.random()*2000,signal);
   if(signal.aborted)throw error;
  }
 }
}

/** Seconds of audio in a 16-bit WAV, read from its header; null for other formats. */
async function wavSeconds(file:Blob){
 const head=new DataView(await file.slice(0,44).arrayBuffer());
 if(head.byteLength<44||head.getUint32(0)!==0x52494646||head.getUint32(8)!==0x57415645)return null;
 const rate=head.getUint32(24,true),channels=head.getUint16(22,true);
 return rate&&channels?(file.size-44)/(rate*channels*2):null;
}

const offline=()=>typeof navigator!=='undefined'&&navigator.onLine===false;
/** Resolves when the browser is back online, or the job is stopped. */
const backOnline=(signal:AbortSignal)=>new Promise<void>(done=>{
 if(!offline()){done();return;}
 const finish=()=>{window.removeEventListener('online',finish);signal.removeEventListener('abort',finish);done();};
 window.addEventListener('online',finish);signal.addEventListener('abort',finish,{once:true});
});

/**
 * Flash runs on our private Modal GPU, through the authenticated
 * app server. The job lives on the server, not in this connection: when
 * Hugging Face's proxy drops the stream, or the browser goes offline, this
 * reattaches and carries on from the last event it saw instead of losing the
 * generation.
 */
async function runModal<T>(name:Job,input:Input,call:Call):Promise<T>{
 const {signal,status}=call;
 const form=input instanceof FormData?input:new FormData();
 if(!(input instanceof FormData))for(const [key,value] of Object.entries(input))if(value!==undefined&&value!==null)form.append(key,String(value));
 status('Starting Modal GPU…');
 const response=await fetch('/api/modal/jobs?job='+encodeURIComponent(name),{method:'POST',body:form,signal}).catch(error=>{
  if(signal.aborted)throw error;throw new Error('Could not reach Kiku. Check your connection and try again; nothing was started.');});
 if(!response.ok){
  const data=await response.json().catch(()=>({}));
  if(response.status===401)throw new SignedOut(data.error||'Sign in again to continue.');
  // A 502-504 with no message is Hugging Face's proxy answering while Kiku itself restarts (a new deployment).
  throw new Error(data.error||(response.status>=502&&response.status<=504?'Kiku is restarting. Try again in a minute; nothing was started.'
   :'Could not reach the Modal GPU. Try again.'));
 }
 return followModal<T>(response,'',call);
}

/** Pick up a Modal job started before a refresh, by the ID `job` heard, and follow it to its result. */
export function resumeJob<T>(id:string,call:Call):Promise<T>{
 call.status('Picking up where this left off…');
 return followModal<T>(null,id,call);
}

async function followModal<T>(response:Response|null,id:string,{signal,status,progress,job}:Call):Promise<T>{
 let seq=0,result:T|undefined,failure:string|null=null;
 const receive=(line:string)=>{
  if(!line.trim())return;
  const event=JSON.parse(line);
  if(event.type==='job'){if(!id){id=event.id;job?.(id);}return;}
  if(typeof event.seq==='number'){if(event.seq<=seq)return;seq=event.seq;}
  if(event.type==='error')failure=String(event.error||'The Modal generation could not finish.');
  if(event.type==='status'){status(event.message);if(event.progress)progress?.(event.progress);}
  if(event.type==='result')result=event.data as T;
 };
 const read=async(response:Response)=>{
  if(!response.body)return;
  const reader=response.body.getReader(),decoder=new TextDecoder();let pending='';
  try{
   for(;;){
    const {done,value}=await reader.read();signal.throwIfAborted();
    pending+=decoder.decode(value,{stream:!done});
    let newline:number;while((newline=pending.indexOf('\n'))>=0){receive(pending.slice(0,newline));pending=pending.slice(newline+1);}
    if(done){receive(pending);return;}
   }
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 };
 // Stopping a job in the studio stops it on the GPU too; leaving the page does not.
 const cancel=()=>{if(id&&signal.reason!==LEAVING&&result===undefined&&failure===null)void fetch('/api/modal/jobs?id='+encodeURIComponent(id),{method:'DELETE',keepalive:true}).catch(()=>{});};
 signal.addEventListener('abort',cancel,{once:true});
 // Before reattaching, wait until the browser is back online, or back off after a
 // dropped connection. Only dropped connections count against the retries.
 let drops=0;
 const wait=async()=>{
  if(offline()){status('You are offline. This carries on by itself when you are back online…');await backOnline(signal);}
  else{
   if(drops>=8)throw new Error('The connection to Kiku dropped and could not be restored. Try again; your project is safe.');
   status('Connection dropped. Reconnecting…');await pause(Math.min(15000,1000*2**drops++),signal);
  }
  signal.throwIfAborted();
 };
 try{
  for(;;){
   if(response){
    await read(response).catch(error=>{if(signal.aborted)throw error;});
    if(failure!==null)throw new Error(failure);
    if(result!==undefined)break;
    if(!id)throw new Error('The connection to Kiku dropped before the job started. Try again; your project is safe.');
    await wait();
   }
   response=await fetch('/api/modal/jobs?id='+encodeURIComponent(id)+'&after='+seq,{signal,cache:'no-store'}).catch(error=>{if(signal.aborted)throw error;return null;});
   if(response?.status===401)throw new SignedOut('Sign in again to continue.');
   if(response?.status===404)throw new Error('Kiku restarted, or this finished too long ago, so the result was lost. Try again; your project is safe.');
   if(response?.ok)drops=0;else{response=null;await wait();}
  }
 }finally{signal.removeEventListener('abort',cancel);}
 progress?.({fraction:1,eta:0,queue:null,running:true});
 return result as T;
}

/**
 * Run a job on its Space and follow it to the result.
 *
 * A job that never reached the queue (the upload or queue join hit a gateway
 * error) is sent again. Once it is queued it is never resent, so a user is
 * never charged GPU time twice for one click.
 */
export async function runJob<T>(name:Job,input:Input,call:Call):Promise<T>{
 // Flash runs on ZeroGPU first, on the user's own allowance, and streams. Modal takes over
 // what the Space cannot make (an edited score, a score plan, changed sampling) and
 // anything ZeroGPU cannot serve right now.
 const song=await spaceSong(name,input);
 if(song){
  try{return await runFlashSpace<T>(name,song,call);}
  catch(error){
   const message=error instanceof Error?error.message:String(error);
   if(call.signal.aborted||error instanceof SignedOut||!UNAVAILABLE.test(message))throw error;
   call.restart?.();call.status('ZeroGPU could not take this right now. Moving it to the Modal GPU…');
  }
 }
 return runEngine<T>(name,input,call);
}

/** What the Flash Space is asked to make. `cover` is a recording it transcribes and follows. */
type SpaceSong={caption:string;lyrics:string;seconds:number;seed:number;cover:Blob|null;needsWords:boolean};
const STREAMED=new Set<string>(['song','instrumental','part','cover']);
/**
 * Failures that mean ZeroGPU could not serve the job, not that the request is
 * wrong: the user's allowance, a busy or sleeping Space, a gateway error, the
 * GPU running out of time or memory, or a song cut short.
 */
const UNAVAILABLE=/quota|exceed|allowance|gpu|cuda|out of memory|timed? ?out|timeout|\b(429|50\d)\b|too many|busy|queue|<!doctype html|<html|bad gateway|starting|sleeping|unavailable|fetch failed|failed to fetch|network|connection|stopped|without an audio/i;

/** About how long sung lyrics take, for a song with no length given: Flash fits its plan to the words. */
function lengthFor(lyrics:string){
 const lines=lyrics.split('\n').map(l=>l.trim()).filter(Boolean);
 const sections=lines.filter(l=>/^\[.*\]$/.test(l)).length,sung=lines.length-sections;
 return Math.min(FLASH_SPACE_LONGEST,Math.max(60,Math.round(sung*4.2+sections*5+10)));
}
/** Tempo, key and metre the writer planned, as words for the caption: the Space takes no separate fields. */
function facts(input:Input){
 let meta:{bpm?:number;keyscale?:string;timesignature?:string|number}={};
 try{meta=JSON.parse(text(input,'meta')||'{}');}catch{}
 const list=[typeof meta.bpm==='number'&&meta.bpm>0&&`${Math.round(meta.bpm)} BPM`,typeof meta.keyscale==='string'&&meta.keyscale,
  meta.timesignature&&`${String(meta.timesignature).split('/')[0]}/4 time`].filter(Boolean);
 return list.length?' '+list.join(', ')+'.':'';
}
/** The request as the Flash Space takes it, or null when only Modal can make it. */
async function spaceSong(name:Job,input:Input):Promise<SpaceSong|null>{
 if(!STREAMED.has(name)||text(input,'abc')||text(input,'edits'))return null;
 if(num(input,'temperature',1,0.5,1.5)!==1||num(input,'cfg',1,1,2)!==1)return null;
 const style=text(input,'style');if(!style)return null;
 const seed=num(input,'seed',-1,-1,2**31-1),audio=input instanceof FormData?input.get('audio'):null;
 if(name==='cover'){
  // The Space keeps the recording's chords; new harmony needs the score, on Modal.
  if(!(audio instanceof Blob)||text(input,'harmony')==='free')return null;
  const seconds=await wavSeconds(audio);if(seconds===null||seconds<3||seconds>FLASH_SPACE_LONGEST)return null;
  const sing=text(input,'voice')!=='play',lyrics=sing?text(input,'lyrics'):'';
  return {caption:(sing?'':'Instrumental only. ')+style,lyrics,seconds,seed,cover:audio,needsWords:sing&&!lyrics};
 }
 // A part that follows the project needs the project's score, on Modal.
 if(name==='part'&&audio instanceof Blob)return null;
 const lyrics=name==='song'?text(input,'lyrics'):'';
 if(name==='song'&&!lyrics)return null;
 let seconds=num(input,'duration',-1,-1,600);
 if(seconds>FLASH_SPACE_LONGEST)return null;
 if(seconds<=0)seconds=name==='song'?lengthFor(lyrics):60;
 const lead=name==='song'?'':'Instrumental only. '+(name==='part'?`Feature ${text(input,'instrument')}. `:'');
 return {caption:(lead+style+facts(input)).slice(0,2400),lyrics,seconds:Math.max(10,seconds),seed,cover:null,needsWords:false};
}

/** Decode one streamed packet: 16-bit samples, channels interleaved, as base64. */
function samples(payload:{pcm_b64?:string;frames?:number;sample_rate?:number}):Chunk|null{
 if(!payload.pcm_b64||!payload.frames)return null;
 const bytes=Uint8Array.from(atob(payload.pcm_b64),c=>c.charCodeAt(0));
 const pcm=new Int16Array(bytes.buffer,0,bytes.length>>1),frames=payload.frames,count=Math.max(1,Math.round(pcm.length/frames));
 const channels=Array.from({length:count},()=>new Float32Array(frames));
 for(let i=0;i<frames;i++)for(let c=0;c<count;c++)channels[c][i]=pcm[i*count+c]/32768;
 return {rate:payload.sample_rate||48000,channels};
}

/**
 * Make a song on ACE-Music's Flash Space with the user's token, passing each
 * new stretch of audio on as it arrives. A cover's recording is uploaded first;
 * the Space transcribes it with SheetSage2 and follows its melody and chords.
 */
async function runFlashSpace<T>(name:Job,song:SpaceSong,{signal,status,progress,stream}:Call):Promise<T>{
 let lyrics=song.lyrics;
 if(song.needsWords&&song.cover){
  const form=new FormData();form.set('audio',song.cover);
  lyrics=(await runEngine<{lyrics:string}>('lyrics',form,{signal,status,progress})).lyrics.trim();
  if(!lyrics)throw new Error('No words were found to sing. Add lyrics, or make an instrumental cover.');
 }
 const token=await hfToken();
 let client:Client|undefined;
 try{
  status('Connecting to ZeroGPU…');
  client=await connect(FLASH_SPACE,token,status,signal);
  signal.throwIfAborted();
  let cover='';
  if(song.cover){
   status('Sending your audio…');
   const sent=await client.upload_files(FLASH_SPACE.origin,[new File([song.cover],'selection.wav',{type:'audio/wav'})]);
   cover=sent.files?.[0]||'';if(!cover)throw new Error(sent.error||'The recording could not be uploaded. Try again.');
  }
  const job=client.submit('/studio_stream',{caption:song.caption,lyrics,seconds:song.seconds,seed:song.seed,score:false,cover,run_id:crypto.randomUUID()});
  const stop=()=>{void job.cancel();};
  signal.addEventListener('abort',stop,{once:true});
  let heard=0,abc='',plan='',done:{mp3_url?:string;status?:string}|null=null;
  try{
   for await(const event of job){
    if(signal.aborted)break;
    if(event.type==='status'){
     if(event.stage==='error')throw new Error(typeof event.message==='string'&&event.message?event.message:'Flash could not finish this song.');
     if(event.stage==='pending'&&!heard){status(typeof event.position==='number'&&event.position>0?`Waiting for a ZeroGPU slot · ${event.position} ahead…`:'Waiting for a ZeroGPU slot…');progress?.({fraction:null,eta:typeof event.eta==='number'&&event.eta>0?event.eta:null,queue:typeof event.position==='number'?event.position:null,running:false});}
    }
    if(event.type!=='data')continue;
    const payload=(event.data as unknown[])[0] as {status?:string;plan?:string;abc?:string;done?:boolean;mp3_url?:string;pcm_b64?:string;frames?:number;sample_rate?:number};
    if(!payload||typeof payload!=='object')continue;
    if(payload.done){done=payload;continue;}
    if(payload.plan)plan=payload.plan;
    if(payload.abc)abc=payload.abc;
    const chunk=samples(payload);
    if(chunk){heard+=chunk.channels[0].length/chunk.rate;stream?.(chunk);}
    if(payload.status)status(payload.status.replace(/\s+\d+ s$/,'')+(heard?` · ${Math.round(heard)} s ready`:''));
    progress?.({fraction:Math.min(.98,heard/song.seconds),eta:null,queue:null,running:true});
   }
  }finally{signal.removeEventListener('abort',stop);}
  signal.throwIfAborted();
  if(!done?.mp3_url)throw new Error('The song stopped without an audio file.');
  const audio:Download={url:FLASH_SPACE.origin+done.mp3_url,name:'flash.mp3'};
  const seed=Number(/seed (\d+)/.exec(done.status||'')?.[1]);
  const report={seed:Number.isFinite(seed)?seed:undefined,model:'flash'};
  progress?.({fraction:1,eta:0,queue:null,running:true});
  const result=name==='part'?{status:'ACE Music V1 Flash',audio,prompt:song.caption}
   :name==='cover'?{status:'ACE Music V1 Flash',audio,abc,lyrics,prompt:song.caption,report}
   :{status:'ACE Music V1 Flash',audio,abc,seed:report.seed,report,plan};
  return result as T;
 }catch(error){
  if(signal.aborted||error instanceof SignedOut)throw error;
  const message=error instanceof Error?error.message:'Flash could not finish this song.';
  if(/\b401\b|unauthori[sz]ed|invalid.*token/i.test(message)){cached=null;throw new SignedOut('Sign in again to continue.');}
  throw new Error(message.slice(0,600));
 }finally{client?.close();}
}

/** Run a job on the engine Space or, for Flash, on Modal. */
async function runEngine<T>(name:Job,input:Input,{signal,status,progress,job}:Call):Promise<T>{
 if((name==='cover'||name==='part')&&input instanceof FormData&&input.get('audio') instanceof Blob){
  const copy=new FormData();input.forEach((value,key)=>copy.append(key,value));input=copy;
  const source=input.get('audio') as Blob;
  const needsLyrics=name==='cover'&&input.get('voice')!=='play'&&!input.get('lyrics');
  if(!input.get('abc')){
   const form=new FormData();form.set('audio',source);form.set('words',String(needsLyrics));
   const read=await runEngine<import('@/lib/types').ScoreRead>('score',form,{signal,status,progress});
   if(!read.abc)throw new Error('SheetSage2 could not find a melody.');
   input.set('abc',read.abc);
   if(needsLyrics)input.set('lyrics',read.summary?.lyrics||'');
  }else if(needsLyrics){
   const form=new FormData();form.set('audio',source);
   const result=await runEngine<{lyrics:string}>('lyrics',form,{signal,status,progress});
   input.set('lyrics',result.lyrics);
  }
  input.delete('audio');
 }
 const spec=JOBS[name],picked=route(spec,input);
 if('error' in picked)throw new Error(picked.error);
 const {engine,model}=picked,built=spec.build(input,model);
 if('error' in built)throw new Error(built.error);
 const file=input instanceof FormData?input.get('audio'):null,audio=file instanceof Blob&&file.size?file:null;
 if(!audio&&(spec.audio??'required')==='required')throw new Error('There was no audio to send.');
 if(audio){
  const limits=spec.limits||{min:3,max:240},seconds=await wavSeconds(audio);
  if(audio.size>100*1024*1024)throw new Error('Select less audio. Uploads are limited to 100 MB.');
  if(seconds!==null&&seconds<limits.min-0.05)throw new Error(`Use at least ${limits.min} seconds of audio.`);
  if(seconds!==null&&seconds>limits.max+0.05)throw new Error(`The engine takes up to ${limits.max/60} minutes at once. Select a shorter part; nothing was submitted.`);
 }
 const call={signal,status,progress,job};
 if(engine!==FLASH)return runSpace<T>(engine,spec,model,built,audio,call);
 return runModal<T>(name,input,call);
}

/** Run a job on a Hugging Face Space with the user's own token. */
async function runSpace<T>(engine:Engine,spec:Spec,model:Model,built:{args:(audio:unknown)=>unknown[]},audio:Blob|null,
 {signal,status,progress}:Call):Promise<T>{
 const endpoint=typeof spec.endpoint==='function'?spec.endpoint(model):spec.endpoint;
 const token=await hfToken();
 const {handle_file}=await import('@gradio/client');
 const args=built.args(audio?handle_file(audio):null);
 let client:Client|undefined,result:unknown=null,received=false;
 try{
  for(let attempt=0;;attempt++){
   status(attempt?'Hugging Face hiccuped. Sending it again…':audio?'Sending your audio…':'Connecting to the studio…');
   client=await connect(engine,token,status,signal);
   signal.throwIfAborted();
   const job=client.submit(endpoint,args);
   const stop=()=>{void job.cancel();};
   signal.addEventListener('abort',stop,{once:true});
   let queued=false;
   try{
    for await(const event of job){
     if(signal.aborted)break;
     if(event.type==='status'){
      if(event.stage==='error')throw new Error(typeof event.message==='string'?event.message:'Generation failed.');
      queued=true;
      const step=event.progress_data?.find(p=>p.desc||p.progress!==null||p.length);
      const fraction=step?.progress??(step?.index!=null&&step.length?(step.index+1)/step.length:null);
      // Gradio says "pending" both while queued and while running; process_starts marks the switch.
      const running=(event as {original_msg?:string}).original_msg==='process_starts'||!!step||event.stage==='generating';
      progress?.({fraction:typeof fraction==='number'&&Number.isFinite(fraction)?Math.min(1,Math.max(0,fraction)):null,
       eta:typeof event.eta==='number'&&event.eta>0?event.eta:null,queue:!running&&typeof event.position==='number'?event.position:null,running});
      status(step?.desc||(event.stage==='pending'?(spec.waiting||'Waiting for an available GPU…'):'Working on your music…'));
     }
     if(event.type==='data'){received=true;result=spec.shape(event.data as unknown[],value=>asFile(engine,value),model);}
    }
    break;
   }catch(error){
    const message=error instanceof Error?error.message:String(error);
    if(queued||attempt>=2||signal.aborted||!PASSING.test(message))throw error;
    client.close();
    await pause(4000*(attempt+1),signal);
   }finally{signal.removeEventListener('abort',stop);}
  }
  signal.throwIfAborted();
  if(!received||!result)throw new Error('The engine returned nothing. Please try again.');
  progress?.({fraction:1,eta:0,queue:null,running:true});
  return result as T;
 }catch(error){
  if(signal.aborted||error instanceof SignedOut)throw error;
  const message=error instanceof Error?error.message:'Generation could not finish.';
  if(/\b401\b|unauthori[sz]ed|invalid.*token/i.test(message)){cached=null;throw new SignedOut('Sign in again to continue.');}

  throw new Error(explain(message).slice(0,600));
 }finally{client?.close();}
}

/**
 * Fetch a result file straight from the Space that made it. Hugging Face's
 * gateway drops some requests with a 5xx, so those are retried; the finished
 * job is not lost.
 */
export async function fetchResult(file:Download,signal:AbortSignal){
 for(let attempt=0;attempt<5;attempt++){
  if(attempt)await pause(2000*attempt,signal);
  signal.throwIfAborted();
  const response=await fetch(file.url,{signal}).catch(error=>{if(signal.aborted)throw error;return null;});
  // A download cut off partway ("network error") is fetched again from the start.
  if(response?.ok)try{return await response.arrayBuffer();}catch(error){if(signal.aborted)throw error;continue;}
  if(response?.status===404||response?.status===403)throw new Error('That file has expired. Run the step again.');
 }
 throw new Error('The result could not be downloaded. Try again; your project is safe.');
}

export function wavFile(buffer:AudioBuffer,name='selection.wav'){
 return new File([encodeWav(buffer)],name,{type:'audio/wav'});
}
