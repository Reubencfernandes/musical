'use client';
import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {Play,Pause,Square,SkipBack,Repeat,Circle,MousePointer2,TextCursor,Undo2,Redo2,ZoomIn,ZoomOut,
 SlidersHorizontal,Magnet,Scissors,LogOut,Mic,FolderOpen,FileMusic,AudioWaveform,ChevronDown,
 Download,Library,Sparkles,X,Volume2,Headphones,Maximize2,Keyboard,Cloud,CloudOff,CloudUpload,Check,FileAudio} from 'lucide-react';
import Arrangement,{type Spot,type Tool} from './Arrangement';
import Mixer,{meterHeight} from './Mixer';
import Logo from '@/components/Logo';
import AIPanel,{type Create} from './AIPanel';
import Browser,{INSTRUMENTS} from './Browser';
import {useJobs,targetOf,type Target} from './useJobs';
import {type Project,type Range,type Selection,type Track,EMPTY,addTrack,clipEnd,formatBars,formatClock,formatTime,muteTrack,projectEnd,selectTake,splitClip,takeAnchor,uid} from '@/lib/studio/model';
import {type InputTap,type LiveTake,MAX_IMPORT,Player,encodeWav,isAudioFile,mayHoldAudio,renderMix} from '@/lib/studio/audio';
import {toMp3} from '@/lib/mp3';
import {NeedsStorage,allowSaving,loadProject,loadSong,newId,projectAudio,saveProject,songAudio} from '@/lib/library';
import {type Draft,forgetDraft,loadDraft,pruneDrafts,saveDraft,unsavedDraft} from '@/lib/studio/drafts';

type History={past:Project[];present:Project;future:Project[]};
const DEPTH=100;
const DIVISIONS=[{value:0,label:'Off'},{value:0.25,label:'Bar'},{value:1,label:'Beat'},{value:2,label:'1/8'},{value:4,label:'1/16'}];

/**
 * Undo history over immutable project snapshots. Drags and fader moves call
 * `checkpoint` once when the gesture starts and `preview` while it moves, so a
 * whole gesture is one undo step.
 */
function useHistory(initial:Project){
 const [state,setState]=useState<History>({past:[],present:initial,future:[]});
 const commit=useCallback((fn:(p:Project)=>Project)=>setState(s=>{
  const next=fn(s.present);
  return next===s.present?s:{past:[...s.past.slice(-DEPTH),s.present],present:next,future:[]};
 }),[]);
 const preview=useCallback((fn:(p:Project)=>Project)=>setState(s=>({...s,present:fn(s.present)})),[]);
 const checkpoint=useCallback(()=>setState(s=>({past:[...s.past.slice(-DEPTH),s.present],present:s.present,future:[]})),[]);
 const undo=useCallback(()=>setState(s=>s.past.length?{past:s.past.slice(0,-1),present:s.past[s.past.length-1],future:[s.present,...s.future]}:s),[]);
 const redo=useCallback(()=>setState(s=>s.future.length?{past:[...s.past,s.present],present:s.future[0],future:s.future.slice(1)}:s),[]);
 /** Start over from a loaded project, with nothing to undo. */
 const reset=useCallback((project:Project)=>setState({past:[],present:project,future:[]}),[]);
 return {project:state.present,canUndo:state.past.length>0,canRedo:state.future.length>0,commit,preview,checkpoint,undo,redo,reset};
}

type Saving='idle'|'saving'|'saved'|'error'|'needs';
/** Files being dragged over the studio: how many, whether any could be audio, and where in the timeline they are aimed. */
type Drop={files:number;audio:boolean;spot:Spot|null};

export default function Studio({user,signOut,open={}}:{user:{name:string;storage?:boolean};signOut:()=>void;open?:{project?:string;song?:string;draft?:string}}){
 const player=useMemo(()=>new Player(),[]);
 const buffers=useRef(new Map<string,AudioBuffer>()).current;
 const history=useHistory(EMPTY);
 const {project,commit,preview,checkpoint}=history;
 const latest=useRef(project);latest.current=project;
 const [selection,setSelection]=useState<Selection>({clips:[],range:null});
 const [zoom,setZoom]=useState(18),[tool,setTool]=useState<Tool>('pointer'),[division,setDivision]=useState(1);
 const [playing,setPlaying]=useState(false),[loop,setLoop]=useState<Range|null>(null);
 const [master,setMaster]=useState(1),[mixerOpen,setMixerOpen]=useState(false);
 const [libraryOpen,setLibraryOpen]=useState(false),[aiOpen,setAiOpen]=useState(true);
 const [projectName,setProjectName]=useState('Untitled project');
 const [helpOpen,setHelpOpen]=useState(false);
 const filePicker=useRef<HTMLInputElement>(null);
 const [create,setCreate]=useState<Create>({kind:'part',instrument:INSTRUMENTS[0].id,label:INSTRUMENTS[0].label});
 const [recording,setRecording]=useState(false),[recordSeconds,setRecordSeconds]=useState(0);
 const exportMenu=useRef<HTMLDetailsElement>(null);
 const [exporting,setExporting]=useState(false),[notice,setNotice]=useState(''),[expired,setExpired]=useState(false);
 const recorder=useRef<{media:MediaRecorder;stream:MediaStream;from:number;latency:number;tap:InputTap|null}|null>(null);
 // The take being recorded, shown growing on the timeline until the finished clip takes its place.
 const [take,setTake]=useState<LiveTake|null>(null);
 const [drop,setDrop]=useState<Drop|null>(null),dropTimer=useRef(0);
 const clock=useRef<HTMLSpanElement>(null),bars=useRef<HTMLSpanElement>(null);
 // Saving to the user's library: the project's id once saved, buffers already uploaded, and what changed since.
 const [projectId,setProjectId]=useState<string|null>(null),[saving,setSaving]=useState<Saving>('idle'),[opening,setOpening]=useState(!!(open.project||open.song||open.draft));
 const uploaded=useRef(new Set<string>()),savedAt=useRef<Project|null>(null),created=useRef(new Date().toISOString()),busy=useRef(false);
 // This browser's copy of the project (lib/studio/drafts), written a moment after every change with the
 // jobs still running, so a refresh or a lost connection loses nothing. Saved projects keep it under their id.
 const draftKey=useRef(open.project||open.draft||newId()),retiredKey=useRef<string|null>(null);
 const draftChanges=useRef(0),draftWritten=useRef(0),hadDraft=useRef(false);
 const [recovery,setRecovery]=useState<Draft|null>(null);

 const position=useCallback(()=>player.position(),[player]);
 const jobs=useJobs({player,buffers,project:()=>latest.current,playhead:position,commit,signedOut:()=>setExpired(true),pause:()=>{player.stop();setPlaying(false);}});

 useEffect(()=>()=>{
  // Leaving mid-take lets go of the microphone and its tap, and of the recorder so it cannot decode into a closed player.
  const session=recorder.current;recorder.current=null;
  if(session){
   session.media.onstart=session.media.onstop=session.media.onerror=null;session.tap?.close();session.stream.getTracks().forEach(t=>t.stop());
   // Only a development refresh comes back from this; the take is gone either way, so the controls say so.
   setRecording(false);setTake(null);
  }
  window.clearTimeout(dropTimer.current);player.close();
 },[player]);
 const fragile=useRef(false);fragile.current=jobs.fragile;
 useEffect(()=>{
  // The draft covers a refresh; warn only about what one would still lose: jobs that run in the page,
  // or a change not written to this browser yet.
  const warn=(event:BeforeUnloadEvent)=>{if(fragile.current||draftWritten.current<draftChanges.current)event.preventDefault();};
  window.addEventListener('beforeunload',warn);return()=>window.removeEventListener('beforeunload',warn);
 },[]);

 const play=useCallback(async(from:number)=>{
  await player.play(latest.current,buffers,from,master);setPlaying(true);
 },[buffers,master,player]);
 const stop=useCallback(()=>{player.stop();setPlaying(false);},[player]);
 const toggle=useCallback(()=>{if(player.playing)stop();else void play(player.position());},[play,player,stop]);
 const seek=useCallback((time:number)=>{if(player.playing)void play(time);else player.seek(time);},[play,player]);
 // Dragging along the ruler while playing would restart the audio on every move; pause, then carry on from where it is let go.
 const resume=useRef(false);
 const scrubbing=useMemo(()=>({
  begin:()=>{resume.current=player.playing;if(player.playing){player.stop();setPlaying(false);}},
  end:(time:number)=>{if(resume.current){resume.current=false;void play(time);}},
 }),[play,player]);

 // Mixer moves apply live; clip edits reschedule playback once they settle.
 useEffect(()=>{if(player.ctx)player.mix(project,master);},[player,project.tracks,master]);
 useEffect(()=>{
  if(!player.playing)return;
  const timer=setTimeout(()=>{if(player.playing)void player.play(latest.current,buffers,player.position(),master);},120);
  return()=>clearTimeout(timer);
 },[buffers,master,player,project.clips]);

 // The clock is drawn every frame outside React.
 useEffect(()=>{
  let frame=0;
  const tick=()=>{
   const at=player.position();
   if(clock.current)clock.current.textContent=formatTime(at);
   if(bars.current)bars.current.textContent=formatBars(at,latest.current.bpm);
   frame=requestAnimationFrame(tick);
  };
  frame=requestAnimationFrame(tick);
  return()=>cancelAnimationFrame(frame);
 },[player]);
 // Looping and stopping at the end run on a timer, because animation frames
 // pause in a background tab while the audio keeps playing.
 useEffect(()=>{
  const timer=setInterval(()=>{
   if(!player.playing)return;
   const at=player.position();
   if(loop&&at>=loop.end)void player.play(latest.current,buffers,loop.start,master);
   else if(!loop&&!recorder.current&&at>projectEnd(latest.current)+1&&latest.current.clips.length){player.stop();player.seek(0);setPlaying(false);}
  },25);
  return()=>clearInterval(timer);
 },[buffers,loop,master,player]);

 useEffect(()=>{if(!recording)return;const t=setInterval(()=>setRecordSeconds(s=>s+1),1000);return()=>clearInterval(t);},[recording]);
 // A longer notice, such as a list of files that were skipped, stays up long enough to read.
 useEffect(()=>{if(!notice)return;const t=setTimeout(()=>setNotice(''),5000+Math.max(0,notice.length-60)*50);return()=>clearTimeout(t);},[notice]);

 /**
  * Put audio in the project and return its clip. It goes on the track in
  * `place.track` when there is one; otherwise on a new track, placed under
  * the track holding the clip in `place.under` (and that track's takes).
  */
 const addAudio=useCallback((name:string,buffer:AudioBuffer,start:number,place:{track?:string|null;under?:string}={})=>{
  const id=uid(),clip=uid();buffers.set(id,buffer);
  commit(p=>{
   const onto=p.tracks.find(t=>t.id===place.track),above=p.clips.find(c=>c.id===place.under)?.trackId;
   const [next,track]=onto?[p,onto] as const:addTrack(p,name,above&&(takeAnchor(p,[above])||above));
   return {...next,clips:[...next.clips,{id:clip,trackId:track.id,buffer:id,start:Math.max(0,start),offset:0,duration:buffer.duration,name}]};
  });
  return clip;
 },[buffers,commit]);

 /**
  * Bring files in at a time. Each gets a track of its own, as stems would;
  * dropped on a track, the first lands on it and the others follow on new
  * tracks beneath. Whatever is skipped is named, with the reason.
  */
 const importFiles=useCallback(async(files:File[],at=player.position(),onto:string|null=null)=>{
  const skipped:string[]=[];let last:string|undefined,said=false;
  for(const file of files){
   if(!mayHoldAudio(file)){skipped.push(`${file.name} is not an audio file`);continue;}
   if(file.size>MAX_IMPORT){skipped.push(`${file.name} is over 150 MB`);continue;}
   try{
    // Decoding a long file takes a moment; say what is happening meanwhile.
    if(file.size>4*1024*1024){said=true;setNotice(`Adding ${file.name}…`);}
    const buffer=await player.decode(await file.arrayBuffer());
    last=addAudio(file.name.replace(/\.[^.]+$/,'').slice(0,40)||'Audio',buffer,at,last?{under:last}:{track:onto});
   }catch{skipped.push(`${file.name} ${isAudioFile(file)?'could not be read':'is not an audio file'}`);}
  }
  if(skipped.length)setNotice(`${skipped.slice(0,3).join('; ')}${skipped.length>3?`; and ${skipped.length-3} more`:''}. Kiku reads MP3, WAV, M4A, OGG or FLAC, up to 150 MB.`);
  else if(said)setNotice('');
 },[addAudio,player]);

 /**
  * Record over the project. Playback starts with the recorder so the singer
  * hears the band, and the take is moved earlier by the output and input
  * latency so it lands where it was sung rather than where it was captured.
  */
 const record=useCallback(async()=>{
  if(recorder.current){if(recorder.current.media.state!=='inactive')recorder.current.media.stop();return;}
  if(!navigator.mediaDevices?.getUserMedia){setNotice('Recording needs a supported browser and a secure connection.');return;}
  let stream:MediaStream|null=null;
  try{
   const mic=stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false}});
   const media=new MediaRecorder(mic),parts:Blob[]=[];
   const from=player.position();
   const input=(mic.getAudioTracks()[0]?.getSettings() as {latency?:number}).latency||0;
   const name=`Take ${latest.current.tracks.filter(t=>t.name.startsWith('Take')).length+1}`;
   const session={media,stream:mic,from,latency:0,tap:null as InputTap|null};
   recorder.current=session;
   media.ondataavailable=e=>{if(e.data.size)parts.push(e.data);};
   media.onstart=()=>{
    if(recorder.current!==session)return;
    // The tap feeds the live waveform and the input meter. Without one the take still records, just unseen.
    try{session.tap=player.tap(mic);}catch{}
    session.latency=player.latency()+input;
    // Playback runs even with nothing to play, so the playhead and the growing take move together.
    void play(from);
    if(session.tap)setTake({tap:session.tap,start:Math.max(0,from-session.latency),name});
   };
   media.onstop=async()=>{
    if(recorder.current!==session)return;
    recorder.current=null;
    mic.getTracks().forEach(t=>t.stop());session.tap?.close();setRecording(false);stop();
    try{
     const buffer=await player.decode(await new Blob(parts,{type:media.mimeType}).arrayBuffer());
     addAudio(name,buffer,from-session.latency);
     player.seek(from);
    }catch{setNotice('The recording could not be decoded. Try again, or import a file.');}
    // The live waveform holds still until here, so the clip takes its place in the same frame.
    finally{setTake(null);}
   };
   media.onerror=()=>{if(media.state!=='inactive')media.stop();};
   media.start(500);setRecordSeconds(0);setRecording(true);
  }catch{
   // A stream that was opened is let go, whatever failed after it.
   stream?.getTracks().forEach(t=>t.stop());recorder.current=null;
   setNotice(stream?'Recording could not start in this browser. Try importing a file instead.':'Microphone access was not available. Allow it in your browser, or import a file.');
  }
 },[addAudio,play,player,stop]);

 // Files dragged in from outside. The overlay shows wherever they are over the studio; the timeline adds where they are aimed.
 const aim=useCallback((spot:Spot)=>setDrop(was=>!was||was.spot&&was.spot.time===spot.time&&was.spot.track===spot.track?was:{...was,spot}),[]);
 const dragOver=useCallback((event:React.DragEvent)=>{
  if(!event.dataTransfer.types.includes('Files'))return;
  event.preventDefault();event.dataTransfer.dropEffect='copy';window.clearTimeout(dropTimer.current);
  const items=[...event.dataTransfer.items].filter(item=>item.kind==='file');
  // A dragged file's type is known before it is dropped, though not always: only one that names something else is counted out.
  const files=items.filter(item=>mayHoldAudio(item)).length,audio=!items.length||files>0;
  const over=event.target instanceof Element&&!!event.target.closest('.arrangement');
  setDrop(was=>was&&was.files===files&&was.audio===audio&&(over||!was.spot)?was:{files,audio,spot:over?was?.spot??null:null});
 },[]);
 const dragLeave=useCallback((event:React.DragEvent)=>{
  if(event.relatedTarget instanceof Node&&event.currentTarget.contains(event.relatedTarget))return;
  // Not every browser says where the pointer went. If it is still inside, the next dragover keeps the overlay up.
  window.clearTimeout(dropTimer.current);dropTimer.current=window.setTimeout(()=>setDrop(null),120);
 },[]);
 const dragDone=useCallback(()=>{window.clearTimeout(dropTimer.current);setDrop(null);},[]);

 /**
  * Save the project to the user's library. Audio buffers never change once
  * made, so each is uploaded once and later saves send only what is new.
  */
 const saveToLibrary=useCallback(async()=>{
  const snapshot=latest.current;if(busy.current||!snapshot.clips.length)return;
  busy.current=true;setSaving('saving');
  const id=projectId??newId();
  try{
   await saveProject({id,name:projectName.trim()||'Untitled project',createdAt:created.current,updatedAt:new Date().toISOString(),
    duration:projectEnd(snapshot),tracks:snapshot.tracks.length,project:snapshot},buffers,uploaded.current);
   savedAt.current=snapshot;setSaving('saved');
   if(!projectId){
    // From now on the draft lives under the project's id; the old one goes once the new one is written.
    retiredKey.current=draftKey.current;draftKey.current=id;
    setProjectId(id);window.history.replaceState(null,'','/studio?project='+encodeURIComponent(id));
   }
  }catch(e){setSaving(e instanceof NeedsStorage?'needs':'error');if(!(e instanceof NeedsStorage))setNotice('Saving failed: '+(e as Error).message);}
  finally{busy.current=false;}
 },[buffers,projectId,projectName]);
 // Autosave half a minute after the last change, so work survives a closed tab.
 useEffect(()=>{
  if(!project.clips.length||project===savedAt.current||saving==='needs'||opening)return;
  if(saving==='saved')setSaving('idle');
  const timer=setTimeout(()=>void saveToLibrary(),30000);return()=>clearTimeout(timer);
 },[project,projectName,saveToLibrary,saving,opening]);
 // Keep this browser's copy a moment after each change, with the jobs still running.
 useEffect(()=>{
  if(opening||!hadDraft.current&&!project.clips.length&&!jobs.pending.length)return;
  const change=++draftChanges.current;
  const timer=setTimeout(()=>{
   const snapshot=latest.current,key=draftKey.current;
   void saveDraft({key,name:projectName.trim()||'Untitled project',projectId,project:snapshot,saved:snapshot===savedAt.current,
    createdAt:created.current,uploaded:[...uploaded.current],updatedAt:Date.now(),jobs:jobs.pending},buffers).then(()=>{
    draftWritten.current=Math.max(draftWritten.current,change);hadDraft.current=true;
    if(retiredKey.current&&retiredKey.current!==key){void forgetDraft(retiredKey.current).catch(()=>{});retiredKey.current=null;}
    // A refresh reopens the draft by its key; a saved project reopens by its id.
    if(!projectId&&new URLSearchParams(location.search).get('draft')!==key)window.history.replaceState(null,'',location.pathname+'?draft='+encodeURIComponent(key));
   }).catch(()=>{});
  },600);
  return()=>clearTimeout(timer);
 },[project,projectName,projectId,jobs.pending,saving,opening,buffers]);
 // Starting fresh puts the offer to reopen earlier unsaved work away.
 useEffect(()=>{if(project.clips.length)setRecovery(null);},[project.clips.length]);
 // Reopen this browser's copy after a refresh, open a saved project, or start one from a song in the library.
 useEffect(()=>{
  let active=true;
  (async()=>{
   try{
    // This browser's copy wins when it holds work the library lacks: unsaved changes, or jobs still running.
    const local=open.project||open.draft?await loadDraft(draftKey.current,data=>player.decode(data)).catch(()=>null):null;
    if(local&&(open.draft||!local.draft.saved||local.draft.jobs.length)){
     if(!active)return;
     const {draft}=local;
     for(const [key,buffer] of local.buffers)buffers.set(key,buffer);
     uploaded.current=new Set(draft.uploaded);created.current=draft.createdAt;hadDraft.current=true;
     history.reset(draft.project);setProjectName(draft.name);setProjectId(draft.projectId);
     if(draft.saved){savedAt.current=draft.project;setSaving('saved');}
     jobs.resume(draft.jobs);
     if(draft.jobs.length)setNotice('Picked up where you left off. Your jobs are still running.');
     else if(!draft.saved)setNotice('Restored your latest changes from this browser.');
     return;
    }
    if(open.draft)throw new Error('That unsaved project is no longer in this browser.');
    if(open.project){
     const entry=await loadProject(open.project);if(!entry)throw new Error('That project was not found in your library.');
     await Promise.all(Object.entries(entry.audio).map(async([key,file])=>{
      const blob=await projectAudio(file.path);if(!blob)throw new Error('Some of this project’s audio is missing.');
      buffers.set(key,await player.decode(await blob.arrayBuffer()));uploaded.current.add(key);
     }));
     if(!active)return;
     history.reset(entry.project);savedAt.current=entry.project;created.current=entry.createdAt;
     setProjectName(entry.name);setProjectId(entry.id);setSaving('saved');
    }else if(open.song){
     const song=await loadSong(open.song),blob=song&&await songAudio(song);if(!song||!blob)throw new Error('That song was not found in your library.');
     const buffer=await player.decode(await blob.arrayBuffer());if(!active)return;
     addAudio(song?.title||'Song',buffer,0);if(song?.title)setProjectName(song.title.slice(0,50));
    }else{
     // A fresh studio offers to reopen work this browser still holds.
     const found=await unsavedDraft().catch(()=>null);if(active&&found)setRecovery(found);
    }
   }catch(e){if(active)setNotice((e as Error).message);}
   finally{if(active)setOpening(false);void pruneDrafts().catch(()=>{});}
  })();
  return()=>{active=false;};
 },[]); // eslint-disable-line react-hooks/exhaustive-deps

 const exportMix=useCallback(async(format:Format='mp3')=>{
  setExporting(true);if(exportMenu.current)exportMenu.current.open=false;
  try{
   const buffer=await renderMix(latest.current,buffers,{start:0,end:projectEnd(latest.current),rate:48000,gain:master});
   save(await encode(buffer,format),'kiku-mix.'+format);
  }catch{setNotice('The mix could not be rendered.');}
  finally{setExporting(false);}
 },[buffers,master]);

 const download=useCallback(async(target:Target,format:Format='mp3')=>{
  try{
   if(target.clips.some(c=>!buffers.has(c.buffer)))throw new Error('Missing audio');
   const buffer=await renderMix(latest.current,buffers,{start:target.start,end:target.end,clips:target.clips.map(c=>c.id),mixer:target.clips.length>1});
   const name=target.clips.length===1?target.clips[0].name.replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').trim().replace(/[. ]+$/,'')||'kiku-recording':'kiku-selection';
   save(await encode(buffer,format),name+'.'+format);
  }catch{setNotice('The audio could not be downloaded. Try again.');}
 },[buffers]);

 const changeTrack=useCallback((id:string,patch:Partial<Track>)=>
  preview(p=>({...p,tracks:p.tracks.map(t=>t.id===id?{...t,...patch}:t)})),[preview]);
 const renameTrack=useCallback((id:string,patch:Partial<Track>)=>
  commit(p=>({...p,tracks:p.tracks.map(t=>t.id===id?{...t,...patch}:t)})),[commit]);
 // Deleting a take that is in use brings back the original it stood in for.
 const removeTrack=useCallback((id:string)=>{
  commit(p=>{
   const take=p.tracks.find(t=>t.id===id)?.take,next=take?.selected?selectTake(p,take.id,false):p;
   return {...next,tracks:next.tracks.filter(t=>t.id!==id),clips:next.clips.filter(c=>c.trackId!==id)};
  });
  setSelection({clips:[],range:null});
 },[commit]);
 const setTrackMute=useCallback((id:string,mute:boolean)=>commit(p=>muteTrack(p,id,mute)),[commit]);
 const toggleTake=useCallback((id:string)=>commit(p=>{
  const take=p.tracks.find(t=>t.take?.id===id)?.take;return take?selectTake(p,id,!take.selected):p;
 }),[commit]);

 /** Split selected clips at the playhead, or every clip a range touches at its edges. */
 const split=useCallback(()=>{
  const range=selection.range,at=player.position();
  commit(p=>{
   let next=p;
   const ids=range?p.clips.filter(c=>range.tracks.includes(c.trackId)).map(c=>c.id):selection.clips;
   for(const id of ids){
    if(range){let parts:string[];[next,parts]=splitClip(next,id,range.start);for(const part of parts)[next]=splitClip(next,part,range.end);}
    else [next]=splitClip(next,id,at);
   }
   return next;
  });
 },[commit,player,selection]);

 const remove=useCallback(()=>{
  const range=selection.range;
  if(range){
   commit(p=>{
    let next=p;
    for(const clip of p.clips.filter(c=>range.tracks.includes(c.trackId))){
     let parts:string[];[next,parts]=splitClip(next,clip.id,range.start);
     for(const part of parts)[next]=splitClip(next,part,range.end);
    }
    return {...next,clips:next.clips.filter(c=>!(range.tracks.includes(c.trackId)&&c.start>=range.start-1e-6&&clipEnd(c)<=range.end+1e-6))};
   });
  }else if(selection.clips.length)commit(p=>({...p,clips:p.clips.filter(c=>!selection.clips.includes(c.id))}));
  setSelection({clips:[],range:null});
 },[commit,selection]);

 const duplicate=useCallback(()=>{
  const chosen=latest.current.clips.filter(c=>selection.clips.includes(c.id));
  if(!chosen.length)return;
  const span=Math.max(...chosen.map(clipEnd))-Math.min(...chosen.map(c=>c.start));
  const copies=chosen.map(c=>({...c,id:uid(),start:c.start+span}));
  commit(p=>({...p,clips:[...p.clips,...copies]}));
  setSelection({clips:copies.map(c=>c.id),range:null});
 },[commit,selection]);

 const toggleMute=useCallback(()=>{
  if(!selection.clips.length)return;
  commit(p=>{const all=p.clips.filter(c=>selection.clips.includes(c.id)).every(c=>c.muted);
   return {...p,clips:p.clips.map(c=>selection.clips.includes(c.id)?{...c,muted:!all}:c)};});
 },[commit,selection]);

 const toggleLoop=useCallback(()=>{
  if(loop){setLoop(null);return;}
  const range=selection.range;
  const chosen=latest.current.clips.filter(c=>selection.clips.includes(c.id));
  const start=range?range.start:chosen.length?Math.min(...chosen.map(c=>c.start)):player.position();
  const end=range?range.end:chosen.length?Math.max(...chosen.map(clipEnd)):start+4*60/latest.current.bpm*4;
  setLoop({start,end,tracks:[]});
 },[loop,player,selection]);

 useEffect(()=>{
  const key=(event:KeyboardEvent)=>{
   if(event.defaultPrevented)return;
   const target=event.target;
   // Shortcuts work everywhere except where the user is typing (or in the score editor);
   // sliders, buttons and clips keep focus without swallowing Space.
   const typing=target instanceof Element&&(target.closest('textarea,select,[contenteditable=true],[role=dialog]')
    ||target instanceof HTMLInputElement&&!['range','checkbox','radio','button'].includes(target.type));
   if(typing)return;
   const mod=event.ctrlKey||event.metaKey,k=event.key.toLowerCase();
   if(k==='enter'&&target instanceof Element&&target.closest('button,a,summary,[role=option],[role=tab]'))return;
   if(k===' '&&target instanceof Element&&target.closest('[role=listbox],[role=menu],.composer-menu'))return;
   const act=(fn:()=>void)=>{event.preventDefault();fn();};
   if(k===' ')act(toggle);
   else if(mod&&k==='z')act(event.shiftKey?history.redo:history.undo);
   else if(mod&&k==='y')act(history.redo);
   else if(mod&&k==='d')act(duplicate);
   else if(mod&&k==='a')act(()=>setSelection({clips:latest.current.clips.map(c=>c.id),range:null}));
   else if(mod)return;
   else if(k==='delete'||k==='backspace')act(remove);
   else if(k==='s')act(split);
   else if(k==='m')act(toggleMute);
   else if(k==='l')act(toggleLoop);
   else if(k==='v')act(()=>setTool('pointer'));
   else if(k==='r')act(()=>setTool('range'));
   else if(k==='home'||k==='enter')act(()=>seek(0));
   else if(k==='escape')act(()=>setSelection({clips:[],range:null}));
   else if(k==='='||k==='+')act(()=>setZoom(z=>Math.min(240,z*1.25)));
   else if(k==='-')act(()=>setZoom(z=>Math.max(4,z/1.25)));
  };
  window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);
 },[duplicate,history.redo,history.undo,remove,seek,split,toggle,toggleLoop,toggleMute]);

 const running=useMemo(()=>jobs.jobs.filter(j=>!j.error),[jobs.jobs]);
 const empty=<div className="empty-state">
  <span className="empty-symbol"><AudioWaveform size={28} strokeWidth={1.5}/></span>
  <span className="empty-eyebrow">A LITTLE IDEA. A WHOLE NEW SOUND.</span>
  <h2>Your next song starts here.</h2>
  <p>Drop in a recording, lay down a take,<br/>or make something new with Kiku.</p>
  <div><button className="empty-drop" aria-describedby="empty-formats" onClick={()=>filePicker.current?.click()}><FolderOpen size={15}/>
    <span className="drop-long">Drop audio here, or choose a file</span><span className="drop-short">Choose an audio file</span></button>
   <button className="run-button" onClick={record}><Mic size={15}/> Record a take</button></div>
  <span className="empty-formats" id="empty-formats">MP3, WAV, M4A, OGG or FLAC, up to 150 MB</span>
 </div>;
 const dropTrack=drop?.spot?.track?project.tracks.find(t=>t.id===drop.spot?.track)?.name:undefined;
 const dropAt=drop?.spot?`at ${formatClock(drop.spot.time)}`:'at the playhead';

 return <div className={'studio'+(libraryOpen?' library-open':'')+(mixerOpen?' mixer-open':'')}
  onDragEnter={dragOver} onDragOver={dragOver} onDragLeave={dragLeave} onDropCapture={dragDone}
  onDrop={event=>{if(!event.dataTransfer.types.includes('Files'))return;event.preventDefault();void importFiles([...event.dataTransfer.files]);}}>
  <input ref={filePicker} type="file" accept="audio/*" multiple className="sr-only" aria-label="Import audio files"
   onChange={e=>{void importFiles([...(e.target.files||[])]);e.target.value='';}}/>
  <header className="studio-bar">
   <div className="studio-brand">
    <Logo className="studio-logo" size={26} documentNavigation/>
    <details className="project-menu">
     <summary className="header-pill"><span>{projectName}</span><ChevronDown size={12}/></summary>
     <div className="studio-popover">
      <label className="project-name-label">Project name<input value={projectName} maxLength={50} onChange={e=>setProjectName(e.target.value)} onBlur={()=>{if(!projectName.trim())setProjectName('Untitled project');}}/></label>
      <button onClick={()=>filePicker.current?.click()}><FolderOpen size={15}/> Import audio</button>
      <a href="/score"><FileMusic size={15}/> Sheet music</a>
      <div className="account-row"><span>{user.name}</span><button onClick={signOut} title="Sign out" aria-label="Sign out"><LogOut size={15}/></button></div>
     </div>
    </details>
    <div className="history-buttons header-pill">
     <button onClick={history.undo} disabled={!history.canUndo} title="Undo (Ctrl+Z)" aria-label="Undo"><Undo2 size={14}/></button>
     <button onClick={history.redo} disabled={!history.canRedo} title="Redo (Ctrl+Shift+Z)" aria-label="Redo"><Redo2 size={14}/></button>
    </div>
   </div>
   <div className={'studio-transport'+(recording?' recording':'')}>
   <div className="transport" role="group" aria-label="Transport">
    <button onClick={()=>seek(0)} title="To start (Home)" aria-label="To start"><SkipBack size={15}/></button>
    <button className={'play'+(playing?' on':'')} onClick={toggle} title="Play / pause (Space)" aria-label={playing?'Pause':'Play'}>{playing?<Pause size={16}/>:<Play size={16}/>}</button>
    <button onClick={()=>{stop();player.seek(0);}} title="Stop" aria-label="Stop"><Square size={12}/></button>
    <button className={'rec'+(recording?' on':'')} onClick={record} title="Record a take" aria-label={recording?'Stop recording':'Record a take'} aria-pressed={recording}><Circle size={13} fill="currentColor"/></button>
    <button className={loop?'on':''} onClick={toggleLoop} title="Loop the selection (L)" aria-label="Loop selection" aria-pressed={!!loop}><Repeat size={15}/></button>
   </div>
   {recording&&<RecordMonitor tap={take?.tap||null} seconds={recordSeconds}/>}
   <div className="lcd" aria-label="Position"><AudioWaveform size={13}/><span ref={clock} className="lcd-time">0:00.000</span><span ref={bars} className="lcd-bars">1.1.00</span></div>
   </div>
   <div className="studio-header-actions">
    <label className="tempo-pill header-pill" title="Project tempo"><input type="number" aria-label="Project tempo" min={40} max={300} step={0.1} value={project.bpm}
     onChange={e=>{const bpm=Number(e.target.value);if(bpm>=40&&bpm<=300)commit(p=>({...p,bpm}));}}/><span>BPM</span><span className="time-signature">4/4</span></label>
    {saving==='needs'?<button className="header-pill save-pill needs" onClick={()=>{allowSaving('/studio');setSaving('idle');}} title="Allow Kiku AI to save to your Hugging Face account"><CloudUpload size={14}/><span>Allow saving</span></button>
     :<button className={'header-pill save-pill '+saving} onClick={()=>void saveToLibrary()} disabled={!project.clips.length||saving==='saving'||opening}
      title={saving==='saved'?'Saved to your library':'Save to your library'}>
      {saving==='saving'?<span className="spinner"/>:saving==='saved'&&project===savedAt.current?<Check size={14}/>:saving==='error'?<CloudOff size={14}/>:<Cloud size={14}/>}
      <span>{opening?'Opening…':saving==='saving'?'Saving…':saving==='saved'&&project===savedAt.current?'Saved':'Save'}</span></button>}
    <details className="project-menu export-menu" ref={exportMenu}>
     <summary className="header-pill" aria-disabled={exporting||!project.clips.length} onClick={e=>{if(exporting||!project.clips.length)e.preventDefault();}}>{exporting?<span className="spinner"/>:<Download size={14}/>}<span>{exporting?'Rendering…':'Export'}</span><ChevronDown size={12}/></summary>
     <div className="studio-popover">
      <button onClick={()=>void exportMix('mp3')}><Download size={15}/><span><strong>MP3</strong><small>Smaller file, plays anywhere</small></span></button>
      <button onClick={()=>void exportMix('wav')}><Download size={15}/><span><strong>WAV</strong><small>Lossless, for editing elsewhere</small></span></button>
     </div>
    </details>
    <a className="header-pill" href="/score" target="_blank" rel="noopener" title="Transcribe sheet music (opens in a new tab)"><FileMusic size={14}/><span>Transcribe sheet music</span></a>
    <button className={'header-pill'+(libraryOpen?' on':'')} onClick={()=>setLibraryOpen(o=>!o)} aria-expanded={libraryOpen} aria-controls="studio-library"><Library size={14}/><span>Library</span></button>
   </div>
  </header>

  <Arrangement project={project} buffers={buffers} selection={selection} select={next=>{setSelection(next);if(next.clips.length||next.range)setAiOpen(true);}}
   zoom={zoom} setZoom={setZoom} tool={tool} division={division}
   position={position} playing={playing} seek={seek} scrubbing={scrubbing}
   edit={{checkpoint,preview,commit}} jobs={running} cancelJob={jobs.cancel} toggleTake={toggleTake} loop={loop}
   changeTrack={renameTrack} previewTrack={changeTrack} removeTrack={removeTrack} muteTrack={setTrackMute}
   addTrack={()=>commit(p=>addTrack(p,`Audio ${p.tracks.length+1}`)[0])}
   dropFiles={(files,spot)=>void importFiles(files,spot.time,spot.track)} aim={aim} dropSpot={drop?.audio?drop.spot:null}
   live={take} recording={recording} empty={empty}
   downloadClip={id=>{const target=targetOf(latest.current,{clips:[id],range:null});if(target)void download(target);}}/>

  <div className="master-channel">
   <div><Headphones size={13}/><strong>Main</strong><Volume2 size={13}/></div>
   <label className="channel-volume" style={{['--clip' as string]:'#d8d8d8',['--volume' as string]:`${master/2*100}%`}}>
    <input type="range" min={0} max={2} step={0.01} value={master} aria-label="Main volume" onChange={e=>setMaster(Number(e.target.value))}/>
   </label><span className="master-db">{master<=0?'−∞':`${(20*Math.log10(master)).toFixed(1)} dB`}</span>
  </div>

  {libraryOpen&&<div className="library-drawer" id="studio-library">
   <header><span><Library size={15}/> Your library</span><button aria-label="Close library" onClick={()=>setLibraryOpen(false)}><X size={16}/></button></header>
   <p className="library-intro">Find the next layer of your sound.</p>
   <Browser project={project} create={selection.clips.length||selection.range?null:create}
    choose={next=>{setCreate(next);setSelection({clips:[],range:null});setAiOpen(true);setLibraryOpen(false);}}
    recording={recording} recordSeconds={recordSeconds} record={record}
    importFiles={files=>void importFiles(files)} exportMix={exportMix} exporting={exporting}
    setBpm={bpm=>commit(p=>({...p,bpm}))}/>
  </div>}

  {/* The assistant floats over the lower lanes, where a take is recorded; it steps aside until the take is in. */}
  <div className={'assistant-dock'+(aiOpen&&!recording?'':' assistant-hidden')}>
   <AIPanel project={project} selection={selection} create={create} jobs={jobs} download={(t,format)=>void download(t,format)}
    close={()=>setAiOpen(false)} signedOut={()=>setExpired(true)}
    adopt={meta=>commit(p=>p.key||p.chords.length?p:{...p,bpm:meta.bpm&&meta.bpm>=40&&meta.bpm<=300?meta.bpm:p.bpm,key:meta.keyscale||p.key})}/>
  </div>

  {mixerOpen&&<div className="mixer-drawer"><header><span><SlidersHorizontal size={15}/> Mixer</span><button aria-label="Close mixer" onClick={()=>setMixerOpen(false)}><X size={16}/></button></header>
   <Mixer project={project} player={player} master={master} setMaster={setMaster}
    change={changeTrack} muteTrack={setTrackMute} commitMix={checkpoint}/></div>}

  <footer className="studio-tools" role="toolbar" aria-label="Editing tools">
   <div className="tool-group">
    <button className={'tool-button'+(mixerOpen?' on':'')} onClick={()=>setMixerOpen(o=>!o)} title="Show the mixer" aria-label="Mixer" aria-pressed={mixerOpen}><SlidersHorizontal size={15}/></button>
   </div>
   <div className="tool-group">
    <button className={'tool-button'+(tool==='pointer'?' on':'')} onClick={()=>setTool('pointer')} title="Select and move clips (V)" aria-label="Select tool" aria-pressed={tool==='pointer'}><MousePointer2 size={15}/></button>
    <button className={'tool-button'+(tool==='range'?' on':'')} onClick={()=>setTool('range')} title="Select a stretch of time (R)" aria-label="Range tool" aria-pressed={tool==='range'}><TextCursor size={15}/></button>
    <button className="tool-button" onClick={split} title="Split at the playhead (S)" aria-label="Split clips"><Scissors size={15}/></button>
   </div>
   <label className="tool-group snap" title="Snap to grid"><Magnet size={13}/>
    <select value={division} onChange={e=>setDivision(Number(e.target.value))} aria-label="Snap">
     {DIVISIONS.map(d=><option key={d.value} value={d.value}>{d.label}</option>)}</select></label>
   <span className="tool-hint">{project.tracks.length} tracks<span>·</span>{project.key||'Let’s make some music'}</span>
   <div className="tool-group zoom-tools">
    <button className="tool-button" onClick={()=>setZoom(z=>Math.max(4,z/1.25))} title="Zoom out (-)" aria-label="Zoom out"><ZoomOut size={14}/></button>
    <button className="tool-button" onClick={()=>{const span=Math.max(60,projectEnd(project)+8);setZoom(Math.min(240,Math.max(4,(window.innerWidth-290)/span)));}} title="Fit project" aria-label="Fit project"><Maximize2 size={13}/></button>
    <button className="tool-button" onClick={()=>setZoom(z=>Math.min(240,z*1.25))} title="Zoom in (+)" aria-label="Zoom in"><ZoomIn size={14}/></button>
   </div>
   <button className="tool-button help-button" onClick={()=>setHelpOpen(o=>!o)} aria-expanded={helpOpen} title="Keyboard shortcuts" aria-label="Keyboard shortcuts"><Keyboard size={15}/></button>
   <button className={'assistant-toggle tool-button'+(aiOpen?' on':'')} onClick={()=>setAiOpen(o=>!o)} aria-expanded={aiOpen}><Sparkles size={14}/><span>Kiku AI</span></button>
  </footer>
  {helpOpen&&<div className="shortcuts-popover studio-popover"><header><strong>Make yourself at home</strong><button onClick={()=>setHelpOpen(false)} aria-label="Close shortcuts"><X size={14}/></button></header>
   { [['Play / pause','Space'],['Select tool','V'],['Range tool','R'],['Select time','Drag the ruler'],['Extend the selection','Shift + click'],['Clear the selection','Esc'],['Split clips','S'],['Mute selected clips','M'],['Loop selection','L'],['Undo','Ctrl / ⌘ Z'],['Duplicate clips','Ctrl / ⌘ D']].map(([label,key])=><div className="shortcut" key={label}><span>{label}</span><kbd>{key}</kbd></div>)}
  </div>}
  {drop&&<div className={'drop-overlay'+(drop.audio?'':' wrong')}>
   <div className="drop-card"><span className="drop-symbol"><FileAudio size={20}/></span>
    {drop.audio?<span><strong>{drop.files>1?`Drop to add ${drop.files} audio files`:'Drop to add this audio'}</strong>
     <small>{dropTrack?drop.files>1?`The first goes on “${dropTrack}” ${dropAt}, the others on new tracks under it.`:`It goes on “${dropTrack}” ${dropAt}.`
      :drop.files>1?`Each gets a new track, starting ${dropAt}.`:`It gets a new track ${dropAt}.`}{!drop.spot&&' Aim at a track to place it there.'}</small></span>
     :<span><strong>That does not look like audio</strong><small>Kiku reads MP3, WAV, M4A, OGG or FLAC.</small></span>}
   </div></div>}
  {notice&&<p className="studio-notice" role="status">{notice}</p>}
  {recovery&&!notice&&<div className="studio-notice" role="status">
   <span>Unsaved work from {new Date(recovery.updatedAt).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'})}{recovery.jobs.length?', with jobs still running':''}.</span>
   <button onClick={()=>{location.href=location.pathname+'?'+(recovery.projectId?'project=':'draft=')+encodeURIComponent(recovery.key);}}>Open it</button>
   <button onClick={()=>{void forgetDraft(recovery.key).catch(()=>{});setRecovery(null);}}>Discard</button></div>}
  {expired&&<div className="studio-notice expired" role="alert">Your sign-in expired. Your project is still here.
   <button onClick={()=>{window.open('/auth/login?popup=1','kiku-sign-in','width=520,height=730');setExpired(false);}}>Sign in again</button></div>}
 </div>;
}

/** Below this peak the microphone counts as silent: about −50 dB, under any voice or room an open mic picks up. */
const QUIET=0.003;

/**
 * The input level and the running time beside the record button, so a silent
 * or unplugged microphone shows before the take is wasted. The level moves
 * every frame, so it is set directly rather than through React.
 */
function RecordMonitor({tap,seconds}:{tap:InputTap|null;seconds:number}){
 const bar=useRef<HTMLElement>(null);
 const [quiet,setQuiet]=useState(false);
 useEffect(()=>{
  if(!tap?.hears)return;
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  let frame=0,held=0,loudest=0,drawn=-Infinity,heard=performance.now(),silent=false;
  const tick=(now:number)=>{
   frame=requestAnimationFrame(tick);
   const level=tap.read();loudest=Math.max(loudest,level);
   if(level>QUIET)heard=now;
   if(now-heard>2500!==silent){silent=!silent;setQuiet(silent);}
   // Reduced motion still shows the level, a few times a second, without the meter's falling-back animation.
   if(reduced.matches){if(now-drawn<250)return;held=meterHeight(loudest);}
   else held=Math.max(meterHeight(level),held-0.02);
   drawn=now;loudest=0;
   if(bar.current)bar.current.style.transform=`scaleX(${held})`;
  };
  frame=requestAnimationFrame(tick);
  return()=>cancelAnimationFrame(frame);
 },[tap]);
 return <div className={'rec-monitor'+(quiet?' quiet':'')}>
  {tap?.hears!==false&&<span className="rec-level" aria-hidden="true"><i ref={bar}/></span>}
  <span className="rec-quiet" role="status">{quiet&&<>No input<span className="sr-only">: no sound is reaching the microphone</span></>}</span>
  <span className="rec-time"><span className="sr-only">Recording </span>{Math.floor(seconds/60)}:{String(seconds%60).padStart(2,'0')}</span>
 </div>;
}

type Format='mp3'|'wav';
/** MP3 at 320 kbps for sharing; WAV keeps every sample for further editing. */
const encode=(buffer:AudioBuffer,format:Format)=>format==='mp3'?toMp3(buffer,320):Promise.resolve(encodeWav(buffer));

function save(blob:Blob,name:string){
 const url=URL.createObjectURL(blob),link=document.createElement('a');
 link.href=url;link.download=name;link.click();
 setTimeout(()=>URL.revokeObjectURL(url),10000);
}
