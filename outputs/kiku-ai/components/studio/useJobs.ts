'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import {type Clip,type Project,type Range,type Selection,addTrack,clipEnd,clipsIn,projectEnd,selectTake,soleClip,takeAnchor,uid} from '@/lib/studio/model';
import {type Player,encodeWav,renderMix} from '@/lib/studio/audio';
import {type Chunk,type Progress,LEAVING,SignedOut,resumeJob,runJob,fetchResult,wavFile} from '@/lib/studio/engine';
import type {PendingJob} from '@/lib/studio/drafts';
import type {Analysis,CoverResult,Download,GenerationReport,LyricsResult,PartResult,PlanResult,ScoreRead,SongResult,StemsResult} from '@/lib/types';
import {type Model,modelLabel} from '@/lib/studio/models';
import {scorePreview} from '@/lib/studio/scorePreview';
import type {Controls} from '@/lib/jobs';
import {readScore as parseScore,writeScore,scoreSeconds} from '@/lib/studio/score';

/**
 * A running job. `tracks` are the tracks it works on, so its lane can sit
 * under them; `progress` is the engine's own fraction when it reports one and
 * `etaAt` when the queue expects it done, which together drive the lane's reveal.
 */
export type Job={id:string;label:string;status:string;start:number;end:number;tracks:string[];began:number;running:number|null;progress:number|null;etaAt:number|null;queue:number|null;error?:string};
export type ScoreDraft={abc:string;clock:number[];beats?:number[];edits:{transpose?:number;bpm?:number;chords?:Record<number,string[]>}};
function addScore(form:FormData,score?:ScoreDraft){
 if(score){form.append('abc',score.abc);form.append('clock',JSON.stringify({bars:score.clock,beats:score.beats||[]}));form.append('edits',JSON.stringify(score.edits));}
}
export type Target={start:number;end:number;clips:Clip[];tracks:string[];range:Range|null;sole:Clip|null};
export function targetOf(project:Project,selection:Selection):Target|null{
 const range=selection.range;
 if(range&&range.end-range.start>0.05){
  const clips=clipsIn(project,range).filter(c=>!c.muted);if(!clips.length)return null;
  const start=Math.max(range.start,Math.min(...clips.map(c=>c.start))),end=Math.min(range.end,Math.max(...clips.map(clipEnd)));
  const clamped={...range,start,end};return {start,end,clips,tracks:range.tracks,range:clamped,sole:soleClip(project,clamped)};
 }
 const clips=project.clips.filter(c=>selection.clips.includes(c.id));if(!clips.length)return null;
 return {start:Math.min(...clips.map(c=>c.start)),end:Math.max(...clips.map(clipEnd)),clips,tracks:[...new Set(clips.map(c=>c.trackId))],range:null,sole:clips.length===1?clips[0]:null};
}
export function targetSignature(target:Target){
 return JSON.stringify([target.start,target.end,target.clips.map(c=>[c.id,c.buffer,c.offset,c.duration,c.start,c.muted]).sort()]);
}
/**
 * `preview` changes the project without an undo step, for a take that grows while it streams;
 * `listen` starts playback there when the transport is stopped, so the first audio is heard.
 */
type Deps={player:Player;buffers:Map<string,AudioBuffer>;project:()=>Project;playhead:()=>number;commit:(fn:(p:Project)=>Project)=>void;
 preview:(fn:(p:Project)=>Project)=>void;listen:(at:number)=>void;signedOut:()=>void;pause:()=>void};
/** A streamed take placed in the project: its clip, the buffer key it plays, and its take when it stands in for a selection. */
type Placement={clip:string;key:string;take:string|null};
/** Join streamed stretches into one buffer. */
function joined(parts:Chunk[]){
 const rate=parts[0].rate,count=parts[0].channels.length,length=parts.reduce((n,p)=>n+p.channels[0].length,0);
 const buffer=new AudioBuffer({numberOfChannels:count,length,sampleRate:rate});
 for(let c=0;c<count;c++){let at=0;for(const part of parts){buffer.copyToChannel(part.channels[Math.min(c,part.channels.length-1)] as Float32Array<ArrayBuffer>,c,at);at+=part.channels[0].length;}}
 return buffer;
}
/** One track of a result. `muted` items (an original backing kept for reference) stay silent when the take is used. */
type Placed={name:string;buffer:AudioBuffer;muted?:boolean;score?:false};
/** `job` hears a Modal job's server ID, which makes the job resumable after a refresh. */
type Work=(signal:AbortSignal,status:(text:string)=>void,progress:(p:Progress)=>void,job:(server:string)=>void)=>Promise<void>;
/** Where a result goes, as plain data, so a job picked up after a refresh can still place it. */
type Spot={start:number;end:number;tracks:string[];clips:string[]};
/** The tempo, key and chords when a job started: an engine's measurement replaces only what the user has not changed since. */
type Was={bpm:number;key:string;chords:Project['chords']};
const spot=(target:Target):Spot=>({start:target.start,end:target.end,tracks:target.tracks,clips:target.clips.map(c=>c.id)});
const wasOf=(project:Project):Was=>({bpm:project.bpm,key:project.key,chords:project.chords});
/** What each resumable job needs to place its result, and what its engine returns. */
type Params={
 cover:{target:Spot;style:string;voice:'sing'|'play';clock?:number[];beats?:number[];was:Was};
 part:{at:number;label:string;model:Model;style:string;measure:boolean;was:Was};
 generate:{at:number;kind:'song'|'instrumental';model:Model;style:string;lyrics:string;abc?:string;was:Was};
};
type Results={cover:CoverResult;part:PartResult;generate:SongResult};
type Kind=keyof Params;
type Keep={kind:Kind;params:Params[Kind];began?:number};
const MAX=240,SCORE_MAX=300;
export function useJobs({player,buffers,project,playhead,commit,preview,listen,signedOut,pause}:Deps){
 const [jobs,setJobs]=useState<Job[]>([]);
 // Modal jobs with a server ID: the studio keeps these in its local draft and resumes them after a refresh.
 const [pending,setPending]=useState<PendingJob[]>([]);
 const controllers=useRef(new Map<string,AbortController>());
 const alive=useRef(true);
 // Unmounting is leaving, not stopping: Modal jobs carry on and are resumed from the draft.
 useEffect(()=>{alive.current=true;const running=controllers.current;return()=>{alive.current=false;running.forEach(c=>c.abort(LEAVING));};},[]);
 const load=useCallback(async(file:Download|undefined,signal:AbortSignal)=>{
  if(!file)throw new Error('The engine did not return that audio.');return player.decode(await fetchResult(file,signal));
 },[player]);
 const run=useCallback((label:string,start:number,end:number,tracks:string[],work:Work,keep?:Keep)=>{
  const id=uid(),controller=new AbortController(),began=keep?.began??Date.now();controllers.current.set(id,controller);
  setJobs(list=>[...list,{id,label,status:'Starting…',start,end,tracks,began,running:null,progress:null,etaAt:null,queue:null}]);
  const update=(patch:Partial<Job>)=>{if(alive.current)setJobs(list=>list.map(j=>j.id===id?{...j,...patch}:j));};
  const status=(text:string)=>update({status:text});
  const progress=(p:Progress)=>{if(alive.current)setJobs(list=>list.map(j=>j.id!==id?j:{...j,progress:p.fraction,
   etaAt:p.eta===null?j.etaAt:Date.now()+p.eta*1000,queue:p.queue,running:j.running??(p.running?Date.now():null)}));};
  const job=(server:string)=>{if(keep&&alive.current)setPending(list=>[...list.filter(p=>p.id!==id),{id,server,kind:keep.kind,label,start,end,tracks,began,params:keep.params}]);};
  const settle=()=>setPending(list=>list.filter(p=>p.id!==id));
  work(controller.signal,status,progress,job).then(()=>{if(alive.current){setJobs(list=>list.filter(j=>j.id!==id));settle();}},error=>{
   if(!alive.current)return;settle();
   if(controller.signal.aborted){setJobs(list=>list.filter(j=>j.id!==id));return;}
   if(error instanceof SignedOut)signedOut();
   update({error:error instanceof Error?error.message:'That could not finish.'});
  }).finally(()=>controllers.current.delete(id));
 },[signedOut]);
 const cancel=useCallback((id:string)=>{
  controllers.current.get(id)?.abort();setJobs(list=>list.filter(j=>j.id!==id));setPending(list=>list.filter(p=>p.id!==id));
 },[]);

 /**
  * Put a result in the project. A result made from a selection becomes a take
  * under its source and is used straight away, so it is heard in context;
  * switching it off brings the original back. Anything else is a new track.
  */
 const place=(options:{label:string;was:Was;target:Spot|null;at:number;items:Placed[];replace:boolean;model:string;style:string;lyrics?:string;abc?:string;report?:GenerationReport;analysis?:Analysis;status?:string;clock?:number[];beats?:number[]})=>{
  if(!alive.current)return null;const warnings:string[]=[];
  if(options.report?.truncated||options.analysis?.truncated)warnings.push('The model stopped early. Listen for an incomplete ending.');
  if(options.target&&options.report?.locked===false&&(options.clock?.length||!options.abc))warnings.push('The bar timing could not be matched. Check the alignment with your recording.');
  if(options.target&&options.analysis?.locked===false)warnings.push('The backing could not be locked to your bars. Check its timing.');
  if(options.analysis?.voice===false)warnings.push('No vocal was detected. This take keeps your original recording with the new backing.');
  const generation={model:options.model,style:options.style,lyrics:options.lyrics,seed:options.report?.seed??options.analysis?.seed,createdAt:new Date().toISOString(),sourceClips:options.target?.clips||[],status:options.status};
  let analysis=options.analysis;
  if(!analysis&&options.abc){try{const score=parseScore(options.abc),key=score.bars[0].key;analysis={tempo:score.bpm,key:key.endsWith('m')?key.slice(0,-1)+' minor':key+' major',chords:score.chords.map(c=>({time:c.start*240/score.grid/score.bpm,name:c.name}))};}catch{}}
  // Keys and clip IDs are made outside the update, which React may run twice.
  const made=options.items.map(item=>{const key=uid();buffers.set(key,item.buffer);return {...item,key,clip:uid()};});
  const source=options.replace&&options.target?{tracks:options.target.tracks,start:options.target.start,end:options.target.end}:null;
  const takeId=uid();
  commit(current=>{
   let next=current,after=options.target?takeAnchor(current,options.target.tracks):undefined;
   for(const item of made){
    const [withTrack,track]=addTrack(next,item.name,after);after=track.id;
    next={...withTrack,tracks:source?withTrack.tracks.map(t=>t.id===track.id?{...t,mute:true,take:{id:takeId,label:options.label,selected:false,source,hidden:[],warnings}}:t):withTrack.tracks,
     clips:[...withTrack.clips,{id:item.clip,trackId:track.id,buffer:item.key,start:options.at,offset:0,duration:item.buffer.duration,name:item.name,muted:item.muted,
      generation,score:options.abc&&item.score!==false?{abc:options.abc,lyrics:options.lyrics||'',clock:options.clock,beats:options.beats}:undefined}]};
   }
   if(source)next=selectTake(next,takeId,true);
   // Adopt what the engine measured unless the user changed it while the job ran.
   const was=options.was;
   if(analysis)next={...next,bpm:analysis.tempo>0&&current.bpm===was.bpm?Math.round(analysis.tempo*10)/10:next.bpm,
    key:current.key===was.key?analysis.key||next.key:next.key,
    chords:analysis.chords.length&&JSON.stringify(current.chords)===JSON.stringify(was.chords)?analysis.chords.map(c=>({time:c.time+options.at,name:c.name})):next.chords};
   return next;
  });
  return made.length?{clip:made[0].clip,key:made[0].key,take:source?takeId:null}:null;
 };

 /**
  * A take that grows while Flash streams it. The first audio places it like a
  * finished result and starts playback there; later audio replaces its buffer
  * without undo steps. `restart` removes it when the job moves to Modal, and
  * `settle` gives the finished take its details as one undo step.
  */
 const live=(first:(buffer:AudioBuffer)=>Placement|null,at:number)=>{
  let parts:Chunk[]=[],placed:Placement|null=null;
  return {
   stream:(chunk:Chunk)=>{
    if(!alive.current||!chunk.channels.length||!chunk.channels[0].length)return;
    parts.push(chunk);const buffer=joined(parts);
    if(!placed){placed=first(buffer);if(placed)listen(at);return;}
    buffers.set(placed.key,buffer);const id=placed.clip;
    preview(p=>({...p,clips:p.clips.map(c=>c.id===id?{...c,duration:buffer.duration}:c)}));
   },
   restart:()=>{
    const gone=placed;parts=[];placed=null;if(!gone||!alive.current)return;
    commit(p=>{
     const next=gone.take?selectTake(p,gone.take,false):p,track=next.clips.find(c=>c.id===gone.clip)?.trackId;
     return {...next,tracks:next.tracks.filter(t=>t.id!==track),clips:next.clips.filter(c=>c.trackId!==track)};
    });
   },
   /** Whether a take is in the project, and so whether the result needs placing at all. */
   placed:()=>!!placed,
   settle:(patch:Partial<Clip>)=>{
    if(!placed||!alive.current)return;const id=placed.clip,duration=buffers.get(placed.key)?.duration;
    commit(p=>({...p,clips:p.clips.map(c=>c.id===id?{...c,...patch,duration:duration??c.duration}:c)}));
   },
  };
 };

 /** Turn each resumable job's result into tracks, from plain data only, so it works the same after a refresh. */
 type Live=ReturnType<typeof live>;
 /** The finished take's details, for a streamed take that is already in the project. */
 const made=(p:{model:string;style:string},extra:{lyrics?:string;seed?:number;status?:string;sourceClips?:string[]})=>
  ({model:p.model,style:p.style,lyrics:extra.lyrics,seed:extra.seed,createdAt:new Date().toISOString(),sourceClips:extra.sourceClips||[],status:extra.status});
 const finish:{[K in Kind]:(result:Results[K],p:Params[K],signal:AbortSignal,streamed?:Live)=>Promise<void>}={
  cover:async(result,p,signal,streamed)=>{
   if(streamed?.placed()){streamed.settle({generation:made({model:'flash',style:p.style},{lyrics:result.lyrics,seed:result.report?.seed,status:result.status,sourceClips:p.target.clips}),
    score:result.abc?{abc:result.abc,lyrics:result.lyrics||''}:undefined});return;}
   const buffer=await load(result.audio,signal),name=p.voice==='sing'?'AI cover':'Instrumental cover';
   if(!signal.aborted)place({label:name,was:p.was,target:p.target,at:p.target.start,items:[{name,buffer}],replace:p.voice==='sing',model:'flash',style:p.style,lyrics:result.lyrics,abc:result.abc,report:result.report,status:result.status,clock:p.clock,beats:p.beats});
  },
  part:async(result,p,signal,streamed)=>{
   if(streamed?.placed()){streamed.settle({generation:made(p,{status:result.status})});return;}
   const buffer=await load(result.audio,signal);
   if(!signal.aborted)place({label:p.label,was:p.was,target:null,at:p.at,items:[{name:p.label,buffer}],replace:false,model:p.model,style:p.style,analysis:p.measure?result.analysis:undefined,status:result.status});
  },
  generate:async(result,p,signal,streamed)=>{
   if(streamed?.placed()){streamed.settle({generation:made(p,{lyrics:p.lyrics,seed:result.report?.seed??result.seed,status:result.status}),
    score:result.abc?{abc:result.abc,lyrics:p.lyrics}:undefined});return;}
   const buffer=await load(result.audio,signal),name=p.kind==='song'?'Song':'Instrumental';
   if(!signal.aborted)place({label:name,was:p.was,target:null,at:p.at,items:[{name,buffer}],replace:false,model:p.model,style:p.style,lyrics:p.lyrics,abc:result.abc||p.abc,report:result.report||{seed:result.seed},status:result.status});
  },
 };
 /** Pick up the Modal jobs a refreshed page was following, and place their results as they would have been. */
 const resume=(list:PendingJob[])=>{
  for(const p of list){
   if(!Object.hasOwn(finish,p.kind))continue;
   const kind=p.kind as Kind,done=finish[kind] as (result:unknown,params:unknown,signal:AbortSignal)=>Promise<void>;
   run(p.label,p.start,p.end,p.tracks,async(signal,status,progress,job)=>{
    job(p.server);
    await done(await resumeJob<unknown>(p.server,{signal,status,progress}),p.params,signal);
   },{kind,params:p.params as Params[Kind],began:p.began});
  }
 };

 const check=(target:Target|null,min=3,max=MAX)=>{
  if(!target)throw new Error('Select a clip, or drag across one, first.');const length=target.end-target.start;
  if(length<min)throw new Error('Select at least '+min+' seconds.');
  if(length>max)throw new Error('Select '+max/60+' minutes or less at a time.');return target;
 };
 const render=(snapshot:Project,target:Target,start=target.start,end=target.end)=>renderMix(snapshot,buffers,{start,end,clips:target.clips.map(c=>c.id),mixer:target.clips.length>1});
 const source=async(selection:Selection)=>{const snapshot=project(),target=check(targetOf(snapshot,selection));return encodeWav(await render(snapshot,target));};
 const cover=(selection:Selection,options:{style:string;lyrics:string;voice:'sing'|'play';harmony:'keep'|'free';score?:ScoreDraft;controls?:Controls})=>{
  const snapshot=project(),target=check(targetOf(snapshot,selection),3,SCORE_MAX);
  const params:Params['cover']={target:spot(target),style:options.style,voice:options.voice,clock:options.score?.clock,beats:options.score?.beats,was:wasOf(snapshot)};
  run('Cover · ACE Music V1 Flash',target.start,target.end,target.tracks,async(signal,status,progress,job)=>{
   const form=new FormData();form.append('audio',wavFile(await render(snapshot,target)));form.append('model','flash');form.append('style',options.style);form.append('lyrics',options.lyrics);form.append('voice',options.voice);form.append('harmony',options.harmony);addScore(form,options.score);
   if(options.controls){form.append('temperature',String(options.controls.temperature));form.append('cfg',String(options.controls.cfg));}
   const name=options.voice==='sing'?'AI cover':'Instrumental cover';
   const streamed=live(buffer=>place({label:name,was:params.was,target:params.target,at:target.start,items:[{name,buffer}],replace:options.voice==='sing',model:'flash',style:options.style,lyrics:options.lyrics}),target.start);
   await finish.cover(await runJob<CoverResult>('cover',form,{signal,status,progress,job,stream:streamed.stream,restart:streamed.restart}),params,signal,streamed);
  },{kind:'cover',params});
 };
 const readScore=(selection:Selection,options:{words:boolean;timeline:boolean},done:(read:ScoreRead,target:Target)=>void)=>{
  const snapshot=project(),target=check(targetOf(snapshot,selection),3,SCORE_MAX);
  run('Reading the score',target.start,target.end,target.tracks,async(signal,status,progress)=>{
   const form=new FormData();form.append('audio',wavFile(await render(snapshot,target)));form.append('words',String(options.words));
   const read=await runJob<ScoreRead>('score',form,{signal,status,progress});if(!read.summary||!read.abc)throw new Error('No score came back. Try a longer stretch.');
   if(signal.aborted)return;
   if(!options.timeline){done(read,target);return;}
   const {clock,beats,lyrics}=read.summary;
   if(target.clips.some(c=>!project().clips.some(now=>now.id===c.id&&now.buffer===c.buffer&&now.start===c.start&&now.offset===c.offset&&now.duration===c.duration)))
    throw new Error('The selection changed. Transcribe it again.');
   // One clip: its notes go into its own box, over its waveform.
   const sole=target.sole;
   if(sole){
    const from=sole.offset+(target.start-sole.start),score={abc:read.abc,lyrics,clock,beats,from,shown:true};
    commit(p=>({...p,clips:p.clips.map(c=>c.id===sole.id?{...c,score}:c)}));
    done(read,target);return;
   }
   // Several clips at once: the notes get a track of their own, playable alongside them.
   const buffer=scorePreview(read.abc,target.end-target.start,clock,beats);
   place({label:'Transcription',was:wasOf(snapshot),target:spot(target),at:target.start,
    items:[{name:'SheetSage2 · Melody',buffer}],replace:false,model:'SheetSage2',style:'',abc:read.abc,clock,beats,lyrics});
   done(read,target);
  });
 };
 const words=(selection:Selection,done:(lyrics:string)=>void)=>{
  const snapshot=project(),target=check(targetOf(snapshot,selection),3,SCORE_MAX);
  run('Reading the words',target.start,target.end,target.tracks,async(signal,status,progress)=>{
   const form=new FormData();form.append('audio',wavFile(await render(snapshot,target)));const result=await runJob<LyricsResult>('lyrics',form,{signal,status,progress});
   if(!result.lyrics.trim())throw new Error('No words were found in this stretch.');if(!signal.aborted)done(result.lyrics);
  });
 };
 const stems=(selection:Selection)=>{
  const snapshot=project(),target=check(targetOf(snapshot,selection));
  run('Separate stems',target.start,target.end,target.tracks,async(signal,status,progress)=>{
   const form=new FormData();form.append('audio',wavFile(await render(snapshot,target)));
   const result=await runJob<StemsResult>('split',form,{signal,status,progress}),parts=await Promise.all([load(result.vocals,signal),load(result.drums,signal),load(result.bass,signal),load(result.other,signal)]);
   if(signal.aborted)return;place({label:'Stems',was:wasOf(snapshot),target:spot(target),at:target.start,items:parts.map((buffer,i)=>({name:['Vocals','Drums','Bass','Other'][i],buffer})),replace:true,model:'Demucs',style:'Stem separation',status:result.status});
  });
 };
 const part=(options:{instrument:string;label:string;style:string;follow:boolean;duration:number;model:Model})=>{
  const snapshot=project(),end=projectEnd(snapshot),follow=options.follow&&snapshot.clips.some(c=>!c.muted);if(follow&&end<3)throw new Error('Add at least three seconds of music to follow.');
  const cursor=playhead(),at=follow?(end>MAX&&cursor<end-3?cursor:0):cursor,until=follow?Math.min(end,at+MAX):at+options.duration;
  const params:Params['part']={at,label:options.label,model:options.model,style:options.style,measure:!snapshot.chords.length,was:wasOf(snapshot)};
  run(options.label+' · '+modelLabel(options.model),at,until,[],async(signal,status,progress,job)=>{
   const form=new FormData();if(follow)form.append('audio',wavFile(await renderMix(snapshot,buffers,{start:at,end:until})));form.append('model',options.model);form.append('instrument',options.instrument);form.append('style',options.style);form.append('bpm',String(snapshot.chords.length||!follow?snapshot.bpm:0));form.append('key',snapshot.key);form.append('duration',String(options.duration));
   const streamed=live(buffer=>place({label:options.label,was:params.was,target:null,at,items:[{name:options.label,buffer}],replace:false,model:options.model,style:options.style}),at);
   await finish.part(await runJob<PartResult>('part',form,{signal,status,progress,job,stream:streamed.stream,restart:streamed.restart}),params,signal,streamed);
  },{kind:'part',params});
 };
 const plan=(options:{style:string;lyrics:string;instrumental:boolean;controls?:Controls},done:(result:PlanResult)=>void)=>{
  if(!options.style.trim())throw new Error('Describe the music first.');if(!options.instrumental&&!options.lyrics.trim())throw new Error('Add lyrics with section labels first.');
  const at=playhead();run('Plan score · ACE Music V1 Flash',at,at+30,[],async(signal,status,progress)=>{const result=await runJob<PlanResult>('plan',{style:options.style,lyrics:options.lyrics,instrumental:options.instrumental,...options.controls,model:'flash'},{signal,status,progress});parseScore(result.abc);if(result.report?.truncated)throw new Error('The draft was cut short. Try shorter lyrics.');if(!signal.aborted)done(result);});
 };
 const generate=(options:{kind:'instrumental'|'song';style:string;lyrics:string;duration:number;model:Model;score?:ScoreDraft;seed?:number;controls?:Controls})=>{
  if(!options.style.trim())throw new Error('Describe the sound you want.');if(options.kind==='song'&&!options.lyrics.trim())throw new Error('Add lyrics, marked with [verse] and [chorus].');

  const at=playhead(),snapshot=project();let abc=options.score?.abc;
  if(abc){const score=parseScore(abc);if(!score.notes.length&&!score.chords.length)throw new Error('Add notes or chords to the score first.');abc=writeScore(score);}
  const length=abc?scoreSeconds(parseScore(abc)):options.duration;
  const params:Params['generate']={at,kind:options.kind,model:options.model,style:options.style,lyrics:options.lyrics,abc,was:wasOf(snapshot)};
  run((options.kind==='song'?'Song':'Instrumental')+' · '+modelLabel(options.model),at,at+length,[],async(signal,status,progress,job)=>{
   const name=options.kind==='song'?'Song':'Instrumental';
   const streamed=live(buffer=>place({label:name,was:params.was,target:null,at,items:[{name,buffer}],replace:false,model:options.model,style:options.style,lyrics:options.lyrics}),at);
   const call={signal,status,progress,job,stream:streamed.stream,restart:streamed.restart};
   const result=options.kind==='song'?await runJob<SongResult>('song',{style:options.style,lyrics:options.lyrics,cot:'full',model:options.model,abc:abc||'',seed:options.seed??-1,...options.controls},call)
    :await runJob<SongResult>('instrumental',{style:options.style,lyrics:'',duration:length,model:options.model,abc:abc||'',seed:options.seed??-1,...options.controls},call);
   await finish.generate(result,params,signal,streamed);
  },{kind:'generate',params});
 };
 // Running jobs a refresh would lose: on the Hugging Face Spaces, or not started on Modal yet.
 const fragile=jobs.some(j=>!j.error&&!pending.some(p=>p.id===j.id));
 /** Show a clip's notes over its waveform, or put them away. */
 const showNotes=(id:string,shown:boolean)=>commit(p=>({...p,clips:p.clips.map(c=>c.id===id&&c.score?{...c,score:{...c.score,shown}}:c)}));
 return {jobs,pending,fragile,resume,cancel,pause,source,cover,readScore,words,stems,part,generate,plan,showNotes,dismiss:(id:string)=>setJobs(list=>list.filter(j=>j.id!==id))};
}
