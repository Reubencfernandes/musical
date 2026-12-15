/**
 * Effects on a track's channel, between its fader and its pan: drive, a tone
 * filter, a tempo-synced echo and a room. They work on any track, recorded
 * audio and AI takes as well as instruments, and the same chain is built for
 * playback and for exports.
 */
export type Fx={
 /** Saturation, 0 (clean) to 1 (heavily driven). */
 drive:number;
 /** −1 darkens (low-pass) and +1 thins (high-pass); 0 leaves the sound alone. */
 tone:number;
 /** A dotted-eighth echo in time with the project, 0 (off) to 1. */
 echo:number;
 /** Reverb, 0 (dry) to 1 (a big hall). */
 space:number;
};
export const NO_FX:Fx={drive:0,tone:0,echo:0,space:0};
export const hasFx=(fx?:Fx)=>!!fx&&(fx.drive>.001||Math.abs(fx.tone)>.001||fx.echo>.001||fx.space>.001);

const rooms=new WeakMap<BaseAudioContext,AudioBuffer>();
/** A room's echo pattern: decaying noise, different in each ear, darker as it fades. */
function room(ctx:BaseAudioContext){
 let impulse=rooms.get(ctx);
 if(!impulse){
  const rate=ctx.sampleRate,length=Math.ceil(rate*2.8);
  impulse=ctx.createBuffer(2,length,rate);
  for(let ch=0;ch<2;ch++){
   const data=impulse.getChannelData(ch);let seed=ch?48271:16807,smooth=0;
   for(let i=0;i<length;i++){
    seed=(seed*16807)%2147483647;const white=seed/1073741823.5-1,t=i/rate;
    smooth+=(.15+.85*Math.exp(-t*1.4))*(white-smooth);
    data[i]=smooth*Math.exp(-t*2.3)*(i<rate*.012?i/(rate*.012):1);
   }
  }
  rooms.set(ctx,impulse);
 }
 return impulse;
}

const curves=new Map<number,Float32Array<ArrayBuffer>>();
function curve(amount:number){
 const k=Math.round(amount*100)/100;let shape=curves.get(k);
 if(!shape){
  const drive=1+k*40;shape=new Float32Array(2048);
  for(let i=0;i<shape.length;i++){const x=i/(shape.length-1)*2-1;shape[i]=Math.tanh(x*drive)/Math.tanh(drive);}
  curves.set(k,shape);
 }
 return shape;
}

export type Chain={input:AudioNode;output:AudioNode;update:(fx:Fx,bpm:number)=>void;dispose:()=>void};

/**
 * Build a track's chain once; `update` moves its settings smoothly while it
 * plays, so dragging a control never rebuilds it (which would click).
 */
export function fxChain(ctx:BaseAudioContext,fx:Fx,bpm:number):Chain{
 const input=ctx.createGain(),output=ctx.createGain();
 const shaper=ctx.createWaveShaper(),makeup=ctx.createGain(),filter=ctx.createBiquadFilter(),dry=ctx.createGain();
 const echoSend=ctx.createGain(),delay=ctx.createDelay(2),feedback=ctx.createGain(),damp=ctx.createBiquadFilter();
 const roomSend=ctx.createGain(),reverb=ctx.createConvolver();
 shaper.oversample='4x';damp.type='lowpass';damp.frequency.value=3200;reverb.buffer=room(ctx);
 input.connect(shaper).connect(makeup).connect(filter);
 filter.connect(dry).connect(output);
 filter.connect(echoSend).connect(delay).connect(damp).connect(feedback).connect(delay);damp.connect(output);
 filter.connect(roomSend).connect(reverb).connect(output);
 let live=false;
 const set=(param:AudioParam,value:number)=>{if(live)param.setTargetAtTime(value,ctx.currentTime,.03);else param.value=value;};
 const update=(next:Fx,tempo:number)=>{
  shaper.curve=next.drive>.001?curve(next.drive):null;
  set(makeup.gain,1/(1+next.drive*.8));
  if(next.tone<-.001){filter.type='lowpass';set(filter.frequency,20000*2**(next.tone*7.2));}
  else if(next.tone>.001){filter.type='highpass';set(filter.frequency,20*2**(next.tone*8));}
  else{filter.type='lowpass';set(filter.frequency,Math.min(22000,ctx.sampleRate/2));}
  filter.Q.value=.6;
  set(dry.gain,1-next.space*.35);
  set(echoSend.gain,next.echo*.55);set(delay.delayTime,Math.min(1.9,60/tempo*.75));set(feedback.gain,next.echo>.001?.25+next.echo*.3:0);
  set(roomSend.gain,next.space*.7);
  live=true;
 };
 update(fx,bpm);
 const nodes=[input,output,shaper,makeup,filter,dry,echoSend,delay,feedback,damp,roomSend,reverb];
 return {input,output,update,dispose:()=>{for(const node of nodes)node.disconnect();}};
}
