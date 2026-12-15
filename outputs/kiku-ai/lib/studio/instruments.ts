/**
 * The Studio's own instruments. Each one plays live on the Studio's audio
 * context and renders a clip's notes offline with the same code, so a clip
 * sounds exactly like what was played into it.
 *
 * - Grand: the sampled grand piano the score editor already uses.
 * - Trio: three oscillators through a resonant low-pass filter, for leads, pads and basses.
 * - Silk: a plucked string modelled sample by sample (Karplus–Strong), two strings wide.
 * - Glass: two-operator FM, for electric pianos, bells and mallets.
 * - Pulse: a drum kit synthesised from oscillators and noise, one sound per key.
 */
import {SampleCache} from '@/lib/score-playback';

/** A note in a clip, in seconds from the start of the clip's audio. Velocity is 0–1. */
export type Note={pitch:number;start:number;duration:number;velocity:number};
export type Wave='sine'|'triangle'|'sawtooth'|'square';
export type Osc={wave:Wave;octave:number;semi:number;detune:number;level:number};
export type Envelope={attack:number;decay:number;sustain:number;release:number};
export type Patch=
 |{kind:'grand';tone:number}
 |{kind:'trio';osc:[Osc,Osc,Osc];env:Envelope;cutoff:number;resonance:number;sweep:number;width:number}
 |{kind:'silk';tone:number;decay:number;body:number;width:number;pick:number}
 |{kind:'glass';ratio:number;index:number;decay:number;release:number}
 |{kind:'pulse';tune:number;decay:number;punch:number};
export type Kind=Patch['kind'];
/** What an instrument track plays: the preset it started from and its current settings. */
export type Instrument={preset:string;patch:Patch};

export const FAMILIES:{kind:Kind;name:string;blurb:string}[]=[
 {kind:'grand',name:'Grand',blurb:'Sampled concert piano'},
 {kind:'trio',name:'Trio',blurb:'Three-oscillator synth'},
 {kind:'silk',name:'Silk',blurb:'Plucked strings, modelled'},
 {kind:'glass',name:'Glass',blurb:'FM keys and bells'},
 {kind:'pulse',name:'Pulse',blurb:'Synth drum kit'},
];

const osc=(wave:Wave,octave=0,detune=0,level=1,semi=0):Osc=>({wave,octave,semi,detune,level});
const env=(attack:number,decay:number,sustain:number,release:number):Envelope=>({attack,decay,sustain,release});
export const PRESETS:{id:string;name:string;patch:Patch}[]=[
 {id:'grand-concert',name:'Concert grand',patch:{kind:'grand',tone:.7}},
 {id:'grand-felt',name:'Felt piano',patch:{kind:'grand',tone:.18}},
 {id:'trio-supersaw',name:'Supersaw lead',patch:{kind:'trio',osc:[osc('sawtooth',0,-14),osc('sawtooth',0,14),osc('sawtooth',-1,0,.6)],env:env(.01,.4,.75,.3),cutoff:3800,resonance:3,sweep:.35,width:.7}},
 {id:'trio-pad',name:'Warm pad',patch:{kind:'trio',osc:[osc('sawtooth',0,-8,.7),osc('sawtooth',0,9,.7),osc('triangle',-1,0,.8)],env:env(.9,1.2,.8,1.8),cutoff:1300,resonance:1,sweep:.25,width:1}},
 {id:'trio-sub',name:'Sub bass',patch:{kind:'trio',osc:[osc('sine',-1,0,1),osc('triangle',-1,0,.45),osc('square',0,0,.08)],env:env(.004,.25,.9,.12),cutoff:700,resonance:1,sweep:.1,width:0}},
 {id:'trio-chip',name:'Chip square',patch:{kind:'trio',osc:[osc('square',0,0,.8),osc('square',1,4,.25),osc('triangle',-1,0,.3)],env:env(.002,.12,.7,.06),cutoff:12000,resonance:0,sweep:0,width:.2}},
 {id:'trio-brass',name:'Brass stab',patch:{kind:'trio',osc:[osc('sawtooth',0,0,.9),osc('sawtooth',0,7,.7),osc('square',-1,0,.35)],env:env(.04,.3,.6,.22),cutoff:900,resonance:4,sweep:.75,width:.4}},
 {id:'trio-acid',name:'Acid bass',patch:{kind:'trio',osc:[osc('sawtooth',-1,0,1),osc('square',-1,5,.4),osc('sine',-2,0,.5)],env:env(.003,.2,.35,.1),cutoff:420,resonance:14,sweep:.9,width:0}},
 {id:'silk-harp',name:'Silk harp',patch:{kind:'silk',tone:.55,decay:3.4,body:.35,width:.55,pick:.22}},
 {id:'silk-nylon',name:'Nylon guitar',patch:{kind:'silk',tone:.32,decay:2.4,body:.75,width:.3,pick:.14}},
 {id:'silk-koto',name:'Bright koto',patch:{kind:'silk',tone:.88,decay:1.6,body:.3,width:.4,pick:.3}},
 {id:'silk-muted',name:'Muted pluck',patch:{kind:'silk',tone:.28,decay:.45,body:.55,width:.5,pick:.18}},
 {id:'glass-keys',name:'Glass keys',patch:{kind:'glass',ratio:1,index:1.6,decay:1.8,release:.35}},
 {id:'glass-bell',name:'Tubular bell',patch:{kind:'glass',ratio:3.5,index:4,decay:4,release:1.2}},
 {id:'glass-mallet',name:'Soft mallet',patch:{kind:'glass',ratio:4,index:.9,decay:.7,release:.2}},
 {id:'pulse-analog',name:'Analog kit',patch:{kind:'pulse',tune:0,decay:1,punch:.6}},
 {id:'pulse-tight',name:'Tight kit',patch:{kind:'pulse',tune:3,decay:.55,punch:.9}},
 {id:'pulse-boom',name:'Boom kit',patch:{kind:'pulse',tune:-5,decay:1.7,punch:.4}},
];
export const preset=(id:string)=>PRESETS.find(p=>p.id===id)||PRESETS[0];
export const presetsOf=(kind:Kind)=>PRESETS.filter(p=>p.patch.kind===kind);
export const familyOf=(kind:Kind)=>FAMILIES.find(f=>f.kind===kind)!;
export const instrumentOf=(id:string):Instrument=>{const chosen=preset(id);return {preset:chosen.id,patch:structuredClone(chosen.patch)};};

/** Drum sounds by key, repeating each octave so any key plays something. */
export const DRUMS=['Kick','Rim','Snare','Clap','Low tom','Closed hat','Mid tom','Pedal hat','High tom','Open hat','Crash','Ride'];
export const drumName=(pitch:number)=>DRUMS[((pitch%12)+12)%12];

const hz=(pitch:number)=>440*2**((pitch-69)/12);
const clamp=(v:number,lo:number,hi:number)=>Math.min(hi,Math.max(lo,v));

/** How long a voice keeps sounding after its note ends. */
export function tail(patch:Patch){
 switch(patch.kind){
  case 'grand':return .6;
  case 'trio':return patch.env.release*1.6+.05;
  case 'silk':return Math.min(patch.decay,1.2);
  case 'glass':return patch.release*1.6+.05;
  case 'pulse':return 2.2*patch.decay;
 }
}

// Sounds that are made once and reused: piano samples, modelled strings and noise.
const pianos=new SampleCache();
const PIANO='acoustic_grand_piano';
const strings=new Map<string,AudioBuffer>();
const noises=new WeakMap<BaseAudioContext,AudioBuffer>();
function noise(ctx:BaseAudioContext){
 let buffer=noises.get(ctx);
 if(!buffer){
  buffer=ctx.createBuffer(1,ctx.sampleRate,ctx.sampleRate);const data=buffer.getChannelData(0);
  let seed=1;for(let i=0;i<data.length;i++){seed=(seed*16807)%2147483647;data[i]=seed/1073741823.5-1;}
  noises.set(ctx,buffer);
 }
 return buffer;
}

/**
 * A plucked string: a burst of filtered noise circulating in a tuned delay line
 * that loses a little energy and brightness each trip. Two strings a few cents
 * apart give the left and right channels.
 */
function pluck(rate:number,pitch:number,velocity:number,patch:Extract<Patch,{kind:'silk'}>){
 const key=[rate,pitch,Math.round(velocity*8),patch.tone,patch.decay,patch.width,patch.pick].join(':');
 const cached=strings.get(key);if(cached)return cached;
 const seconds=clamp(patch.decay*1.6+.3,.4,9),length=Math.ceil(seconds*rate);
 const buffer=new AudioBuffer({length,numberOfChannels:2,sampleRate:rate});
 const bright=clamp(patch.tone*(.65+.35*velocity),0,1);
 for(let channel=0;channel<2;channel++){
  const freq=hz(pitch)*2**((channel?1:-1)*patch.width*4/1200);
  // The loop filter averages a sample with the one before; brighter strings weight the newer one.
  const blend=.5-.42*bright,period=rate/freq-blend;
  const loss=10**(-3/(Math.max(.05,patch.decay)*freq));
  const out=buffer.getChannelData(channel),excite=Math.max(2,Math.round(period));
  // The pluck: noise, softened for darker tones, with a notch where the string is picked.
  const burst=new Float32Array(excite);let seed=pitch*7919+channel*104729+1,last=0;
  const soft=.15+.85*bright;
  for(let i=0;i<excite;i++){seed=(seed*16807)%2147483647;const white=seed/1073741823.5-1;last+=soft*(white-last);burst[i]=last;}
  const at=Math.max(1,Math.round(patch.pick*excite));
  for(let i=excite-1;i>=at;i--)burst[i]-=burst[i-at];
  let previous=0;
  for(let n=0;n<length;n++){
   const back=n-period;let delayed=0;
   if(back>=0){const i=Math.floor(back),f=back-i;delayed=out[i]*(1-f)+(out[i+1]??0)*f;}
   const filtered=(1-blend)*delayed+blend*previous;previous=delayed;
   out[n]=(n<excite?burst[n]*velocity:0)+loss*filtered;
  }
  let peak=0;for(let n=0;n<length;n++)peak=Math.max(peak,Math.abs(out[n]));
  const gain=peak>0?.55*(.35+.65*velocity)/peak:0;for(let n=0;n<length;n++)out[n]*=gain;
 }
 if(strings.size>400)strings.delete(strings.keys().next().value!);
 strings.set(key,buffer);return buffer;
}

/** Load or make what a patch needs before scheduling its notes. */
export async function prepare(patch:Patch,pitches:number[],decoder:AudioContext,rate=decoder.sampleRate){
 const unique=[...new Set(pitches)].filter(p=>p>=21&&p<=108);
 if(patch.kind==='grand')await Promise.all(unique.map(p=>pianos.load(decoder,PIANO,p)));
 if(patch.kind==='silk')for(const p of unique)for(const v of [.25,.5,.75,1])pluck(rate,p,v,patch);
}

/** A sounding note. `stop` ends it at a context time and returns when it falls silent. */
export type Voice={stop:(at:number)=>number};

/**
 * Start one note. `pitches` gives the piano its sample, which must have been
 * loaded with `prepare` (live playing loads it first, see `press`).
 */
export function voice(ctx:BaseAudioContext,out:AudioNode,patch:Patch,pitch:number,velocity:number,when:number,sample?:AudioBuffer):Voice{
 velocity=clamp(velocity,.05,1);
 switch(patch.kind){
  case 'grand':{
   if(!sample)return {stop:at=>at};
   const source=ctx.createBufferSource(),tone=ctx.createBiquadFilter(),amp=ctx.createGain();
   source.buffer=sample;tone.type='lowpass';tone.frequency.value=900+patch.tone*15000*(.4+.6*velocity);tone.Q.value=.4;
   // The sampled piano is recorded quietly; this brings it level with the synths.
   amp.gain.value=3.4*velocity**1.4;
   source.connect(tone).connect(amp).connect(out);source.start(when);
   return {stop:at=>{const end=Math.max(at,when)+.35;amp.gain.setTargetAtTime(0,Math.max(at,when),.09);source.stop(end+.1);return end;}};
  }
  case 'trio':{
   const {env:e,width}=patch,peak=.32*velocity,base=clamp(patch.cutoff,40,18000);
   const top=clamp(base*2**(patch.sweep*5*(.5+.5*velocity)),40,18000);
   const filter=ctx.createBiquadFilter(),amp=ctx.createGain();
   filter.type='lowpass';filter.Q.value=patch.resonance;
   filter.frequency.setValueAtTime(base,when);filter.frequency.linearRampToValueAtTime(top,when+Math.max(.003,e.attack));
   filter.frequency.setTargetAtTime(base+(top-base)*e.sustain*.35,when+e.attack,Math.max(.01,e.decay/3));
   amp.gain.setValueAtTime(0,when);amp.gain.linearRampToValueAtTime(peak,when+Math.max(.002,e.attack));
   amp.gain.setTargetAtTime(peak*e.sustain,when+e.attack,Math.max(.01,e.decay/3));
   filter.connect(amp).connect(out);
   const oscillators=patch.osc.filter(o=>o.level>0).map((o,i,all)=>{
    const node=ctx.createOscillator(),level=ctx.createGain(),pan=ctx.createStereoPanner();
    node.type=o.wave;node.frequency.value=hz(pitch)*2**(o.octave+o.semi/12);node.detune.value=o.detune;
    level.gain.value=o.level/Math.max(1,all.length*.75);pan.pan.value=all.length>1?(i/(all.length-1)*2-1)*width:0;
    node.connect(level).connect(pan).connect(filter);node.start(when);return node;
   });
   // Where the envelope is when the key lifts, worked out rather than read, so offline renders match.
   const level=(at:number)=>{const t=at-when;if(t<=0)return 0;if(t<e.attack)return peak*t/e.attack;
    const s=peak*e.sustain;return s+(peak-s)*Math.exp(-(t-e.attack)/Math.max(.01,e.decay/3));};
   return {stop:at=>{at=Math.max(at,when);const end=at+e.release*1.6+.02;
    amp.gain.cancelScheduledValues(at);amp.gain.setValueAtTime(level(at),at);amp.gain.setTargetAtTime(0,at,Math.max(.005,e.release/4));
    for(const node of oscillators)node.stop(end);return end;}};
  }
  case 'silk':{
   const source=ctx.createBufferSource(),body=ctx.createBiquadFilter(),air=ctx.createBiquadFilter(),amp=ctx.createGain();
   source.buffer=pluck(ctx.sampleRate,pitch,Math.round(velocity*4)/4||.25,patch);
   body.type='peaking';body.frequency.value=230;body.Q.value=1.1;body.gain.value=patch.body*9;
   air.type='peaking';air.frequency.value=2600;air.Q.value=.8;air.gain.value=patch.body*4-2;
   amp.gain.value=.9;source.connect(body).connect(air).connect(amp).connect(out);source.start(when);
   return {stop:at=>{at=Math.max(at,when);const ring=Math.min(.25,patch.decay*.25),end=at+ring*4;
    amp.gain.setTargetAtTime(0,at,ring);source.stop(end+.05);return end;}};
  }
  case 'glass':{
   const f=hz(pitch),carrier=ctx.createOscillator(),modulator=ctx.createOscillator(),depth=ctx.createGain(),amp=ctx.createGain();
   carrier.frequency.value=f;modulator.frequency.value=f*patch.ratio;
   const index=patch.index*f*(.4+.6*velocity),peak=.24*velocity;
   depth.gain.setValueAtTime(index,when);depth.gain.setTargetAtTime(index*.15,when,patch.decay/4);
   amp.gain.setValueAtTime(0,when);amp.gain.linearRampToValueAtTime(peak,when+.004);amp.gain.setTargetAtTime(0,when+.004,patch.decay/3);
   modulator.connect(depth).connect(carrier.frequency);carrier.connect(amp).connect(out);
   modulator.start(when);carrier.start(when);
   const level=(at:number)=>{const t=at-when;return t<=.004?peak*Math.max(0,t)/.004:peak*Math.exp(-(t-.004)/(patch.decay/3));};
   return {stop:at=>{at=Math.max(at,when);const end=at+patch.release*1.6+.02;
    amp.gain.cancelScheduledValues(at);amp.gain.setValueAtTime(level(at),at);amp.gain.setTargetAtTime(0,at,Math.max(.005,patch.release/4));
    modulator.stop(end);carrier.stop(end);return end;}};
  }
  case 'pulse':{
   const end=drum(ctx,out,patch,pitch,velocity,when);
   return {stop:()=>end};
  }
 }
}

/** One drum hit; drums ring for their own length whatever the note's. Returns when it ends. */
function drum(ctx:BaseAudioContext,out:AudioNode,patch:Extract<Patch,{kind:'pulse'}>,pitch:number,velocity:number,when:number){
 const piece=DRUMS[((pitch%12)+12)%12],tune=2**(patch.tune/12),d=patch.decay,v=velocity*.72;
 const amp=(peak:number,length:number,attack=.001)=>{const g=ctx.createGain();g.gain.setValueAtTime(0,when);
  g.gain.linearRampToValueAtTime(peak*v,when+attack);g.gain.setTargetAtTime(0,when+attack,length/4);g.connect(out);return g;};
 const hiss=(filter:BiquadFilterType,freq:number,q:number,length:number,peak:number)=>{
  const source=ctx.createBufferSource(),shape=ctx.createBiquadFilter();source.buffer=noise(ctx);source.loop=true;
  shape.type=filter;shape.frequency.value=freq;shape.Q.value=q;source.connect(shape).connect(amp(peak,length));
  source.start(when);source.stop(when+length*1.5+.05);
 };
 const tone=(type:OscillatorType,from:number,to:number,drop:number,length:number,peak:number)=>{
  const node=ctx.createOscillator();node.type=type;node.frequency.setValueAtTime(from*tune,when);
  node.frequency.exponentialRampToValueAtTime(Math.max(20,to*tune),when+drop);node.connect(amp(peak,length));
  node.start(when);node.stop(when+length*1.5+.05);
 };
 switch(piece){
  case 'Kick':tone('sine',120+patch.punch*140,46,.09+.05*(1-patch.punch),.5*d,1.1);hiss('highpass',3000,.7,.012,.25*patch.punch);return when+.8*d;
  case 'Rim':tone('triangle',820,780,.02,.05,.5);hiss('bandpass',3500,4,.03,.4);return when+.12;
  case 'Snare':tone('triangle',200,160,.06,.12*d,.45);hiss('highpass',1400,.6,.22*d,.6);return when+.4*d;
  case 'Clap':{
   for(const offset of [0,.011,.023]){const source=ctx.createBufferSource(),shape=ctx.createBiquadFilter(),g=ctx.createGain();
    source.buffer=noise(ctx);shape.type='bandpass';shape.frequency.value=1250*tune;shape.Q.value=1.2;
    g.gain.setValueAtTime(0,when+offset);g.gain.linearRampToValueAtTime(.7*v,when+offset+.001);g.gain.setTargetAtTime(0,when+offset+.001,offset<.02?.006:.06*d);
    source.connect(shape).connect(g).connect(out);source.start(when+offset);source.stop(when+offset+.4*d+.05);}
   return when+.45*d;
  }
  case 'Low tom':tone('sine',150,82,.18,.45*d,.85);return when+.7*d;
  case 'Mid tom':tone('sine',200,118,.16,.4*d,.8);return when+.6*d;
  case 'High tom':tone('sine',265,165,.14,.35*d,.75);return when+.55*d;
  case 'Closed hat':hiss('highpass',7500,.8,.045*d,.38);return when+.1*d;
  case 'Pedal hat':hiss('highpass',6800,.9,.08*d,.32);return when+.15*d;
  case 'Open hat':hiss('highpass',7000,.7,.42*d,.33);return when+.7*d;
  case 'Crash':hiss('highpass',4800,.5,1.5*d,.36);return when+2.2*d;
  default:{ // Ride: bright noise with a few metallic partials.
   hiss('bandpass',9000,1.4,.9*d,.22);
   for(const ratio of [1,1.47,1.93])tone('square',520*ratio,520*ratio,.01,.8*d,.035);
   return when+1.3*d;
  }
 }
}

/**
 * Play a note now, for the on-screen keyboard and a MIDI keyboard. The piano
 * fetches its sample first, so the note starts as soon as it is ready.
 * The returned function lifts the key.
 */
export function press(ctx:AudioContext,out:AudioNode,patch:Patch,pitch:number,velocity=.8){
 let held:Voice|null=null,lifted=false;
 const start=(sample?:AudioBuffer)=>{if(lifted&&patch.kind==='grand')return;held=voice(ctx,out,patch,pitch,velocity,ctx.currentTime+.005,sample);if(lifted)held.stop(ctx.currentTime+.05);};
 if(patch.kind==='grand')void pianos.load(ctx,PIANO,clamp(pitch,21,108)).then(start).catch(()=>{});
 else start();
 return ()=>{lifted=true;held?.stop(ctx.currentTime);};
}

/** Render a clip's notes to audio. `decoder` is the Studio's live context, for decoding piano samples. */
export async function renderNotes(notes:Note[],patch:Patch,decoder:AudioContext,rate=44100){
 const end=Math.max(.25,...notes.map(n=>n.start+n.duration+tail(patch)));
 const ctx=new OfflineAudioContext(2,Math.ceil(end*rate),rate);
 await prepare(patch,notes.map(n=>n.pitch),decoder,rate);
 const out=ctx.createGain();out.gain.value=.9;out.connect(ctx.destination);
 const samples=new Map<number,AudioBuffer>();
 if(patch.kind==='grand')for(const p of new Set(notes.map(n=>clamp(n.pitch,21,108))))samples.set(p,await pianos.load(decoder,PIANO,p));
 for(const note of notes){
  const sounding=voice(ctx,out,patch,note.pitch,note.velocity,Math.max(0,note.start),samples.get(clamp(note.pitch,21,108)));
  sounding.stop(Math.max(0,note.start)+Math.max(.02,note.duration));
 }
 return ctx.startRendering();
}

/** Snap note starts (and lengths) to a grid of `step` seconds, counted from `origin` on the timeline. */
export function quantize(notes:Note[],step:number,origin:number){
 if(!step)return notes;
 return notes.map(n=>{const start=Math.round((n.start+origin)/step)*step-origin;
  return {...n,start:Math.max(0,start),duration:Math.max(step/2,Math.round(n.duration/step)*step||step)};});
}

const ROOTS:Record<string,number>={C:0,D:2,E:4,F:5,G:7,A:9,B:11};
/** The notes of a chord name such as Am7, Fmaj7 or G/B, voiced around middle C, with its bass an octave below. */
export function chordPitches(name:string){
 const match=/^([A-G])(#|b)?([^/]*)(?:\/([A-G])(#|b)?)?$/.exec(name.trim());if(!match)return null;
 const root=ROOTS[match[1]]+(match[2]==='#'?1:match[2]==='b'?-1:0),quality=match[3];
 const intervals=/^m7b5/.test(quality)?[0,3,6,10]:/^dim7/.test(quality)?[0,3,6,9]:/^dim/.test(quality)?[0,3,6]:/^aug/.test(quality)?[0,4,8]
  :/^m\(maj7\)/.test(quality)?[0,3,7,11]:/^maj7/.test(quality)?[0,4,7,11]:/^m7/.test(quality)?[0,3,7,10]:/^m6/.test(quality)?[0,3,7,9]
  :/^m/.test(quality)?[0,3,7]:/^7sus4/.test(quality)?[0,5,7,10]:/^sus4/.test(quality)?[0,5,7]:/^sus2/.test(quality)?[0,2,7]
  :/^7/.test(quality)?[0,4,7,10]:/^6/.test(quality)?[0,4,7,9]:[0,4,7];
 const base=55+((root-55)%12+12)%12;
 const bass=match[4]?ROOTS[match[4]]+(match[5]==='#'?1:match[5]==='b'?-1:0):root;
 return {bass:43+((bass-43)%12+12)%12,notes:intervals.map(i=>base+i)};
}
