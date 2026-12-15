'use client';
import {useCallback,useEffect,useState} from 'react';
import {Sparkles,WandSparkles,Split,X,Download,Mic2,ListMusic,ArrowUp,Music2,Guitar,Radio,Piano,PenLine} from 'lucide-react';
import {type Project,type Selection} from '@/lib/studio/model';
import {type Target,targetOf,targetSignature,useJobs} from './useJobs';
import {type Sheet,draftOf} from './ScoreSheet';
import ScoreEditor,{sheetFromAbc,emptySheet} from './ScoreEditor';
import ComposerSelect,{type ComposerOption} from './ComposerSelect';
import PromptHelper from './PromptHelper';
import {type Controls,type Meta,DEFAULT_CONTROLS} from '@/lib/jobs';
import FlashControls from '@/components/songs/FlashControls';
import {SignedOut,runJob} from '@/lib/studio/engine';
import type {Model} from '@/lib/studio/models';
import {INSTRUMENTS as PARTS} from './Browser';
export type Create={kind:'part';instrument:string;label:string}|{kind:'instrumental'}|{kind:'song'};
type Action='cover'|'score'|'stems';
type Menu='mode'|'harmony'|'instrument'|null;
type Props={project:Project;selection:Selection;create:Create;choose:(next:Create)=>void;jobs:ReturnType<typeof useJobs>;download:(target:Target,format:'mp3'|'wav')=>void;close:()=>void;
 /** Adopt the tempo and key Enhance measured, when the project has none of its own yet. */
 adopt:(meta:Meta)=>void;signedOut:()=>void};
const ACTIONS:{id:Action;label:string;icon:typeof Sparkles}[]=[
{id:'cover',label:'Cover',icon:Mic2},
 {id:'score',label:'Transcribe',icon:ListMusic},{id:'stems',label:'Stems',icon:Split}];
const COVER_OPTIONS:ComposerOption[]=[
 {value:'sing',label:'New AI performance',description:'Same musical idea, a new singer and arrangement',icon:Mic2,color:'#c6a5df'},
 {value:'play',label:'Instrumental melody',description:'Play the sung tune on instruments',icon:Piano,color:'#e2bf83'}];
const INSTRUMENTS:ComposerOption[]=[{value:'',label:'Full arrangement',icon:Music2},{value:'solo piano',label:'Piano',icon:Piano},
 {value:'acoustic guitar',label:'Acoustic guitar',icon:Guitar},{value:'electric guitar',label:'Electric guitar',icon:Guitar},
 {value:'string ensemble',label:'Strings',icon:Music2},{value:'warm synthesizer',label:'Synth',icon:Radio}];
export default function AIPanel({project,selection,create,choose,jobs,download,close,adopt,signedOut}:Props){
 const [action,setAction]=useState<Action>('cover'),[mode,setMode]=useState<'sing'|'play'>('play'),[harmony,setHarmony]=useState<'keep'|'free'>('free'),[instrument,setInstrument]=useState('');
 const [prompt,setPrompt]=useState(''),[lyricsBySelection,setLyricsBySelection]=useState<Record<string,string>>({}),[error,setError]=useState('');
 const [sheet,setSheet]=useState<Sheet|null>(null),[editor,setEditor]=useState<Sheet|null>(null);
 const [menu,setMenu]=useState<Menu>(null),[editorLocked,setEditorLocked]=useState(false);
 const [controls,setControls]=useState<Controls>(DEFAULT_CONTROLS);
 const [measured,setMeasured]=useState<Record<string,Meta>>({}),[enhancing,setEnhancing]=useState(false),[writing,setWriting]=useState(false);
 const closeMenu=useCallback(()=>setMenu(null),[]);
 const target=targetOf(project,selection),sig=target?targetSignature(target):'new:'+create.kind;
 const lyrics=lyricsBySelection[sig]||'';
 const setLyrics=(text:string)=>setLyricsBySelection(previous=>({...previous,[sig]:text}));
 const read=sheet?.sig===sig?sheet:null,current=action;
 const task=!target||current==='cover';
 const model:Model='flash';
 const modelLabel=task?'ACE Music V1 Flash':current==='score'?'SheetSage2':'Demucs';
 const actionLabel=!target?'Create take':current==='score'?'Show notes':current==='stems'?'Split stems':'Cover';
 const style=[prompt.trim(),instrument].filter(Boolean).join(', ');
 const hasAudio=project.clips.some(c=>!c.muted),score=read?draftOf(read):undefined;
 useEffect(()=>{setError('');setMenu(null);},[sig,action,create.kind,mode]);
 // A whole generated clip can reopen its stored score. Trimmed clips need a fresh transcription.
 useEffect(()=>{
  const clip=target?.sole;
  if(clip?.score&&!target?.range&&clip.offset===0&&!clip.score.from){try{setSheet(sheetFromAbc(clip.score.abc,sig,clip.score.lyrics,clip.score.clock||[],clip.generation?.seed));}catch{}}
 },[sig]); // Source signature changes only when the selected audio changes.
 function openEditor(next:Sheet,lock=false){jobs.pause();setEditorLocked(lock);setEditor(next);}
 function readSelection(timeline=false){
  jobs.readScore(selection,{words:!timeline,timeline},(result,from)=>{
   const next=sheetFromAbc(result.abc,targetSignature(from),result.summary?.lyrics||'',result.summary?.clock||[]);
   next.summary.beats=result.summary?.beats;setSheet(next);if(!timeline)openEditor(next);
  });
 }
 function editScore(){
  setError('');try{
   if(read){openEditor(read);return;}
   if(target){readSelection();return;}
   const next=emptySheet(sig,project.bpm);next.lyrics=lyrics;openEditor(next,false);
  }catch(e){setError((e as Error).message);}
 }
 function plan(){
  setError('');try{jobs.plan({style,lyrics,instrumental:create.kind==='instrumental',controls},result=>{
   const next=sheetFromAbc(result.abc,sig,lyrics,[],result.report?.seed);setSheet(next);openEditor(next,false);
  });}catch(e){setError((e as Error).message);}
 }
 const sung=(!target&&create.kind==='song')||(!!target&&current==='cover'&&mode==='sing');
 /**
  * The engine's writer (Qwen3-4B) turns the short description into a full style prompt.
  * With a selection it listens first, so the tempo, key and metre come from the
  * recording.
  */
 async function enhance(){
  if(enhancing)return;
  if(!prompt.trim()){setError('Describe the sound first, then enhance it.');return;}
  setEnhancing(true);setError('');
  try{
   const form=new FormData();form.append('caption',prompt.trim());form.append('lyrics',sung?(read?.lyrics??lyrics):'');
   if(target)try{form.append('audio',new File([await jobs.source(selection)],'selection.wav',{type:'audio/wav'}));}catch{}
   const result=await runJob<{caption:string;meta:Meta}>('enhance',form,{signal:new AbortController().signal,status:()=>{}});
   setPrompt(result.caption.slice(0,2000));
   if(target&&result.meta.measured){setMeasured(m=>({...m,[sig]:result.meta}));adopt(result.meta);}
  }catch(e){if(e instanceof SignedOut)signedOut();setError((e as Error).message);}
  finally{setEnhancing(false);}
 }
 /** For someone with a sound in mind but no words: the engine's writer (Qwen3-4B) writes lyrics from the description. */
 async function writeLyrics(){
  if(writing)return;
  const idea=prompt.trim();
  if(!idea){setError('Describe the song first, then Kiku can write words for it.');return;}
  setWriting(true);setError('');
  try{
   const result=await runJob<{lyrics:string}>('sample',{query:idea.slice(0,500),instrumental:'false'},{signal:new AbortController().signal,status:()=>{}});
   const words=result.lyrics.trim();if(!words)throw new Error('The writer came back without words. Try again.');
   setLyrics(words);if(read)setSheet({...read,lyrics:words});
  }catch(e){if(e instanceof SignedOut)signedOut();setError((e as Error).message);}
  finally{setWriting(false);}
 }
 function submit(event:React.FormEvent){
  event.preventDefault();setError('');try{
   if(target){
    if(current==='cover'){if(!style)throw new Error('Describe the style for the cover.');jobs.cover(selection,{style,voice:mode,harmony,score,lyrics:read?.lyrics||lyrics,controls});}
    if(current==='score')readSelection(true);
    if(current==='stems')jobs.stems(selection);
   }else if(create.kind==='part')jobs.part({instrument:create.instrument,label:create.label,style,follow:hasAudio,duration:30,model});
   else jobs.generate({kind:create.kind,style,lyrics:read?.lyrics||lyrics,duration:30,model,score,seed:read?.seed,controls});
  }catch(e){setError((e as Error).message);}
 }
 const modeActive=!!target&&current==='cover';
 const scoreActive=target?['cover','score'].includes(current):create.kind!=='part';
 // Covers, and songs or instrumentals Flash makes, take its temperature and guidance.
 const sampling=target?current==='cover':create.kind!=='part';
 const caption=target?current==='cover'?mode==='play'?'Add an instrumental track alongside the original.':'Create a new vocal performance.':current==='score'?(target.sole?'SheetSage2 writes out the melody and shows its notes inside this clip, over the waveform.':'SheetSage2 writes out the melody of the mix as a playable notes track under these clips.'):'Separate vocals, drums, bass and other instruments.'
  :create.kind==='part'?(hasAudio?'The new part will follow your existing audio.':'Describe the sound you want or leave it open for Kiku.'):'Plan a score first, or generate a complete take.';
 return <aside className="ai-panel" aria-label="Kiku AI">
  <header className="panel-title">
   <strong className="composer-brand"><Sparkles size={16}/> Kiku AI</strong>
   <span className="composer-model">{modelLabel}</span><button className="composer-close" onClick={close} aria-label="Hide assistant"><X size={16}/></button>
  </header>
  <form className="ai-body" onSubmit={submit}>
   {!target&&<label className="composer-source">Create
    <select value={create.kind==='part'?create.instrument:create.kind} onChange={e=>{
     const value=e.target.value,part=PARTS.find(p=>p.id===value);
     if(part)choose({kind:'part',instrument:part.id,label:part.label});
     else if(value==='instrumental'||value==='song')choose({kind:value});
    }}>
     <optgroup label="Instrument parts">{PARTS.map(p=><option key={p.id} value={p.id}>{p.label}</option>)}</optgroup>
     <option value="instrumental">Instrumental</option><option value="song">Song with vocals</option>
    </select>
   </label>}
   {target&&<div className="ai-tabs" role="tablist" aria-label="Audio action">{ACTIONS.map(a=>{const Icon=a.icon;return <button key={a.id} type="button" role="tab" aria-selected={current===a.id} className={current===a.id?'chosen':''} onClick={()=>setAction(a.id)}><Icon size={13}/>{a.label}</button>;})}</div>}
   {modeActive&&<div className="cover-controls"><ComposerSelect label="Cover mode" value={mode} options={COVER_OPTIONS} icon={Mic2} open={menu==='mode'} toggle={()=>setMenu(menu==='mode'?null:'mode')} close={closeMenu} change={v=>setMode(v as typeof mode)}/>
    <ComposerSelect label="Harmony" value={harmony} options={[{value:'keep',label:'Keep chords',description:'Carry the score’s harmony into the new arrangement',icon:Music2},{value:'free',label:'Reimagine chords',description:'Keep the melody; let Flash choose new harmony',icon:Sparkles}]} icon={Music2} open={menu==='harmony'} toggle={()=>setMenu(menu==='harmony'?null:'harmony')} close={closeMenu} change={v=>setHarmony(v as typeof harmony)}/>
   </div>}
   {(!target||!['stems','score'].includes(current))&&<label className="composer-prompt"><span className="sr-only">Describe your sound</span><textarea aria-label="Describe your sound" value={prompt} onChange={e=>setPrompt(e.target.value)} maxLength={2000} rows={2} placeholder={modeActive?'Describe how you want to reimagine this song…':target?'Describe the new sound: genre, mood, instruments, texture…':create.kind==='part'?'Describe the '+create.label.toLowerCase()+' you hear in your head…':'Describe the music you hear in your head…'}/></label>}
   {(!target||!['stems','score'].includes(current))&&<div className="prompt-tools">
    <PromptHelper value={prompt} change={setPrompt} vocals={sung}/>
    <button type="button" className={'enhance-button'+(enhancing?' busy':'')} onClick={()=>void enhance()} disabled={enhancing||!prompt.trim()}
     title={target?'Listen to the selection and write a fuller description':'Write a fuller description'}>{enhancing?<span className="spinner"/>:<WandSparkles size={13}/>}{enhancing?'Enhancing…':'Enhance'}</button>
   </div>}
   {target&&measured[sig]&&<p className="measured">Measured from your selection: {[measured[sig].bpm&&`${measured[sig].bpm} BPM`,measured[sig].keyscale,measured[sig].timesignature&&`${String(measured[sig].timesignature).split('/')[0]}/4`].filter(Boolean).join(' · ')}</p>}
   <p className="composer-task-description">{caption}</p>
   {target&&current==='score'&&target.sole?.score&&<div className="composer-score-row">
    <button type="button" className="score-open" onClick={()=>jobs.showNotes(target.sole!.id,!target.sole!.score!.shown)}><ListMusic size={14}/>{target.sole.score.shown?'Hide the notes':'Show the notes'}</button>
    <span>{target.sole.score.shown?'Shown in the clip':'This clip has a score'}</span></div>}
   {scoreActive&&<div className="composer-score-row">
    <button type="button" className="score-open" onClick={editScore}><ListMusic size={14}/>{read?'Edit score':target?'Read & edit score':'Open score editor'}</button>
    {read&&<><span>{read.summary.bars.length} bars · {read.bpm} BPM{read.timingChanged?' · new timing':''}</span><button type="button" className="tool-button" aria-label="Clear reviewed score" onClick={()=>setSheet(null)}><X size={12}/></button></>}
    {!target&&<button type="button" className="score-plan" onClick={plan}><Sparkles size={12}/>{read?'Plan again':'Plan score'}</button>}
   </div>}
   {(modeActive||!target&&create.kind==='instrumental')&&<div className="instrument-choice"><ComposerSelect label="Lead instrument" value={instrument} options={INSTRUMENTS} icon={Piano} open={menu==='instrument'} toggle={()=>setMenu(menu==='instrument'?null:'instrument')} close={closeMenu} change={setInstrument}/></div>}
   {((!target&&create.kind==='song')||(modeActive&&mode==='sing'))&&<label className="composer-prompt composer-lyrics"><span className="sr-only">Song lyrics</span><textarea aria-label="Song lyrics" value={read?.lyrics??lyrics} onChange={e=>{setLyrics(e.target.value);if(read)setSheet({...read,lyrics:e.target.value});}} rows={3} maxLength={8000} placeholder={target?'Lyrics matching the recording’s sections (optional)…':'[verse]\nYour words…\n[chorus]'}/></label>}
   {((!target&&create.kind==='song')||(modeActive&&mode==='sing'))&&<div className="lyrics-tools">
    <button type="button" className={'enhance-button'+(writing?' busy':'')} onClick={()=>void writeLyrics()} disabled={writing||!prompt.trim()}
     title="Write lyrics from your description">{writing?<span className="spinner"/>:<PenLine size={13}/>}{writing?'Writing…':(read?.lyrics??lyrics).trim()?'Write new lyrics':'Write lyrics for me'}</button></div>}
   {sampling&&<FlashControls value={controls} change={setControls}/>}
   {error&&<p className="ai-error" role="alert">{error}<button type="button" aria-label="Dismiss" onClick={()=>setError('')}><X size={13}/></button></p>}
   <div className="composer-footer"><span className="composer-caption">{target?target.range?(target.end-target.start).toFixed(1)+' s selected':target.clips.length+' selected clip'+(target.clips.length===1?'':'s'):create.kind==='part'?'Adding '+create.label.toLowerCase():create.kind==='song'?'Song with vocals':'New instrumental'}</span><div className="ai-actions">{target&&<details className="selection-download" onToggle={e=>{const menu=e.currentTarget;if(menu.open)setTimeout(()=>{const shut=(ev:PointerEvent)=>{if(!menu.contains(ev.target as Node)){menu.open=false;window.removeEventListener('pointerdown',shut);}};window.addEventListener('pointerdown',shut);},0);}}>
     <summary className="tool-button" aria-label="Download selection" title="Download selection"><Download size={14}/></summary>
     <div className="selection-download-menu">{(['mp3','wav'] as const).map(format=><button key={format} type="button" onClick={e=>{(e.currentTarget.closest('details') as HTMLDetailsElement).open=false;download(target,format);}}>
      <strong>{format.toUpperCase()}</strong><small>{format==='mp3'?'Smaller file':'Lossless'}</small></button>)}</div>
    </details>}<button type="submit" className="run-button" aria-label={target?actionLabel:'Create a take'}>{actionLabel}<ArrowUp size={16}/></button></div></div>
  </form>
  {/* Running jobs show as lanes on the timeline; only failures need the panel. */}
  {jobs.jobs.some(j=>j.error)&&<section className="job-list" aria-label="Failed jobs" aria-live="polite">{jobs.jobs.filter(j=>j.error).map(job=><div key={job.id} className="job failed"><X size={14}/><div><strong>{job.label}</strong><span>{job.error}</span></div><button aria-label="Dismiss" onClick={()=>jobs.dismiss(job.id)}><X size={13}/></button></div>)}</section>}
  {editor&&<ScoreEditor sheet={editor} lockedVocal={editorLocked} close={()=>setEditor(null)} save={s=>{setSheet(s);setLyricsBySelection(previous=>({...previous,[s.sig]:s.lyrics}));}}
   source={target?()=>jobs.source(selection):undefined}/>}
 </aside>;
}
