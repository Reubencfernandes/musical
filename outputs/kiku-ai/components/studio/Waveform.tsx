'use client';
import {readScore} from '@/lib/studio/score';
import {recordingTime} from '@/lib/studio/scorePreview';
import type {Clip} from '@/lib/studio/model';
import {memo,useEffect,useRef,useMemo} from 'react';
import {waveformEnvelope} from '@/lib/studio/waveform';

type Props={score?:Clip['score'];buffer?:AudioBuffer;offset:number;duration:number;width:number;height:number;color:string;viewStart?:number;viewWidth?:number};

/** Fill the silhouette between each column's extrema. A column holds `stride` values, its minimum first. */
export function paintEnvelope(draw:CanvasRenderingContext2D,data:Float32Array,stride:number,count:number,left:number,pitch:number,mid:number,amplitude:number){
 if(count<1)return;
 draw.beginPath();draw.moveTo(left,mid-data[1]*amplitude);
 // Joining extrema at device-pixel spacing keeps attacks sharp without a bar grid.
 for(let i=1;i<count;i++)draw.lineTo(left+i*pitch,mid-data[i*stride+1]*amplitude);
 for(let i=count-1;i>=0;i--)draw.lineTo(left+i*pitch,mid-data[i*stride]*amplitude);
 draw.closePath();draw.fill();
}

/** A continuous, filled audio silhouette, rendered only near the viewport. */
function Waveform({score,buffer,offset,duration,width,height,color,viewStart=0,viewWidth=width}:Props){
 const melody=useMemo(()=>{
  if(!score)return;
  try{
   const doc=readScore(score.abc),time=recordingTime(doc,score.clock||[],score.beats);
   const pitches=doc.notes.map(n=>n.pitch);
   return {low:Math.min(...pitches),high:Math.max(...pitches),
    notes:doc.notes.map(n=>({start:time(n.start),end:time(n.start+n.duration),pitch:n.pitch}))};
  }catch{return;} // A damaged saved score can still display its audio waveform.
 },[score]);
 const canvas=useRef<HTMLCanvasElement>(null);
 useEffect(()=>{
  const surface=canvas.current;if(!surface)return;
  const scale=Math.min(window.devicePixelRatio||1,2);
  const w=Math.max(1,Math.min(16000,Math.ceil(viewWidth*scale))),h=Math.max(1,Math.ceil(height*scale));
  surface.width=w;surface.height=h;
  const draw=surface.getContext('2d');if(!draw)return;
  draw.clearRect(0,0,w,h);
  if(!buffer||width<=0||viewWidth<=0||height<=0)return;
  draw.setTransform(w/viewWidth,0,0,h/height,0,0);
  if(melody?.notes.length){
   draw.fillStyle=color;
   const scaleX=width/duration,scaleY=(height-31)/Math.max(1,melody.high-melody.low);
   for(const note of melody.notes){
    const x=(note.start-offset)*scaleX-viewStart,end=(note.end-offset)*scaleX-viewStart;
    if(end<=0||x>=viewWidth)continue;
    draw.fillRect(x,20+(melody.high-note.pitch)*scaleY,Math.max(1,end-x-1),4);
   }
   return;
  }
  const pitch=viewWidth/w,first=Math.max(0,Math.floor(viewStart/pitch)-1),last=Math.ceil((viewStart+viewWidth)/pitch)+1;
  const data=waveformEnvelope(buffer,offset+first*pitch/width*duration,(last-first)*pitch/width*duration,last-first,offset+duration);
  const mid=height/2,amplitude=Math.max(0,mid-1.5),count=last-first;
  draw.fillStyle=color;
  draw.globalAlpha=.28;draw.fillRect(0,mid-.35,viewWidth,.7);
  draw.globalAlpha=1;
  paintEnvelope(draw,data,3,count,first*pitch-viewStart,pitch,mid,amplitude);
 },[melody,buffer,offset,duration,width,height,color,viewStart,viewWidth]);
 return <canvas ref={canvas} className="clip-wave" style={{width:Math.max(0,viewWidth),height,marginLeft:viewStart}} aria-hidden="true"/>;
}
export default memo(Waveform);
