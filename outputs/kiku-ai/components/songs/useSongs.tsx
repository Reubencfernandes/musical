'use client';
import {createContext,useCallback,useContext,useEffect,useRef,useState,type ReactNode} from 'react';
import {type Progress,LEAVING,NeedsHuggingFace,SignedOut,fetchResult,resumeJob,runJob} from '@/lib/studio/engine';
import {type Song,NeedsStorage,deleteSong,listSongs,markSongPublic,newId,renameSong,saveSong,saveSongCover,songAudio,songCover} from '@/lib/library';
import {type Creator,publishSong,unpublishSong,updateShared} from '@/lib/shared';
import {all,put,remove as forget} from '@/lib/local';
import {cachedCover,generateCover,publishCover,forgetCover,setCoverPending,type CoverSong} from '@/lib/song-covers';
import {toMp3} from '@/lib/mp3';
import type {Controls,Meta} from '@/lib/jobs';
import type {Model} from '@/lib/studio/models';
import type {CoverResult,SongResult} from '@/lib/types';
import type {User} from '@/components/shell/session';

/** A song in the list. `local` holds audio not saved to the library yet. */
export type Item=Song&{local?:Blob;localCover?:Blob;saved:boolean};
/** A song being made: drives a progress row like the studio's job lanes. */
export type Making={id:string;title:string;status:string;began:number;running:number|null;progress:number|null;etaAt:number|null;queue:number|null;error?:string};
/** `controls` is YuE2-Turbo's temperature and guidance, for the songs it sings. */
export type Request={controls?:Controls}&(
 |{mode:'simple';idea:string;instrumental:boolean;model?:Model}
 |{mode:'custom';caption:string;lyrics:string;instrumental:boolean;model:Model;duration:number|null;meta?:Meta}
 /**
  * A YuE2 cover of an uploaded song: its tune in a new style. `audio` is the song as WAV;
  * empty lyrics mean the song's own words, which the engine transcribes. Playing (not
  * singing) the melody makes an instrumental.
  */
 |{mode:'cover';title:string;audio:Blob;style:string;lyrics:string;instrumental:boolean;harmony?:'keep'|'free'});
/** The caption and lyrics a song is sung from: written by ACE-Step 1.5's planner in simple mode, or the user's own. */
type Idea={caption:string;lyrics:string;meta?:Meta;model:Model;duration:number|null};
/**
 * What this browser keeps (lib/local) so a refresh loses nothing: a song being
 * made, at its step and with its Modal job's server ID once it has one, and a
 * finished song until it is in the library. Every step is a Modal job; one that
 * had no server ID yet (it had not started) is simply run again.
 */
type Kept=
 |{id:string;kind:'making';title:string;request:Request;began:number;step:'idea'|'song';server?:string;idea?:Idea}
 |{id:string;kind:'unsaved';item:Item};

const titleCase=(text:string)=>text.replace(/\b\w/g,c=>c.toUpperCase());
/** A working title from the idea or the first phrase of the caption; the user can rename it. */
export function titleFrom(text:string){
 const words=text.split(/[,.;:\n]/)[0].trim().split(/\s+/).filter(Boolean).slice(0,6).join(' ');
 return titleCase(words||'Untitled song').slice(0,60);
}
/**
 * Lyrics from ACE-Step 1.5's planner, as YuE2 takes them. The planner numbers and
 * capitalises its section tags ([Verse 1], [Instrumental]); YuE2's are lower-case
 * and unnumbered, alone on their lines with a blank line between sections. The
 * same rule as tidy_lyrics in the engine's writer.py.
 */
export function yue2Lyrics(text:string){
 const names:Record<string,string>={instrumental:'inst',prechorus:'pre-chorus',hook:'chorus'},out:string[]=[];
 for(const raw of text.replace(/\r/g,'').split('\n')){
  const line=raw.trim(),tag=/^\[\s*([A-Za-z -]+?)\s*\d*\s*\]$/.exec(line);
  if(tag){
   const name=tag[1].toLowerCase().replace(/ /g,'-');
   if(out.length&&out.at(-1)!=='')out.push('');
   out.push(`[${names[name]??name}]`);
  }else if(line)out.push(line);
  else if(out.length&&out.at(-1)!=='')out.push('');
 }
 return out.join('\n').trim();
}
async function decode(data:ArrayBuffer){return new OfflineAudioContext(2,1,48000).decodeAudioData(data);}
const keepLocally=(record:Kept)=>put('songs',record).catch(()=>{});

/** Who a shared song is by, from the signed-in user's Hugging Face profile. */
/** Who a shared song is by. Sharing lives in a Hugging Face account, so a Kiku account shares as the one connected to it. */
export const creatorOf=(user:User):Creator=>({handle:user.provider==='supabase'?user.hf||user.handle:user.handle,name:user.fullname,avatar:user.provider==='supabase'?undefined:user.avatar});

/**
 * The user's songs: what is in their library plus what this page made, and the
 * songs being made. Simple mode lets ACE-Step 1.5's planner write the caption
 * and lyrics first (its "sample" step), then the chosen model sings them; custom
 * mode sends the user's own; cover mode has YuE2 perform an uploaded song's tune.
 */
function useSongStore(user:User){
 const storage=user.storage,creator=useRef(creatorOf(user));creator.current=creatorOf(user);
 const [songs,setSongs]=useState<Item[]>([]),[making,setMaking]=useState<Making[]>([]);
 const [loading,setLoading]=useState(true),[needsStorage,setNeedsStorage]=useState(!storage),[error,setError]=useState('');
 const [painting,setPainting]=useState<Set<string>>(()=>new Set()),[sharing,setSharing]=useState<Set<string>>(()=>new Set());
 const urls=useRef(new Map<string,string>()),controllers=useRef(new Map<string,AbortController>());
 const paintControllers=useRef(new Map<string,AbortController>());
 // Songs whose current step has a server ID, and so can be picked up again later.
 const resumable=useRef(new Set<string>());
 const latest=useRef(songs),removed=useRef(new Set<string>());latest.current=songs;
 const storageAllowed=useRef(storage);storageAllowed.current=storage;
 const reload=useCallback(async()=>{
  setLoading(true);
  try{const saved=await listSongs();setSongs(list=>[...list.filter(s=>!s.saved),...saved.map(s=>({...s,saved:true}))]);}
  catch(e){setError((e as Error).message);}finally{setLoading(false);}
 },[]);
 useEffect(()=>{void reload();},[reload,storage]);
 useEffect(()=>{setNeedsStorage(!storage);},[storage]);
 // Leaving the page is not stopping: songs on Modal carry on and are picked up on return. A song still
 // starting has nothing to pick up yet, so it is left to run (React's dev double mount relies on this too).
 useEffect(()=>()=>{controllers.current.forEach((c,id)=>{if(resumable.current.has(id))c.abort(LEAVING);});paintControllers.current.forEach(c=>c.abort(LEAVING));urls.current.forEach(u=>URL.revokeObjectURL(u));},[]);

 const audioUrl=useCallback(async(item:Item)=>{
  const known=urls.current.get(item.id);if(known)return known;
  const blob=item.local??await songAudio(item);if(!blob)throw new Error('This song’s audio is missing.');
  const url=URL.createObjectURL(blob);urls.current.set(item.id,url);return url;
 },[]);

 /** Save to the library; without permission, or offline, the song stays here and in this browser, marked unsaved. */
 const keep=useCallback(async(item:Item)=>{
  if(!item.local||!storageAllowed.current)return false;
  try{
   await saveSong(item,item.local,item.localCover);setSongs(list=>list.map(s=>s.id===item.id?{...s,saved:true}:s));
   void forget('songs',item.id).catch(()=>{});return true;
  }catch(e){if(e instanceof NeedsStorage)setNeedsStorage(true);else setError('Saved here, but not to your library: '+(e as Error).message);}
  return false;
 },[]);
 const saveUnsaved=useCallback(async()=>{for(const item of songs.filter(s=>!s.saved))await keep(item);},[keep,songs]);

 /** Make a song, or carry on making one from where a refreshed page left it. */
 const make=useCallback((id:string,title:string,request:Request,began:number,from?:Extract<Kept,{kind:'making'}>)=>{
  const controller=new AbortController();controllers.current.set(id,controller);
  setMaking(list=>[{id,title,status:from?'Picking up where this left off…':'Starting…',began,running:null,progress:null,etaAt:null,queue:null},...list.filter(m=>m.id!==id)]);
  const update=(patch:Partial<Making>)=>setMaking(list=>list.map(m=>m.id===id?{...m,...patch}:m));
  const status=(text:string)=>update({status:text});
  const progress=(p:Progress)=>setMaking(list=>list.map(m=>m.id!==id?m:{...m,progress:p.fraction,queue:p.queue,
   etaAt:p.eta===null?m.etaAt:Date.now()+p.eta*1000,running:m.running??(p.running?Date.now():null)}));
  const record:Extract<Kept,{kind:'making'}>=from??{id,kind:'making',title,request,began,step:request.mode==='simple'?'idea':'song'};
  const remember=(patch:Partial<typeof record>)=>{Object.assign(record,patch);void keepLocally(record);};
  remember({});
  if(record.server)resumable.current.add(id);
  const call={signal:controller.signal,status,progress,job:(server:string)=>{remember({server});resumable.current.add(id);}};
  let artwork:ReturnType<typeof generateCover>|undefined;
  let readyCover:Awaited<ReturnType<typeof generateCover>>|undefined;
  const startArtwork=(song:CoverSong)=>{
   setPainting(set=>new Set(set).add(id));setCoverPending(id,true);
   const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(600000)]);
   artwork=generateCover(song,signal).then(cover=>{
    readyCover=cover;
    if(!controller.signal.aborted&&!removed.current.has(id))publishCover(id,cover.blob);
    return cover;
   });
   // Handle rejection immediately: an optional cover can fail long before the song finishes.
   void artwork.catch(()=>{}).finally(()=>{
    setCoverPending(id,false);setPainting(set=>{const next=new Set(set);next.delete(id);return next;});
   });
  };
  (async()=>{
   let idea:Idea,instrumental:boolean,result:SongResult|CoverResult;
   if(request.mode==='cover'){
    // The tune and, unless lyrics were given, the words come from the uploaded song.
    idea={caption:request.style,lyrics:'',model:'yue2',duration:null};instrumental=request.instrumental;
    const form=new FormData();form.append('audio',new File([request.audio],'song.wav',{type:'audio/wav'}));
    const fields={style:request.style,lyrics:instrumental?'':request.lyrics,voice:instrumental?'play':'sing',harmony:request.harmony??'keep',model:'yue2',seed:'-1',
     temperature:String(request.controls?.temperature??1),cfg:String(request.controls?.cfg??1)};
    for(const [key,value] of Object.entries(fields))form.append(key,value);
    const cover=record.server?await resumeJob<CoverResult>(record.server,call):await runJob<CoverResult>('cover',form,call);
    idea.lyrics=instrumental?'':(cover.lyrics||request.lyrics).trim();result=cover;
   }else{
    if(record.step==='idea'&&request.mode==='simple'){
     status('Writing the lyrics and style…');
     const sample=record.server?await resumeJob<{caption:string;lyrics:string;meta:Meta}>(record.server,call)
      :await runJob<{caption:string;lyrics:string;meta:Meta}>('sample',{query:request.idea,instrumental:String(request.instrumental)},call);
     const model=request.model??'yue2';
     idea={caption:sample.caption,lyrics:request.instrumental?'':model==='yue2'?yue2Lyrics(sample.lyrics):sample.lyrics,meta:sample.meta,model,duration:sample.meta.duration??null};
     remember({step:'song',server:undefined,idea});resumable.current.delete(id);
     // The sung part starts its own clock: writing the idea is a separate GPU call.
     setMaking(list=>list.map(m=>m.id===id?{...m,running:null,progress:null,etaAt:null}:m));
    }else idea=record.idea??(request.mode==='custom'
     ?{caption:request.caption,lyrics:request.instrumental?'':request.lyrics,meta:request.meta,model:request.model,duration:request.duration}
     :{caption:request.idea,lyrics:'',model:request.model??'yue2',duration:null});
    const {caption,lyrics,meta,model,duration}=idea;
    instrumental=request.instrumental||!lyrics.trim();
    const rendering=record.server?resumeJob<SongResult>(record.server,call):instrumental
     ?runJob<SongResult>('instrumental',{style:caption,lyrics:'',duration:Math.min(240,Math.max(10,duration??60)),model,abc:'',seed:-1,...request.controls},call)
     :runJob<SongResult>('song',{style:caption,lyrics,cot:'full',model,abc:'',seed:-1,duration:duration??-1,meta:JSON.stringify(meta||{}),...request.controls},call);
    startArtwork({title,caption,lyrics,meta,idea:request.mode==='simple'?request.idea:undefined});
    result=await rendering;
   }
   const {caption,lyrics,meta,model}=idea;
   if(!result.audio)throw new Error('The engine did not return the song.');
   // Uploaded covers need the source's transcribed lyrics, which arrive with the audio result.
   if(!artwork)startArtwork({title,caption,lyrics,meta});
   status('Preparing your song…');
   const buffer=await decode(await fetchResult(result.audio,controller.signal));
   const mp3=await toMp3(buffer);
   controller.signal.throwIfAborted();
   const item:Item={id,title,caption,lyrics,instrumental,model,seed:('seed' in result?result.seed:undefined)??result.report?.seed,duration:buffer.duration,
    createdAt:new Date().toISOString(),meta,idea:request.mode==='simple'?request.idea:undefined,local:mp3,saved:false,
    ...(readyCover?{cover:readyCover.metadata,localCover:readyCover.blob}:{})};
   // Kept in this browser until the library has it.
   await keepLocally({id,kind:'unsaved',item});
   if(controller.signal.aborted){await forget('songs',id).catch(()=>{});controller.signal.throwIfAborted();}
   setSongs(list=>[item,...list]);setMaking(list=>list.filter(m=>m.id!==id));
   const saved=await keep(item);
   if(controller.signal.aborted){if(saved&&removed.current.has(id))await deleteSong(item);return;}
   const cover=await artwork?.catch(()=>null);if(!cover||controller.signal.aborted||item.cover===cover.metadata)return;
   const current=latest.current.find(s=>s.id===id);if(!current||removed.current.has(id))return;
   publishCover(id,cover.blob);
   const withCover={...current,cover:cover.metadata,localCover:cover.blob};
   setSongs(list=>list.map(s=>s.id===id?{...s,cover:cover.metadata,localCover:cover.blob}:s));
   // Audio is already available and saved independently of the optional artwork.
   try{if(saved||current.saved)await saveSongCover(withCover,cover.blob);else if(storageAllowed.current)await keep(withCover);else void keepLocally({id,kind:'unsaved',item:withCover});}catch{}
  })().catch(e=>{
   if(controller.signal.reason===LEAVING)return;
   const aborted=controller.signal.aborted;
   controller.abort();forgetCover(id);
   void forget('songs',id).catch(()=>{});
   if(aborted){setMaking(list=>list.filter(m=>m.id!==id));return;}
   if(e instanceof SignedOut)setError('Your sign-in expired. Sign in again to keep making songs.');
   update({error:(e as Error).message||'That song could not be made.'});
  }).finally(()=>{controllers.current.delete(id);resumable.current.delete(id);});
 },[keep]);
 const create=useCallback((request:Request)=>{
  setError('');
  make(newId(),request.mode==='cover'?request.title:titleFrom(request.mode==='simple'?request.idea:request.caption),request,Date.now());
 },[make]);
 // Pick up what a refreshed page was making, and show finished songs the library does not have yet.
 useEffect(()=>{
  let active=true;
  void all<Kept>('songs').then(records=>{
   if(!active)return;
   for(const record of records){
    // A song started since this page opened (the home page hands one over on load) is already running.
    if(controllers.current.has(record.id))continue;
    if(record.kind==='making')make(record.id,record.title,record.request,record.began,record);
    else{
     if(record.item.localCover)publishCover(record.id,record.item.localCover);
     setSongs(list=>list.some(s=>s.id===record.id)?list:[{...record.item,saved:false},...list]);void keep(record.item);
    }
   }
  }).catch(()=>{});
  return()=>{active=false;};
 },[make,keep]);
 /** Cover art on request: songs made before covers existed, or a new take on one. */
 const paint=useCallback(async(item:Item)=>{
  if(paintControllers.current.has(item.id)||controllers.current.has(item.id)||removed.current.has(item.id))return;
  const controller=new AbortController();paintControllers.current.set(item.id,controller);
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(600000)]);
  setPainting(set=>new Set(set).add(item.id));setCoverPending(item.id,true);
  try{
   const cover=await generateCover(item,signal);
   if(removed.current.has(item.id))return;
   publishCover(item.id,cover.blob);
   setSongs(list=>list.map(s=>s.id===item.id?{...s,cover:cover.metadata,localCover:cover.blob}:s));
   const withCover={...item,cover:cover.metadata,localCover:cover.blob};
   if(item.saved)await saveSongCover(withCover,cover.blob);else if(storageAllowed.current)await keep(withCover);else await keepLocally({id:item.id,kind:'unsaved',item:withCover});
  }catch(e){if(!controller.signal.aborted)setError(e instanceof NeedsStorage?'The cover is shown here, but saving it needs permission.'
   :e instanceof NeedsHuggingFace?'Cover art is still painted on Hugging Face. Connect a Hugging Face account to add it.':'The cover art could not be made: '+(e as Error).message);}
  finally{paintControllers.current.delete(item.id);setCoverPending(item.id,false);setPainting(set=>{const next=new Set(set);next.delete(item.id);return next;});}
 },[keep]);
 const cancel=useCallback((id:string)=>{controllers.current.get(id)?.abort();forgetCover(id);setMaking(list=>list.filter(m=>m.id!==id));void forget('songs',id).catch(()=>{});},[]);
 const dismiss=useCallback((id:string)=>setMaking(list=>list.filter(m=>m.id!==id)),[]);
 const remove=useCallback(async(item:Item)=>{
  removed.current.add(item.id);
  controllers.current.get(item.id)?.abort();
  paintControllers.current.get(item.id)?.abort();
  try{
   if(item.public)await unpublishSong(item,creator.current);
   if(item.saved)await deleteSong(item);forgetCover(item.id);setSongs(list=>list.filter(s=>s.id!==item.id));void forget('songs',item.id).catch(()=>{});
  }catch(e){setError((e as Error).message);}
 },[]);
 const rename=useCallback(async(item:Item,title:string)=>{
  const next=title.trim().slice(0,80);if(!next||next===item.title)return;
  setSongs(list=>list.map(s=>s.id===item.id?{...s,title:next}:s));
  try{
   if(item.saved)await renameSong(item,next);else void keepLocally({id:item.id,kind:'unsaved',item:{...item,title:next}});
   if(item.public)await updateShared({...item,title:next},creator.current);
  }catch(e){setError((e as Error).message);}
 },[]);
 /**
  * Share a song on Explore, or make it private again. Only songs in the library can
  * be shared, so the library can remember which ones are.
  */
 const share=useCallback(async(item:Item,on:boolean)=>{
  if(!item.saved||sharing.has(item.id))return;
  setSharing(set=>new Set(set).add(item.id));setError('');
  try{
   if(on){
    const audio=item.local??await songAudio(item);if(!audio)throw new Error('This song’s audio is missing.');
    const cover=item.cover?item.localCover??cachedCover(item.id)??await songCover(item.id):null;
    await publishSong(item,audio,cover,creator.current);
   }else await unpublishSong(item,creator.current);
   setSongs(list=>list.map(s=>s.id===item.id?{...s,public:on||undefined}:s));
   await markSongPublic(item,on);
  }catch(e){setError(e instanceof NeedsStorage?'Sharing needs permission to save to your Hugging Face account.'
   :e instanceof NeedsHuggingFace?'Sharing on Explore still goes through Hugging Face. Connect a Hugging Face account to share.'
   :(on?'The song could not be shared: ':'The song could not be made private: ')+(e as Error).message);}
  finally{setSharing(set=>{const next=new Set(set);next.delete(item.id);return next;});}
 },[sharing]);
 return {songs,making,loading,needsStorage,error,setError,create,cancel,dismiss,remove,rename,audioUrl,reload,saveUnsaved,paint,painting,share,sharing};
}

const SongsContext=createContext<ReturnType<typeof useSongStore>|null>(null);
function SignedSongsProvider({user,children}:{user:User;children:ReactNode}){
 const songs=useSongStore(user);return <SongsContext.Provider value={songs}>{children}</SongsContext.Provider>;
}
/** Jobs and object URLs belong to the shared layout, so navigation doesn't interrupt them. */
export function SongsProvider({user,children}:{user:User|null;children:ReactNode}){
 return user?<SignedSongsProvider key={user.id} user={user}>{children}</SignedSongsProvider>:children;
}
export function useSongs(){
 const songs=useContext(SongsContext);if(!songs)throw new Error('useSongs needs a signed-in SongsProvider.');return songs;
}
