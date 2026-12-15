'use client';
import Logo from '@/components/Logo';
import {useEffect,useRef,useState} from 'react';
import {AudioLines,CloudUpload,Mic,Square,X,LogOut,Library,Music2,Clock3,RefreshCw} from 'lucide-react';
import ThemeToggle from '@/components/ThemeToggle';
import SignIn from '@/components/SignIn';
import CreateScoreButton from '@/components/CreateScoreButton';
import dynamic from 'next/dynamic';
import Processing from '@/components/Processing';
import {choosePerformer,type PerformerId} from '@/lib/performers';
import {DEMO_ABC,type Source,type ScoreResult} from '@/lib/types';
import {monoClip} from '@/lib/studio/audio';
import {SignedOut,runJob,wavFile} from '@/lib/studio/engine';
import {NeedsStorage,allowSaving,loadScore,newId,saveScore,scoreAudio} from '@/lib/library';
import {toMp3} from '@/lib/mp3';
import {useSession} from '@/components/shell/session';
const ScoreWorkspace=dynamic(()=>import('@/components/ScoreWorkspace'),{ssr:false,loading:()=> <p className="loading-score">Opening your score…</p>});
type Stage='input'|'leaving'|'processing'|'score'|'sample';

function RecordingPreview({file}:{file:File}){
 const player=useRef<HTMLAudioElement>(null);
 const [unavailable,setUnavailable]=useState(false);
 useEffect(()=>{
  const element=player.current!,url=URL.createObjectURL(file);
  setUnavailable(false);element.src=url;
  return()=>{element.pause();element.removeAttribute('src');URL.revokeObjectURL(url);};
 },[file]);
 return <>
  <div className="score-filename"><AudioLines size={21}/><strong title={file.name}>{file.name}</strong>
   <span>{file.size<1048576?Math.ceil(file.size/1024)+' KB':(file.size/1048576).toFixed(1)+' MB'}</span>
  </div>
  <audio ref={player} aria-label="Preview recording" controls preload="metadata" hidden={unavailable} onError={()=>setUnavailable(true)}/>
  {unavailable&&<span role="status">This browser can’t preview this recording.</span>}
 </>;
}

export default function ScoreScreen({saved,preview=false}:{saved?:string;preview?:boolean}){
 const [stage,setStage]=useState<Stage>(preview?'sample':'input'),[file,setFile]=useState<File|null>(null),[error,setError]=useState(''),[message,setMessage]=useState('Preparing your music…');
 const [drag,setDrag]=useState(false),[recording,setRecording]=useState(false),[recordTime,setRecordTime]=useState(0),[micPending,setMicPending]=useState(false);
 const {user,ready:authReady,signOut:signOutSession}=useSession();
 const [source,setSource]=useState<Source>({title:''}),[result,setResult]=useState<ScoreResult|null>(null);
 const [performer,setPerformer]=useState<PerformerId|null>(null),[saveNote,setSaveNote]=useState<''|'saving'|'saved'|'needs'|'failed'>('');
 const picker=useRef<HTMLInputElement>(null),abort=useRef<AbortController|null>(null),media=useRef<MediaRecorder|null>(null),tracks=useRef<MediaStream|null>(null),localURL=useRef<string|null>(null),busy=useRef(false),mounted=useRef(true);
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;abort.current?.abort();tracks.current?.getTracks().forEach(t=>t.stop());if(localURL.current)URL.revokeObjectURL(localURL.current);};},[]);
 async function signOut(){if(await signOutSession()){reset();setFile(null);}}
 useEffect(()=>{if(!recording)return;const tick=setInterval(()=>setRecordTime(t=>t+1),1000);return()=>clearInterval(tick);},[recording]);
 // Transcription runs on a Hugging Face Space from this page, so leaving mid-way would lose it.
 useEffect(()=>{
  if(stage!=='processing'&&!recording)return;
  const warn=(event:BeforeUnloadEvent)=>event.preventDefault();
  window.addEventListener('beforeunload',warn);return()=>window.removeEventListener('beforeunload',warn);
 },[stage,recording]);
 // ?saved= reopens a score from the user's library, recording and all.
 useEffect(()=>{
  const id=saved;if(!id||!user||stage!=='input'||result)return;
  const controller=new AbortController();abort.current=controller;setStage('processing');setMessage('Opening your score…');
  loadScore(id).then(async score=>[score,score&&!controller.signal.aborted&&await scoreAudio(score)] as const).then(([score,audio])=>{
   if(controller.signal.aborted)return;if(!score)throw new Error('That score was not found in your library.');
   if(localURL.current)URL.revokeObjectURL(localURL.current);localURL.current=audio?URL.createObjectURL(audio):null;
   setResult({abc:score.abc,status:'',downloads:[],timing:score.timing});setSource({title:score.title,audioUrl:localURL.current||undefined});setSaveNote('saved');setStage('score');
  }).catch(e=>{if(!controller.signal.aborted){setError((e as Error).message);setStage('input');}});
  return()=>{controller.abort();};
 },[saved,user?.id]); // eslint-disable-line react-hooks/exhaustive-deps
 /** Keep a finished score in the user's library, with an MP3 of the recording it was read from. */
 async function keep(finished:ScoreResult,title:string,original:File,duration:number,signal:AbortSignal){
  setSaveNote('saving');
  try{
   const decoded=await new OfflineAudioContext(2,1,44100).decodeAudioData(await original.arrayBuffer());
   const id=newId();
   await saveScore({id,title,createdAt:new Date().toISOString(),abc:finished.abc,timing:finished.timing,duration},await toMp3(decoded,160));
   if(!signal.aborted)setSaveNote('saved');
  }catch(e){if(!signal.aborted)setSaveNote(e instanceof NeedsStorage?'needs':'failed');}
 }
 useEffect(()=>{if(recordTime>=600&&media.current?.state==='recording')media.current.stop();},[recordTime]);
 function selectFile(next?:File){if(!next)return;setFile(null);if(!next.size){setError('This recording is empty. Try a different file.');return;}if(next.size>100*1024*1024){setError('Choose an audio file under 100 MB.');return;}if(!next.type.startsWith('audio/')&&!/\.(wav|mp3|m4a|ogg|flac|aac|webm|mp4)$/i.test(next.name)){setError('Choose an audio recording, such as MP3, WAV, M4A, OGG, or FLAC.');return;}setFile(next);setError('');}
 async function record(){
  if(recording){if(media.current?.state==='recording')media.current.stop();return;}
  if(!navigator.mediaDevices?.getUserMedia){setError('Recording needs a supported browser and a secure connection. You can upload a file instead.');return;}
  setDrag(false);setMicPending(true);setError('');
  try{const stream=await navigator.mediaDevices.getUserMedia({audio:true});if(!mounted.current){stream.getTracks().forEach(t=>t.stop());return;}tracks.current=stream;
   const recorder=new MediaRecorder(stream),parts:Blob[]=[];media.current=recorder;
   recorder.ondataavailable=e=>{if(e.data.size)parts.push(e.data);};
   recorder.onstop=()=>{stream.getTracks().forEach(t=>t.stop());if(!mounted.current)return;tracks.current=null;media.current=null;const type=recorder.mimeType||'audio/webm';selectFile(new File(parts,`My recording.${type.includes('mp4')?'m4a':'webm'}`,{type}));setRecording(false);};
   recorder.start(1000);setRecordTime(0);setRecording(true);
  }catch{tracks.current?.getTracks().forEach(t=>t.stop());tracks.current=null;setError('Microphone access was not available. Allow it in your browser or upload a recording.');}finally{setMicPending(false);}
 }
 function reset(){abort.current?.abort();busy.current=false;setSaveNote('');setStage('input');setError('');setResult(null);if(localURL.current){URL.revokeObjectURL(localURL.current);localURL.current=null;}}
 async function convert(){
  if(busy.current||recording||micPending||!user)return;
  if(!file){picker.current?.click();return;}
  busy.current=true;const controller=new AbortController();abort.current=controller;setPerformer(choosePerformer(performer));setError('');setStage('leaving');
  await new Promise(r=>setTimeout(r,320));if(controller.signal.aborted)return;setStage('processing');
  const submitted=file,meta:Source={title:file.name.replace(/\.[^.]+$/,'')||'Your recording'};
  try{
   setMessage('Preparing the full recording…');
   let clip:AudioBuffer;
   try{clip=await monoClip(await submitted.arrayBuffer());}catch{throw new Error('This recording could not be read. Try an MP3, WAV, M4A, OGG, or FLAC file.');}
   if(controller.signal.aborted)return;
   if(clip.duration<5)throw new Error('Use a recording with at least five seconds of audio.');
   if(clip.duration>600)throw new Error('This recording is longer than the current ten-minute limit. Nothing was cut or submitted.');
   const form=new FormData();form.append('audio',wavFile(clip,'recording.wav'));form.append('duration',String(clip.duration));
   const finished=await runJob<ScoreResult|null>('transcribe',form,{signal:controller.signal,status:setMessage}).catch(e=>{if(e instanceof SignedOut)void signOutSession();throw e;});
   if(!finished)throw new Error('No score was returned. Try another recording.');
   if(!controller.signal.aborted){
    if(localURL.current)URL.revokeObjectURL(localURL.current);
    localURL.current=URL.createObjectURL(submitted);meta.audioUrl=localURL.current;
    setResult(finished);setSource(meta);setStage('score');void keep(finished,meta.title,submitted,clip.duration,controller.signal);
   }
  }catch(e){if(!controller.signal.aborted){setError(e instanceof Error?e.message:'Something went wrong. Please try again.');setStage('input');}}
  finally{if(abort.current===controller)busy.current=false;}
 }
 const locked=recording||micPending||stage==='leaving';
 const sampleButton=<button className="score-sample" disabled={locked} onClick={()=>setStage('sample')}><Music2 size={18}/>Open sample score</button>;
 const title='Turn audio into sheet music';
 const description='Upload a song or record a performance. Follow the notes as they play, then print or download your score.';
 return <div className="app-shell score-app">
  <header className="score-nav">
   <Logo className="score-brand" size={31} documentNavigation/><span className="score-name">Score</span>
   <nav aria-label="Score">
    {user&&<a className="score-library" href="/library?tab=scores" aria-label="Saved scores"><Library size={18}/><span>Saved scores</span></a>}
    <ThemeToggle/>
    {user&&stage==='input'&&!locked&&<button onClick={signOut} aria-label={'Sign out '+user.name} title={'Signed in as '+user.name+' · Sign out'}><LogOut size={17}/></button>}
   </nav>
  </header>
  <main>
   {!authReady?<div className="auth-loading" aria-label="Checking sign-in" role="status"><span className="spinner"/></div>
    :stage==='sample'?<ScoreWorkspace sample result={{abc:DEMO_ABC,status:'',downloads:[]}} source={{title:'A little room for music'}} onNew={()=>{if(preview)location.href='/score';else setStage('input');}}/>
    :!user?<div className="hub-gate gate-score"><SignIn title={title} blurb={description} secondaryAction={sampleButton}/></div>:null}
   {user&&(stage==='input'||stage==='leaving')&&<section className={'score-input '+(stage==='leaving'?'fade-out':'view-enter')}>
    <div className="score-hero"><h1>{title}</h1><p>{description}</p>{sampleButton}</div>
    <form className="score-form" onSubmit={e=>{e.preventDefault();void convert();}}>
     <div className="score-form-heading"><h2>Your audio</h2><span><Clock3 size={16}/>5 seconds to 10 minutes</span></div>
     <div className="score-sources">
      <div className={'score-drop'+(drag?' drag-over':'')+(file&&!locked?' has-audio':'')} onDragOver={e=>{e.preventDefault();if(!locked)setDrag(true);}} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node))setDrag(false);}} onDrop={e=>{e.preventDefault();setDrag(false);if(!locked)selectFile(e.dataTransfer.files[0]);}}>
       <input ref={picker} hidden type="file" accept="audio/*,.mp4,.webm" aria-label="Upload audio recording" onChange={e=>{selectFile(e.target.files?.[0]);e.target.value='';}}/>
       {file&&!locked?<><RecordingPreview file={file}/>
        <div className="score-file-actions"><button type="button" onClick={()=>picker.current?.click()}><RefreshCw size={15}/>Replace</button>
         <button type="button" onClick={()=>{setFile(null);setError('');}}><X size={16}/>Remove</button></div></>
       :<button type="button" className="score-choice" disabled={locked} onClick={()=>picker.current?.click()}>
         <span><CloudUpload size={25}/></span><strong>{drag?'Drop your audio here':<>Upload audio <small>or drag and drop</small></>}</strong>
         <small>MP3, WAV, M4A, OGG, FLAC · Up to 100 MB</small>
        </button>}
      </div>
      <button type="button" className={'score-choice score-mic'+(recording?' is-recording':'')} onClick={record} disabled={micPending||stage==='leaving'}>
       <span>{recording?<Square size={19} fill="currentColor"/>:<Mic size={23}/>}</span>
       <strong>{recording?'Stop recording':micPending?'Connecting…':'Record audio'}</strong>
       <small>{recording?Math.floor(recordTime/60)+':'+String(recordTime%60).padStart(2,'0')+' / 10:00':micPending?'Allow microphone access':file?'Replace your audio with a recording':'Use your microphone'}</small>
      </button>
     </div>
     {error&&<div className="error-message" role="alert"><p>{error}</p><button type="button" onClick={()=>setError('')} aria-label="Dismiss error"><X size={17}/></button></div>}
     <div className="score-form-footer"><CreateScoreButton disabled={!file||locked}/></div>
    </form>
   </section>}
   {user&&stage==='processing'&&<Processing message={message} onCancel={reset} performer={performer??'saxophone'}/>}
   {user&&stage==='score'&&result&&<ScoreWorkspace result={result} source={source} onNew={()=>{reset();setFile(null);}}
    status={saveNote&&<span className={'score-status '+saveNote} role="status">{saveNote==='saving'?'Saving to your library…':saveNote==='saved'?'Saved to your library':saveNote==='failed'?'This score could not be saved.'
    :<>Keep this score? <button onClick={()=>{allowSaving('/score');setSaveNote('');}}>Allow saving</button></>}</span>}/>}
  </main>
 </div>;
}
