'use client';
import {readScore} from '@/lib/studio/score';
import {recordingTime} from '@/lib/studio/scorePreview';
import type {Clip} from '@/lib/studio/model';
import type {Note} from '@/lib/studio/instruments';
import {memo,useEffect,useRef,useMemo} from 'react';
import {waveformEnvelope} from '@/lib/studio/waveform';

type Props={score?:Clip['score'];notes?:Note[];buffer?:AudioBuffer;offset:number;duration:number;width:number;height:number;color:string;viewStart?:number;viewWidth?:number};

/**
 * A continuous, filled audio silhouette, rendered only near the viewport. A
 * clip with a score shown draws its notes over the waveform, at the time each
 * is heard and the height of its pitch, so the melody sits in the audio box.
 */
function Waveform({score,notes,buffer,offset,duration,width,height,color,viewStart=0,viewWidth=width}:Props){
 const melody=useMemo(()=>{
  // An instrument clip's own notes, drawn the same way as a transcription.
  if(notes?.length){const pitches=notes.map(n=>n.pitch);
   return {low:Math.min(...pitches),high:Math.max(...pitches),notes:notes.map(n=>({start:n.start,end:n.start+n.duration,pitch:n.pitch,vocal:true}))};}
  if(!score)return;
  try{
   const doc=readScore(score.abc),time=recordingTime(doc,score.clock||[],score.beats),from=score.from||0;
   if(!doc.notes.length)return;
   const pitches=doc.notes.map(n=>n.pitch);
   return {low:Math.min(...pitches),high:Math.max(...pitches),
    notes:doc.notes.map(n=>({start:from+time(n.start),end:from+time(n.start+n.duration),pitch:n.pitch,vocal:n.voice==='Vocal'}))};
  }catch{return;} // A damaged saved score can still display its audio waveform.
 },[score,notes]);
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
  const pitch=viewWidth/w,first=Math.max(0,Math.floor(viewStart/pitch)-1),last=Math.ceil((viewStart+viewWidth)/pitch)+1;
  const data=waveformEnvelope(buffer,offset+first*pitch/width*duration,(last-first)*pitch/width*duration,last-first,offset+duration);
  const mid=height/2,amplitude=Math.max(0,mid-1.5),count=last-first;
  draw.fillStyle=color;
  // With notes over it the waveform steps back, so both read at once.
  draw.globalAlpha=melody?.notes.length?.12:.28;draw.fillRect(0,mid-.35,viewWidth,.7);
  draw.globalAlpha=melody?.notes.length?.45:1;
  draw.beginPath();draw.moveTo(first*pitch-viewStart,mid-data[1]*amplitude);
  // Joining extrema at device-pixel spacing keeps attacks sharp without a bar grid.
  for(let i=1;i<count;i++)draw.lineTo((first+i)*pitch-viewStart,mid-data[i*3+1]*amplitude);
  for(let i=count-1;i>=0;i--)draw.lineTo((first+i)*pitch-viewStart,mid-data[i*3]*amplitude);
  draw.closePath();draw.fill();
  draw.globalAlpha=1;
  if(!melody?.notes.length)return;
  // Notes fill the box below the clip's name, a semitone a step, with the sung line brightest.
  const top=20,room=Math.max(8,height-top-6),span=Math.max(12,melody.high-melody.low),step=room/span;
  const bar=Math.max(2.5,Math.min(5,step*.9)),scaleX=width/duration;
  for(const note of melody.notes){
   const x=(note.start-offset)*scaleX-viewStart,end=(note.end-offset)*scaleX-viewStart;
   if(end<=0||x>=viewWidth||note.end<=offset||note.start>=offset+duration)continue;
   const y=top+(melody.high-note.pitch+(span-(melody.high-melody.low))/2)*step;
   draw.fillStyle=note.vocal?'#fffaf0':'#ffffffa8';
   draw.beginPath();draw.roundRect(x,y-bar/2,Math.max(2,end-x-1),bar,bar/2);draw.fill();
  }
 },[melody,buffer,offset,duration,width,height,color,viewStart,viewWidth]);
 return <canvas ref={canvas} className="clip-wave" style={{width:Math.max(0,viewWidth),height,marginLeft:viewStart}} aria-hidden="true"/>;
}
export default memo(Waveform);
