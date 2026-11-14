/** Source-resolution extrema, measured across channels so out-of-phase stereo
 * never cancels an audible recording out of its waveform. */
const BLOCK=256;
const cache=new WeakMap<AudioBuffer,{peaks:Float32Array;energy:Float32Array}>();

function measure(buffer:AudioBuffer){
 const cached=cache.get(buffer);if(cached)return cached;
 const blocks=Math.ceil(buffer.length/BLOCK),peaks=new Float32Array(blocks*2),energy=new Float32Array(blocks);
 const channels=Array.from({length:buffer.numberOfChannels},(_,ch)=>buffer.getChannelData(ch));
 for(let b=0;b<blocks;b++){
  let lo=0,hi=0,power=0;
  const end=Math.min(buffer.length,(b+1)*BLOCK);
  for(const data of channels)for(let i=b*BLOCK;i<end;i++){
   const value=Number.isFinite(data[i])?data[i]:0;
   lo=Math.min(lo,value);hi=Math.max(hi,value);power+=value*value;
  }
  peaks[b*2]=lo;peaks[b*2+1]=hi;
  energy[b]=power/Math.max(1,(end-b*BLOCK)*channels.length);
 }
 const result={peaks,energy};cache.set(buffer,result);return result;
}

export const peaks=(buffer:AudioBuffer)=>measure(buffer).peaks;
export const peakRate=(buffer:AudioBuffer)=>buffer.sampleRate/BLOCK;

/** Three values per display column: minimum, maximum and RMS energy. */
export function waveformEnvelope(buffer:AudioBuffer,offset:number,duration:number,columns:number,sourceEnd=Infinity){
 const count=Number.isFinite(columns)?Math.max(0,Math.floor(columns)):0;
 const result=new Float32Array(count*3);
 if(!count||!Number.isFinite(offset)||!Number.isFinite(duration)||duration<=0)return result;
 const {peaks,energy}=measure(buffer);
 const channels=Array.from({length:buffer.numberOfChannels},(_,ch)=>buffer.getChannelData(ch));
 for(let x=0;x<count;x++){
  const start=Math.max(0,Math.floor((offset+duration*x/count)*buffer.sampleRate));
  const end=Math.min(buffer.length,Math.ceil(Math.min(sourceEnd,offset+duration*(x+1)/count)*buffer.sampleRate));
  const from=Math.ceil(start/BLOCK),to=Math.floor(end/BLOCK);
  let lo=0,hi=0,power=0,weight=0;
  const scan=(a:number,b:number)=>{
   for(const channel of channels)for(let i=a;i<b;i++){
    const value=Number.isFinite(channel[i])?channel[i]:0;
    lo=Math.min(lo,value);hi=Math.max(hi,value);power+=value*value;weight++;
   }
  };
  // Read partial edge blocks directly so trimmed-away transients cannot leak in.
  scan(start,Math.min(end,from*BLOCK));
  for(let b=from;b<to;b++){
   lo=Math.min(lo,peaks[b*2]);hi=Math.max(hi,peaks[b*2+1]);
   const samples=BLOCK*channels.length;
   power+=energy[b]*samples;weight+=samples;
  }
  scan(Math.max(start,from*BLOCK,to*BLOCK),end);
  result[x*3]=Math.max(-1,lo);result[x*3+1]=Math.min(1,hi);
  result[x*3+2]=Math.min(1,Math.sqrt(power/Math.max(weight,1e-9)));
 }
 return result;
}

export const WAVE_WINDOW=512;
/** Overscan prevents blank edges during scroll without enormous canvases. */
export function waveformWindow(left:number,width:number,viewLeft:number,viewWidth:number){
 const start=Math.min(width,Math.max(0,viewLeft-WAVE_WINDOW-left));
 const end=Math.max(start,Math.min(width,viewLeft+viewWidth+WAVE_WINDOW*2-left));
 return {start,width:Math.max(0,end-start)};
}

/**
 * Extrema of a signal that is still arriving, such as a take being recorded:
 * a minimum and maximum per BLOCK samples, the resolution a finished buffer
 * is measured at, so the live picture has the shape the clip will have.
 */
export type LivePeaks={sampleRate:number;count:number;data:Float32Array;lo:number;hi:number;held:number};
export const livePeaks=(sampleRate:number):LivePeaks=>({sampleRate,count:0,data:new Float32Array(4096),lo:0,hi:0,held:0});
/** Seconds taken in so far. */
export const liveSeconds=(live:LivePeaks)=>(live.count*BLOCK+live.held)/live.sampleRate;

function close(live:LivePeaks){
 if(live.count*2>=live.data.length){const grown=new Float32Array(live.data.length*2);grown.set(live.data);live.data=grown;}
 live.data[live.count*2]=live.lo;live.data[live.count*2+1]=live.hi;
 live.count++;live.held=0;live.lo=0;live.hi=0;
}

/**
 * Take in what arrived since the last call. `recent` holds the newest samples,
 * latest last, and `fresh` is how many of them are new. When more arrived than
 * it holds (timers slow down in a background tab), the stretch that was missed
 * takes the extrema of what was heard rather than a silence that never happened.
 * Returns the loudest new sample.
 */
export function pushLive(live:LivePeaks,recent:Float32Array,fresh=recent.length){
 const arrived=Number.isFinite(fresh)?Math.max(0,Math.floor(fresh)):0,known=Math.min(arrived,recent.length),first=recent.length-known;
 let lo=0,hi=0;
 for(let i=first;i<recent.length;i++){const value=Number.isFinite(recent[i])?recent[i]:0;lo=Math.min(lo,value);hi=Math.max(hi,value);}
 for(let missed=arrived-known;missed>0;){
  const take=Math.min(missed,BLOCK-live.held);
  live.lo=Math.min(live.lo,lo);live.hi=Math.max(live.hi,hi);live.held+=take;missed-=take;
  if(live.held===BLOCK)close(live);
 }
 for(let i=first;i<recent.length;i++){
  const value=Number.isFinite(recent[i])?recent[i]:0;
  live.lo=Math.min(live.lo,value);live.hi=Math.max(live.hi,value);
  if(++live.held===BLOCK)close(live);
 }
 return Math.max(-lo,hi);
}

/** Two values per display column, minimum then maximum. Columns past what has arrived stay flat. */
export function liveEnvelope(live:LivePeaks,offset:number,duration:number,columns:number){
 const count=Number.isFinite(columns)?Math.max(0,Math.floor(columns)):0;
 const result=new Float32Array(count*2);
 if(!count||!Number.isFinite(offset)||!Number.isFinite(duration)||duration<=0)return result;
 const rate=live.sampleRate/BLOCK;
 for(let x=0;x<count;x++){
  const from=Math.max(0,Math.floor((offset+duration*x/count)*rate));
  const to=Math.min(live.count,Math.max(from+1,Math.ceil((offset+duration*(x+1)/count)*rate)));
  let lo=0,hi=0;
  for(let b=from;b<to;b++){lo=Math.min(lo,live.data[b*2]);hi=Math.max(hi,live.data[b*2+1]);}
  result[x*2]=Math.max(-1,lo);result[x*2+1]=Math.min(1,hi);
 }
 return result;
}
