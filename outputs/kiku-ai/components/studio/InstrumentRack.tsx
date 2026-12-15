'use client';
import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {X,Circle,Square,Piano,Plus,Cable,ListMusic,Music4,Keyboard as KeyboardIcon,Minus} from 'lucide-react';
import {type Clip,type Project,type Track,addTrack,projectEnd,uid} from '@/lib/studio/model';
import type {Player} from '@/lib/studio/audio';
import {type Fx,NO_FX} from '@/lib/studio/fx';
import {type Instrument,type Kind,type Note,type Osc,type Patch,type Wave,FAMILIES,chordPitches,drumName,instrumentOf,preset,presetsOf,press,quantize,renderNotes} from '@/lib/studio/instruments';
import {readScore} from '@/lib/studio/score';
import {recordingTime} from '@/lib/studio/scorePreview';

type Props={
 project:Project;player:Player;buffers:Map<string,AudioBuffer>;
 /** The channel the rack works on: an instrument track, or any track for its effects. */
 target:string|null;setTarget:(id:string|null)=>void;
 commit:(fn:(p:Project)=>Project)=>void;preview:(fn:(p:Project)=>Project)=>void;checkpoint:()=>void;
 playhead:()=>number;play:(at:number)=>Promise<void>;stop:()=>void;playing:boolean;
 /** The selected clip, if one: its transcription or the project's chords can be played by an instrument. */
 selected:Clip|null;
 close:()=>void;
};

const QUANTIZE=[{label:'Off',value:0},{label:'1/16',value:1/16},{label:'1/8',value:1/8},{label:'1/4',value:1/4}];
/** Computer keys laid out like a keyboard: Z to M is one octave, Q to U the next, with the black keys on the row above. */
const KEYS:Record<string,number>={KeyZ:0,KeyS:1,KeyX:2,KeyD:3,KeyC:4,KeyV:5,KeyG:6,KeyB:7,KeyH:8,KeyN:9,KeyJ:10,KeyM:11,Comma:12,KeyL:13,Period:14,Semicolon:15,Slash:16,
 KeyQ:12,Digit2:13,KeyW:14,Digit3:15,KeyE:16,KeyR:17,Digit5:18,KeyT:19,Digit6:20,KeyY:21,Digit7:22,KeyU:23,KeyI:24,Digit9:25,KeyO:26,Digit0:27,KeyP:28};
const NAMES=['C','C♯','D','E♭','E','F','F♯','G','A♭','A','B♭','B'];
const black=(pitch:number)=>[1,3,6,8,10].includes(pitch%12);
const WAVES:Wave[]=['sine','triangle','sawtooth','square'];
const WAVE_LABEL:Record<Wave,string>={sine:'Sine',triangle:'Tri',sawtooth:'Saw',square:'Square'};

type Recording={track:string;notes:Note[];open:Map<number,{start:number;velocity:number}>;rolling:boolean};

/** Add a track playing `instrument`, with an ID made beforehand: React may run the update later, or twice. */
function withInstrumentTrack(p:Project,id:string,name:string,instrument:Instrument){
 const [next,made]=addTrack(p,name);
 return {...next,tracks:next.tracks.map(t=>t.id===made.id?{...t,id,instrument:{...instrument,patch:structuredClone(instrument.patch)}}:t)};
}

export default function InstrumentRack({project,player,buffers,target,setTarget,commit,preview,checkpoint,playhead,play,stop,playing,selected,close}:Props){
 const latest=useRef(project);latest.current=project;
 const track=project.tracks.find(t=>t.id===target)||null;
 // What the keyboard plays when no instrument track is chosen yet; recording or adding makes it a track.
 const [loose,setLoose]=useState<Instrument>(()=>instrumentOf('grand-concert'));
 const instrument=track?.instrument||loose;
 const [family,setFamily]=useState<Kind>(instrument.patch.kind);
 useEffect(()=>{if(track?.instrument)setFamily(track.instrument.patch.kind);},[track?.instrument?.preset]); // eslint-disable-line react-hooks/exhaustive-deps
 const [octave,setOctave]=useState(4),[typing,setTyping]=useState(true),[quant,setQuant]=useState(1/16);
 const [down,setDown]=useState<Set<number>>(new Set()),[recording,setRecording]=useState(false),[busy,setBusy]=useState(''),[note,setNote]=useState('');
 const [midi,setMidi]=useState<'off'|'on'|'none'>('off');
 const held=useRef(new Map<number,()=>void>()),rec=useRef<Recording|null>(null);
 const instrumentRef=useRef(instrument);instrumentRef.current=instrument;
 const trackRef=useRef<Track|null>(track);trackRef.current=track;

 /** Where live notes go: the instrument track's channel, or straight out for a loose instrument. */
 const output=useCallback(()=>{
  const ctx=player.context(),id=trackRef.current?.instrument?trackRef.current.id:null;
  return {ctx,out:id?player.input(latest.current,id):ctx.destination};
 },[player]);
 const now=useCallback(()=>player.position()-player.latency(),[player]);

 const noteOn=useCallback((pitch:number,velocity=.8)=>{
  if(pitch<0||pitch>127||held.current.has(pitch))return;
  const {ctx,out}=output();
  if(ctx.state!=='running')void ctx.resume();
  held.current.set(pitch,press(ctx,out,instrumentRef.current.patch,pitch,velocity));
  setDown(d=>new Set(d).add(pitch));
  if(rec.current)rec.current.open.set(pitch,{start:now(),velocity});
 },[now,output]);
 const noteOff=useCallback((pitch:number)=>{
  const release=held.current.get(pitch);if(!release)return;
  release();held.current.delete(pitch);
  setDown(d=>{const next=new Set(d);next.delete(pitch);return next;});
  const open=rec.current?.open.get(pitch);
  if(open&&rec.current){rec.current.open.delete(pitch);rec.current.notes.push({pitch,start:open.start,duration:Math.max(.03,now()-open.start),velocity:open.velocity});}
 },[now]);
 const allOff=useCallback(()=>{for(const pitch of [...held.current.keys()])noteOff(pitch);},[noteOff]);
 useEffect(()=>()=>{for(const release of held.current.values())release();held.current.clear();},[]);

 // The computer keyboard plays while the rack is open. It listens before the Studio's
 // shortcuts, so S, V, M and the rest play notes instead of editing.
 useEffect(()=>{
  if(!typing)return;
  const editing=(target:EventTarget|null)=>target instanceof Element&&(target.closest('textarea,select,[contenteditable=true],[role=dialog]')
   ||target instanceof HTMLInputElement&&!['range','checkbox','radio','button'].includes(target.type));
  const keydown=(event:KeyboardEvent)=>{
   if(event.ctrlKey||event.metaKey||event.altKey||editing(event.target))return;
   if(event.code==='BracketLeft'||event.code==='BracketRight'){event.preventDefault();event.stopImmediatePropagation();
    if(!event.repeat)setOctave(o=>Math.min(7,Math.max(1,o+(event.code==='BracketRight'?1:-1))));return;}
   const step=KEYS[event.code];if(step===undefined)return;
   event.preventDefault();event.stopImmediatePropagation();
   if(!event.repeat)noteOn((octave+1)*12+step,event.shiftKey?1:.8);
  };
  const keyup=(event:KeyboardEvent)=>{const step=KEYS[event.code];if(step===undefined)return;
   event.stopImmediatePropagation();noteOff((octave+1)*12+step);};
  window.addEventListener('keydown',keydown,{capture:true});window.addEventListener('keyup',keyup,{capture:true});
  window.addEventListener('blur',allOff);
  return()=>{window.removeEventListener('keydown',keydown,{capture:true});window.removeEventListener('keyup',keyup,{capture:true});window.removeEventListener('blur',allOff);};
 },[typing,octave,noteOn,noteOff,allOff]);

 // A MIDI keyboard, once the user connects one (the browser asks first).
 const midiAccess=useRef<MIDIAccess|null>(null);
 const connectMidi=async()=>{
  if(!navigator.requestMIDIAccess){setMidi('none');setNote('This browser cannot use MIDI keyboards. Try Chrome or Edge.');return;}
  try{
   const access=await navigator.requestMIDIAccess();midiAccess.current=access;
   const listen=()=>{for(const input of access.inputs.values())input.onmidimessage=(message:MIDIMessageEvent)=>{
    const [status=0,pitch=0,velocity=0]=message.data??[];const kind=status&0xf0;
    if(kind===0x90&&velocity>0)noteOnRef.current(pitch,velocity/127);else if(kind===0x80||kind===0x90)noteOffRef.current(pitch);
   };};
   listen();access.onstatechange=listen;
   const count=access.inputs.size;setMidi('on');setNote(count?`MIDI keyboard connected: ${[...access.inputs.values()].map(i=>i.name).join(', ')}.`:'MIDI is on. Plug in a keyboard and it will play here.');
  }catch{setMidi('off');setNote('MIDI access was not allowed.');}
 };
 const noteOnRef=useRef(noteOn),noteOffRef=useRef(noteOff);noteOnRef.current=noteOn;noteOffRef.current=noteOff;
 useEffect(()=>()=>{const access=midiAccess.current;if(access){for(const input of access.inputs.values())input.onmidimessage=null;access.onstatechange=null;}},[]);

 /** Make a new instrument track and point the rack at it. */
 const newTrack=useCallback((chosen:Instrument)=>{
  const id=uid();
  commit(p=>withInstrumentTrack(p,id,preset(chosen.preset).name,chosen));
  setTarget(id);return id;
 },[commit,setTarget]);

 // Re-render a track's clips after its sound changes. Split halves share one render.
 const renders=useRef(new Map<string,number>());
 const rerender=useCallback(async(id:string,chosen:Instrument)=>{
  const round=(renders.current.get(id)||0)+1;renders.current.set(id,round);
  const clips=latest.current.clips.filter(c=>c.trackId===id&&c.notes?.length);if(!clips.length)return;
  setBusy('Rendering…');
  try{
   const made=new Map<string,string>(),byBuffer=new Map<string,string>();
   for(const clip of clips){
    let key=byBuffer.get(clip.buffer);
    if(!key){key=uid();buffers.set(key,await renderNotes(clip.notes!,chosen.patch,player.context()));byBuffer.set(clip.buffer,key);}
    if(renders.current.get(id)!==round)return;
    made.set(clip.id,key);
   }
   preview(p=>({...p,clips:p.clips.map(c=>made.has(c.id)?{...c,buffer:made.get(c.id)!}:c)}));
  }finally{if(renders.current.get(id)===round)setBusy('');}
 },[buffers,player,preview]);

 /** Change the sound: one undo step per gesture, re-rendered when the gesture ends. */
 const settle=useRef<number|null>(null);
 const change=useCallback((patch:Patch,presetId=instrumentRef.current.preset,render=false)=>{
  const chosen={preset:presetId,patch};
  const current=trackRef.current;
  if(!current?.instrument){setLoose(chosen);return;}
  preview(p=>({...p,tracks:p.tracks.map(t=>t.id===current.id?{...t,instrument:chosen}:t)}));
  if(settle.current)clearTimeout(settle.current);
  if(render)void rerender(current.id,chosen);
  else settle.current=window.setTimeout(()=>void rerender(current.id,chosen),450);
 },[preview,rerender]);

 const choosePreset=(id:string)=>{
  const chosen=instrumentOf(id);
  if(track?.instrument){checkpoint();change(chosen.patch,chosen.preset,true);
   // A track still named after its old sound takes the new one's name ("Melody · Concert grand" becomes "Melody · Warm pad").
   const was=preset(track.instrument.preset).name,now=preset(id).name;
   const name=track.name===was?now:track.name.endsWith(' · '+was)?track.name.slice(0,-was.length)+now:null;
   if(name)preview(p=>({...p,tracks:p.tracks.map(t=>t.id===track.id?{...t,name}:t)}));}
  else setLoose(chosen);
 };

 // Recording notes: play from the playhead, catch every key, then render the notes as a clip.
 const startRecording=async()=>{
  allOff();
  const id=track?.instrument?track.id:newTrack(loose);
  rec.current={track:id,notes:[],open:new Map(),rolling:false};setRecording(true);setNote('');
  await play(playhead());
 };
 const finishRecording=useCallback(async()=>{
  const take=rec.current;if(!take)return;
  allOff();rec.current=null;setRecording(false);
  if(player.playing)stop();
  if(!take.notes.length){setNote('No notes were played.');return;}
  const project=latest.current,chosen=project.tracks.find(t=>t.id===take.track)?.instrument||instrumentRef.current;
  const beat=60/project.bpm,step=quant?beat*4*quant:0;
  const notes=quantize(take.notes,step,0).sort((a,b)=>a.start-b.start);
  const start=Math.max(0,Math.floor(notes[0].start/beat)*beat);
  const relative=notes.map(n=>({...n,start:n.start-start}));
  setBusy('Rendering…');
  try{
   const buffer=await renderNotes(relative,chosen.patch,player.context()),key=uid(),clip=uid();buffers.set(key,buffer);
   commit(p=>({...p,clips:[...p.clips,{id:clip,trackId:take.track,buffer:key,start,offset:0,duration:buffer.duration,name:preset(chosen.preset).name,notes:relative}]}));
  }finally{setBusy('');}
 },[allOff,buffers,commit,player,quant,stop]);
 // Stopping the transport ends the recording too, once it has started rolling.
 useEffect(()=>{if(!rec.current)return;if(playing)rec.current.rolling=true;else if(rec.current.rolling)void finishRecording();},[playing,finishRecording]);

 /** Give a transcription's notes, or the project's chords, to an instrument on a new track. */
 const playNotes=async(name:string,start:number,notes:Note[])=>{
  if(!notes.length){setNote('There are no notes to play there.');return;}
  setBusy('Rendering…');
  try{
   const chosen=instrumentRef.current,buffer=await renderNotes(notes,chosen.patch,player.context()),key=uid();buffers.set(key,buffer);
   const id=uid(),clip=uid();
   commit(p=>{const next=withInstrumentTrack(p,id,`${name} · ${preset(chosen.preset).name}`,chosen);
    return {...next,clips:[...next.clips,{id:clip,trackId:id,buffer:key,start,offset:0,duration:buffer.duration,name,notes}]};});
   setTarget(id);
  }finally{setBusy('');}
 };
 const melody=useMemo(()=>{
  const score=selected?.score;if(!selected||!score)return null;
  try{
   const doc=readScore(score.abc),time=recordingTime(doc,score.clock||[],score.beats),from=score.from||0;
   const all=doc.notes.map(n=>({pitch:n.pitch,start:from+time(n.start),duration:Math.max(.05,time(n.start+n.duration)-time(n.start)-.01),velocity:n.voice==='Vocal'?.85:.7}));
   const inside=all.filter(n=>n.start>=selected.offset-1e-3&&n.start<selected.offset+selected.duration).sort((a,b)=>a.start-b.start);
   if(!inside.length)return null;
   const first=inside[0].start;
   return {start:selected.start+first-selected.offset,notes:inside.map(n=>({...n,start:n.start-first}))};
  }catch{return null;}
 },[selected]);
 const chords=useMemo(()=>{
  const list=[...project.chords].sort((a,b)=>a.time-b.time),notes:Note[]=[];
  const end=projectEnd(project);
  list.forEach((chord,i)=>{
   const name=chord.name.replace(/:min7$/,'m7').replace(/:maj7$/,'maj7').replace(/:min$/,'m').replace(/:maj$/,'').replace(/:7$/,'7');
   const voicing=chordPitches(name);if(!voicing)return;
   const until=Math.min(list[i+1]?.time??end,chord.time+8),length=Math.max(.2,until-chord.time-.03);
   for(const pitch of [voicing.bass,...voicing.notes])notes.push({pitch,start:chord.time,duration:length,velocity:pitch===voicing.bass?.75:.6});
  });
  if(!notes.length)return null;
  const first=Math.min(...notes.map(n=>n.start));
  return {start:first,notes:notes.map(n=>({...n,start:n.start-first}))};
 },[project]);

 const fx=track?.fx||NO_FX;
 const setFx=(patch:Partial<Fx>)=>{if(!track)return;preview(p=>({...p,tracks:p.tracks.map(t=>t.id===track.id?{...t,fx:{...(t.fx||NO_FX),...patch}}:t)}));};
 const p=instrument.patch;
 const low=(octave+1)*12,keys=Array.from({length:30},(_,i)=>low+i).filter(k=>k<=127);
 const whites=keys.filter(k=>!black(k));

 return <section className="rack" aria-label="Instruments">
  <header className="rack-head">
   <span className="rack-title"><Piano size={15}/> Instruments</span>
   <label className="rack-channel">Channel
    <select value={target||''} onChange={e=>{allOff();setTarget(e.target.value||null);}}>
     <option value="">Keyboard only (no track)</option>
     {project.tracks.map(t=><option key={t.id} value={t.id}>{t.instrument?'♪ ':''}{t.name}</option>)}
    </select></label>
   {!track?.instrument&&<button className="rack-pill" onClick={()=>newTrack({...loose,patch:structuredClone(loose.patch)})}><Plus size={13}/> Add as a track</button>}
   {busy&&<span className="rack-busy"><span className="spinner"/>{busy}</span>}
   <button className="rack-close" aria-label="Close instruments" onClick={close}><X size={16}/></button>
  </header>

  <div className="rack-body">
   <nav className="rack-browser" aria-label="Instrument">
    {FAMILIES.map(f=><div key={f.kind} className={'rack-family'+(family===f.kind?' open':'')}>
     <button className="rack-family-name" onClick={()=>setFamily(f.kind)} aria-expanded={family===f.kind}><strong>{f.name}</strong><small>{f.blurb}</small></button>
     {family===f.kind&&<div className="rack-presets">{presetsOf(f.kind).map(item=>
      <button key={item.id} className={instrument.preset===item.id?'on':''} aria-pressed={instrument.preset===item.id} onClick={()=>choosePreset(item.id)}>{item.name}</button>)}</div>}
    </div>)}
   </nav>

   <div className="rack-sound">
    <h3>{preset(instrument.preset).name}{track?.instrument?<small> on {track.name}</small>:<small> · not on a track yet</small>}</h3>
    <div className="rack-controls" onPointerDown={()=>{if(track?.instrument)checkpoint();}}>
     {p.kind==='grand'&&<Dial label="Tone" value={p.tone} min={0} max={1} step={.01} show={v=>v<.35?'Soft':v<.7?'Warm':'Bright'} set={tone=>change({...p,tone})}/>}
     {p.kind==='trio'&&<>
      {p.osc.map((o,i)=><div className="rack-osc" key={i}>
       <span className="rack-osc-name">Osc {i+1}</span>
       <div className="rack-waves" role="radiogroup" aria-label={`Oscillator ${i+1} wave`}>{WAVES.map(w=>
        <button key={w} role="radio" aria-checked={o.wave===w} className={o.wave===w?'on':''} onClick={()=>{if(track?.instrument)checkpoint();change({...p,osc:p.osc.map((x,j)=>j===i?{...x,wave:w}:x) as [Osc,Osc,Osc]},undefined,true);}}>{WAVE_LABEL[w]}</button>)}</div>
       <Dial label="Octave" value={o.octave} min={-2} max={2} step={1} show={v=>(v>0?'+':'')+v} set={v=>change({...p,osc:p.osc.map((x,j)=>j===i?{...x,octave:v}:x) as [Osc,Osc,Osc]})}/>
       <Dial label="Detune" value={o.detune} min={-50} max={50} step={1} show={v=>`${v>0?'+':''}${v}¢`} set={v=>change({...p,osc:p.osc.map((x,j)=>j===i?{...x,detune:v}:x) as [Osc,Osc,Osc]})}/>
       <Dial label="Level" value={o.level} min={0} max={1} step={.01} show={v=>`${Math.round(v*100)}%`} set={v=>change({...p,osc:p.osc.map((x,j)=>j===i?{...x,level:v}:x) as [Osc,Osc,Osc]})}/>
      </div>)}
      <div className="rack-row">
       <Dial label="Cutoff" value={Math.log2(p.cutoff/40)} min={0} max={Math.log2(18000/40)} step={.01} show={()=>p.cutoff>=1000?`${(p.cutoff/1000).toFixed(1)} kHz`:`${Math.round(p.cutoff)} Hz`} set={v=>change({...p,cutoff:Math.round(40*2**v)})}/>
       <Dial label="Resonance" value={p.resonance} min={0} max={18} step={.1} show={v=>v.toFixed(1)} set={resonance=>change({...p,resonance})}/>
       <Dial label="Sweep" value={p.sweep} min={0} max={1} step={.01} show={v=>`${Math.round(v*100)}%`} set={sweep=>change({...p,sweep})}/>
       <Dial label="Width" value={p.width} min={0} max={1} step={.01} show={v=>`${Math.round(v*100)}%`} set={width=>change({...p,width})}/>
      </div>
      <div className="rack-row">
       <Dial label="Attack" value={p.env.attack} min={.001} max={2} step={.001} show={seconds} set={attack=>change({...p,env:{...p.env,attack}})}/>
       <Dial label="Decay" value={p.env.decay} min={.02} max={3} step={.01} show={seconds} set={decay=>change({...p,env:{...p.env,decay}})}/>
       <Dial label="Sustain" value={p.env.sustain} min={0} max={1} step={.01} show={v=>`${Math.round(v*100)}%`} set={sustain=>change({...p,env:{...p.env,sustain}})}/>
       <Dial label="Release" value={p.env.release} min={.01} max={4} step={.01} show={seconds} set={release=>change({...p,env:{...p.env,release}})}/>
      </div>
     </>}
     {p.kind==='silk'&&<div className="rack-row">
      <Dial label="Tone" value={p.tone} min={0} max={1} step={.01} show={v=>`${Math.round(v*100)}%`} set={tone=>change({...p,tone})}/>
      <Dial label="Sustain" value={p.decay} min={.2} max={6} step={.05} show={seconds} set={decay=>change({...p,decay})}/>
      <Dial label="Body" value={p.body} min={0} max={1} step={.01} show={v=>`${Math.round(v*100)}%`} set={body=>change({...p,body})}/>
      <Dial label="Pick point" value={p.pick} min={.05} max={.5} step={.01} show={v=>v<.15?'Bridge':v<.3?'Middle':'Neck'} set={pick=>change({...p,pick})}/>
      <Dial label="Width" value={p.width} min={0} max={1} step={.01} show={v=>`${Math.round(v*100)}%`} set={width=>change({...p,width})}/>
     </div>}
     {p.kind==='glass'&&<div className="rack-row">
      <Dial label="Ratio" value={p.ratio} min={.5} max={8} step={.5} show={v=>`${v}:1`} set={ratio=>change({...p,ratio})}/>
      <Dial label="Shine" value={p.index} min={0} max={8} step={.05} show={v=>v.toFixed(1)} set={index=>change({...p,index})}/>
      <Dial label="Decay" value={p.decay} min={.1} max={6} step={.05} show={seconds} set={decay=>change({...p,decay})}/>
      <Dial label="Release" value={p.release} min={.02} max={3} step={.01} show={seconds} set={release=>change({...p,release})}/>
     </div>}
     {p.kind==='pulse'&&<div className="rack-row">
      <Dial label="Tune" value={p.tune} min={-12} max={12} step={1} show={v=>`${v>0?'+':''}${v} st`} set={tune=>change({...p,tune})}/>
      <Dial label="Decay" value={p.decay} min={.3} max={2.5} step={.05} show={v=>`${Math.round(v*100)}%`} set={decay=>change({...p,decay})}/>
      <Dial label="Punch" value={p.punch} min={0} max={1} step={.01} show={v=>`${Math.round(v*100)}%`} set={punch=>change({...p,punch})}/>
     </div>}
    </div>
   </div>

   <div className="rack-side">
    <div className="rack-fx" onPointerDown={()=>{if(track)checkpoint();}}>
     <h3>Effects{track?<small> on {track.name}</small>:<small> · choose a channel</small>}</h3>
     <div className="rack-row">
      <Dial label="Drive" value={fx.drive} min={0} max={1} step={.01} disabled={!track} show={v=>`${Math.round(v*100)}%`} set={drive=>setFx({drive})}/>
      <Dial label="Tone" value={fx.tone} min={-1} max={1} step={.01} disabled={!track} show={v=>Math.abs(v)<.02?'Flat':v<0?'Darker':'Thinner'} set={tone=>setFx({tone})}/>
      <Dial label="Echo" value={fx.echo} min={0} max={1} step={.01} disabled={!track} show={v=>`${Math.round(v*100)}%`} set={echo=>setFx({echo})}/>
      <Dial label="Space" value={fx.space} min={0} max={1} step={.01} disabled={!track} show={v=>`${Math.round(v*100)}%`} set={space=>setFx({space})}/>
     </div>
    </div>
    <div className="rack-reuse">
     <h3>Play the song</h3>
     <button className="rack-pill" disabled={!melody||!!busy} onClick={()=>melody&&void playNotes('Melody',melody.start,melody.notes)}
      title={melody?'A new track plays the selected clip’s transcribed melody with this instrument':'Select a clip with a transcription first (Kiku AI › Score)'}><ListMusic size={13}/> Its melody</button>
     <button className="rack-pill" disabled={!chords||!!busy} onClick={()=>chords&&void playNotes('Chords',chords.start,chords.notes)}
      title={chords?'A new track plays the project’s chords with this instrument':'The project has no chords yet'}><Music4 size={13}/> Its chords</button>
    </div>
   </div>
  </div>

  <footer className="rack-keys">
   <div className="rack-transport">
    <button className={'rack-rec'+(recording?' on':'')} onClick={()=>recording?void finishRecording():void startRecording()} aria-pressed={recording}
     title={recording?'Stop recording':'Record notes from the playhead'}>{recording?<Square size={11} fill="currentColor"/>:<Circle size={12} fill="currentColor"/>}{recording?'Stop':'Record'}</button>
    <label className="rack-select">Snap<select value={quant} onChange={e=>setQuant(Number(e.target.value))}>{QUANTIZE.map(q=><option key={q.label} value={q.value}>{q.label}</option>)}</select></label>
    <div className="rack-octave" aria-label="Octave"><button onClick={()=>setOctave(o=>Math.max(1,o-1))} aria-label="Octave down" title="Octave down ([)"><Minus size={12}/></button><span>C{octave}</span><button onClick={()=>setOctave(o=>Math.min(7,o+1))} aria-label="Octave up" title="Octave up (])"><Plus size={12}/></button></div>
    <button className={'rack-toggle'+(typing?' on':'')} aria-pressed={typing} onClick={()=>{allOff();setTyping(t=>!t);}} title="Play with your computer keys: Z–M and Q–U"><KeyboardIcon size={13}/> Keys</button>
    <button className={'rack-toggle'+(midi==='on'?' on':'')} onClick={()=>void connectMidi()} title="Play with a MIDI keyboard"><Cable size={13}/> MIDI</button>
    {note&&<span className="rack-note" role="status">{note}</span>}
   </div>
   <div className="rack-keyboard" style={{['--whites' as string]:whites.length}}>
    {keys.map(pitch=>{
     const isBlack=black(pitch),index=whites.filter(w=>w<pitch).length;
     return <button key={pitch} className={(isBlack?'key black':'key white')+(down.has(pitch)?' down':'')}
      style={isBlack?{left:`calc(${index} * 100% / var(--whites) - 100% / var(--whites) * .32)`}:undefined}
      aria-label={p.kind==='pulse'?drumName(pitch):NAMES[pitch%12]+(Math.floor(pitch/12)-1)}
      onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);const box=e.currentTarget.getBoundingClientRect();noteOn(pitch,.45+.55*Math.min(1,(e.clientY-box.top)/box.height));}}
      onPointerUp={()=>noteOff(pitch)} onPointerCancel={()=>noteOff(pitch)}>
      {!isBlack&&<span>{p.kind==='pulse'?drumName(pitch):pitch%12===0?`C${Math.floor(pitch/12)-1}`:''}</span>}
     </button>;
    })}
   </div>
  </footer>
 </section>;
}

const seconds=(v:number)=>v<1?`${Math.round(v*1000)} ms`:`${v.toFixed(2)} s`;

/** A labelled slider. Double-click is left to the browser; arrows nudge it. */
function Dial({label,value,min,max,step,show,set,disabled}:{label:string;value:number;min:number;max:number;step:number;show:(v:number)=>string;set:(v:number)=>void;disabled?:boolean}){
 const fill=(value-min)/(max-min)*100;
 return <label className={'dial'+(disabled?' disabled':'')}>
  <span className="dial-label">{label}</span>
  <input type="range" min={min} max={max} step={step} value={value} disabled={disabled} style={{['--fill' as string]:`${fill}%`}}
   onChange={e=>set(Number(e.target.value))} aria-valuetext={show(value)}/>
  <span className="dial-value">{show(value)}</span>
 </label>;
}

