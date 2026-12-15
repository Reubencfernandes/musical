import {readScore,scoreLength,type ScoreDocument} from './score';

/** Map notated positions onto recorded bar boundaries, including pickup bars. */
export function recordingTime(score:ScoreDocument,clock:number[],beats:number[]=[]){
 const ticks=[...score.bars.map(b=>b.start),scoreLength(score)];
 const rising=(xs:number[])=>xs.every((v,i)=>Number.isFinite(v)&&(!i||v>xs[i-1]));
 if(clock.length!==ticks.length||!rising(clock))return (tick:number)=>tick*240/score.grid/score.bpm;
 const points=clock.map((v,i)=>({time:v,tick:ticks[i]}));
 if(beats.length&&rising(beats)){
  for(let i=0;i<score.bars.length;i++){
   const bar=score.bars[i],inside=beats.filter(t=>t>clock[i]+.01&&t<clock[i+1]-.01);
   if(inside.length+1!==bar.length*bar.meter[1]/score.grid)continue;
   inside.forEach((time,j)=>points.push({time,tick:bar.start+bar.length*(j+1)/(inside.length+1)}));
  }
  points.sort((a,b)=>a.tick-b.tick);
 }
 return (tick:number)=>{
  let lo=0,hi=points.length-1;
  while(hi-lo>1){const mid=(hi+lo)>>1;if(points[mid].tick<=tick)lo=mid;else hi=mid;}
  const a=points[lo],b=points[hi];
  return a.time+(tick-a.tick)*(b.time-a.time)/(b.tick-a.tick);
 };
}

/** Print a quiet reference instrument into an ordinary, persistable timeline clip. */
export function scorePreview(abc:string,seconds:number,clock:number[]=[],beats:number[]=[]){
 const score=readScore(abc),time=recordingTime(score,clock,beats);
 if(!Number.isFinite(seconds)||seconds<=0||seconds>301)throw new Error('Select up to five minutes for transcription.');
 const rate=24000,buffer=new AudioBuffer({numberOfChannels:1,length:Math.ceil(seconds*rate),sampleRate:rate});
 const data=buffer.getChannelData(0);
 let count=0;
 for(const note of score.notes){
  const start=Math.max(0,Math.round(time(note.start)*rate)),end=Math.min(data.length,Math.round(time(note.start+note.duration)*rate));
  if(end<=start)continue;
  count++;
  const step=2*Math.PI*440*2**((note.pitch-69)/12)/rate;
  const level=note.voice==='Vocal' ? 0.15 : 0.1;
  for(let i=start;i<end;i++){
   const t=i-start,phase=step*t;
   const gain=level*Math.min(1,t/120,(end-i)/480)*(.5+.5*Math.exp(-3*t/rate));
   data[i]+=gain*(Math.sin(phase)+.18*Math.sin(2*phase));
  }
 }
 if(!count)throw new Error('No playable notes in this selection. Try another section.');
 return buffer;
}
