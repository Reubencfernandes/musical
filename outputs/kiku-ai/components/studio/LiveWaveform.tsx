'use client';
import {useEffect,useRef} from 'react';
import {paintEnvelope} from './Waveform';
import {WAVE_WINDOW,liveEnvelope,waveformWindow} from '@/lib/studio/waveform';
import type {LiveTake} from '@/lib/studio/audio';

type Props={take:LiveTake;zoom:number;top:number;height:number;viewLeft:number;viewWidth:number};

/**
 * A take while it is being recorded: a clip that grows from where recording
 * began, its waveform drawn from the microphone as it arrives. It sits where
 * the finished clip will and at the same scale, so the real clip takes its
 * place without moving. Its size and picture change every frame, so they are
 * set directly rather than through React.
 */
export default function LiveWaveform({take,zoom,top,height,viewLeft,viewWidth}:Props){
 const box=useRef<HTMLDivElement>(null),canvas=useRef<HTMLCanvasElement>(null);
 useEffect(()=>{
  const element=box.current,surface=canvas.current,draw=surface?.getContext('2d');
  if(!element||!surface||!draw||viewWidth<=0||height<=0)return;
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  // One canvas the width of the view and its overscan; it slides along the clip instead of growing with it.
  const span=viewWidth+WAVE_WINDOW*3,scale=Math.min(devicePixelRatio||1,2,16000/span);
  surface.width=Math.max(1,Math.ceil(span*scale));surface.height=Math.max(1,Math.ceil(height*scale));
  surface.style.width=`${span}px`;
  draw.setTransform(surface.width/span,0,0,surface.height/height,0,0);
  draw.fillStyle=getComputedStyle(element).getPropertyValue('--live-wave').trim()||'#1c0806';
  const pitch=span/surface.width,left=take.start*zoom,mid=height/2,amplitude=Math.max(0,mid-1.5);
  let frame=0,last=-Infinity,shown=-1;
  const paint=(now:number)=>{
   frame=requestAnimationFrame(paint);
   // Reduced motion keeps the picture but not the smooth growth: it steps a few times a second.
   if(reduced.matches&&now-last<250)return;
   last=now;take.tap.read();
   const seconds=take.tap.seconds();if(seconds===shown)return;
   shown=seconds;
   const width=Math.max(2,seconds*zoom),view=waveformWindow(left,width,viewLeft,viewWidth);
   element.style.width=`${width}px`;surface.style.marginLeft=`${view.start}px`;
   draw.clearRect(0,0,span,height);
   // The centre line is drawn firmly: a flat line is how a silent microphone shows.
   draw.globalAlpha=.6;draw.fillRect(0,mid-.5,view.width,1);draw.globalAlpha=1;
   const first=Math.floor(view.start/pitch),count=Math.ceil(view.width/pitch)+1;
   paintEnvelope(draw,liveEnvelope(take.tap.peaks,first*pitch/zoom,count*pitch/zoom,count),2,count,first*pitch-view.start,pitch,mid,amplitude);
  };
  paint(performance.now());
  return()=>cancelAnimationFrame(frame);
 },[take,zoom,height,viewLeft,viewWidth]);
 return <div className="clip live-clip" ref={box} style={{left:take.start*zoom,top,height}} aria-hidden="true">
  <div className="clip-head">{take.name}</div>
  <canvas ref={canvas} className="clip-wave" style={{height}}/>
 </div>;
}
