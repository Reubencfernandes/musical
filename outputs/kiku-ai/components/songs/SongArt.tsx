'use client';
import {useEffect,useRef,useState} from 'react';
import {songCover} from '@/lib/library';
import {cachedCover,coverPending,publishCover,watchCover} from '@/lib/song-covers';
/**
 * A song's cover. Generated art stays private; older songs keep their consistent
 * gradient. A shared song's art comes from its public `src`.
 *
 * While a cover is being painted the gradient breathes, softly blurred, and the
 * painting arrives blurred and sharpens into place. A cover saved earlier simply
 * fades in: it is not being made, so it never looks like it is loading.
 */
export default function SongArt({id,size=56,cover=false,src,pending=false}:{id:string;size?:number;cover?:boolean;src?:string;pending?:boolean}){
 const [broken,setBroken]=useState(false);
 const [loaded,setLoaded]=useState<string|null>(null);
 const [image,setImage]=useState<{id:string;url:string}|null>(null);
 const [painting,setPainting]=useState(()=>coverPending(id));
 // Whether this cover was being painted while it was on screen, so its arrival is the reveal.
 const watched=useRef<string|null>(null);
 useEffect(()=>{
  setBroken(false);
  if(src)return;
  let active=true,url:string|undefined;
  let previous:Blob|undefined;
  const update=()=>{
   if(!active)return;setPainting(coverPending(id));
   const blob=cachedCover(id);if(blob===previous)return;previous=blob;
   if(url)URL.revokeObjectURL(url);url=blob?URL.createObjectURL(blob):undefined;setImage(url?{id,url}:null);
  };
  setImage(null);
  const stop=watchCover(id,update);update();
  if(cover&&!cachedCover(id))void songCover(id).then(blob=>{if(active&&blob)publishCover(id,blob);}).catch(()=>{});
  return ()=>{active=false;stop();if(url)URL.revokeObjectURL(url);};
 },[id,cover,src]);
 let h=0;for(const ch of id)h=(h*31+ch.charCodeAt(0))>>>0;
 const a=h%360,b=(a+40+(h>>>9)%80)%360,x=20+(h>>>4)%60,y=20+(h>>>12)%60;
 const artwork=src&&!broken?src:!src&&image?.id===id?image.url:null;
 const making=!artwork&&!broken&&(pending||painting);
 if(making)watched.current=id;
 const reveal=!!artwork&&watched.current===id;
 return <span className={'song-art'+(making?' is-painting':'')} aria-hidden="true" style={{width:size,height:size,
  background:`radial-gradient(circle at ${x}% ${y}%,hsl(${b} 85% 66%) 0,transparent 55%),linear-gradient(135deg,hsl(${a} 70% 42%),hsl(${(a+300)%360} 55% 18%))`}}>
  {artwork&&<img className={(reveal?'reveal ':'')+(loaded===artwork?'is-ready':'')} src={artwork} alt="" loading="lazy"
   onLoad={()=>setLoaded(artwork)} onError={()=>{if(src)setBroken(true);else setImage(null);}}/>}
 </span>;
}
