'use client';
import Link from 'next/link';
import {useCallback,useEffect,useState} from 'react';
import {CloudUpload,FileMusic,SlidersHorizontal,Trash2,Check,X,AudioLines,Search,ArrowDownWideNarrow} from 'lucide-react';
import {SongRow} from '@/components/songs/SongList';
import {useSongs} from '@/components/songs/useSongs';
import {SongSkeletons} from '@/components/Skeleton';
import {type SavedProject,type SavedScore,LIBRARY,allowSaving,deleteProject,deleteScore,listProjects,listScores} from '@/lib/library';
import type {User} from '@/components/shell/session';
import RequireSession from '@/components/shell/RequireSession';

export function LibraryScreen({initialTab='songs'}:{initialTab?:Tab}){return <RequireSession page="library">{user=><Library key={initialTab} user={user} initialTab={initialTab}/>}</RequireSession>;}

const TABS=['songs','projects','scores'] as const;
type Tab=typeof TABS[number];
const when=(iso:string)=>new Date(iso).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});
const clock=(s:number)=>`${Math.floor(s/60)}:${String(Math.floor(s%60)).padStart(2,'0')}`;

/** A row with a two-step delete, so nothing goes with one stray click. */
function Row({icon,title,detail,href,remove}:{icon:React.ReactNode;title:string;detail:string;href:string;remove:()=>void}){
 const [confirming,setConfirming]=useState(false);
 return <li className="lib-row"><a href={href} className="lib-open"><span className="lib-icon">{icon}</span><span><strong>{title}</strong><small>{detail}</small></span></a>
  <div className="song-actions">{confirming?<><span className="confirm-text">Delete?</span><button onClick={()=>{setConfirming(false);remove();}} aria-label="Delete for good"><Check size={15}/></button><button onClick={()=>setConfirming(false)} aria-label="Keep it"><X size={15}/></button></>
   :<button onClick={()=>setConfirming(true)} aria-label={`Delete ${title}`} title="Delete"><Trash2 size={15}/></button>}</div></li>;
}

export default function Library({user,initialTab='songs'}:{user:User;initialTab?:Tab}){
 const [tab,setTab]=useState<Tab>(initialTab);
 const [query,setQuery]=useState(''),[order,setOrder]=useState('recent');
 const songs=useSongs();
 const [projects,setProjects]=useState<SavedProject[]|null>(null),[scores,setScores]=useState<SavedScore[]|null>(null),[error,setError]=useState('');
 const load=useCallback(()=>{
  listProjects().then(setProjects).catch(e=>{setProjects([]);setError((e as Error).message);});
  listScores().then(setScores).catch(e=>{setScores([]);setError((e as Error).message);});
 },[]);
 useEffect(()=>{load();},[load,user.storage]);
 const counts={songs:songs.loading&&!songs.songs.length?null:songs.songs.length,projects:projects?.length,scores:scores?.length};
 const needle=query.trim().toLowerCase();
 function visible<T extends {createdAt:string;updatedAt?:string}>(items:T[],title:(item:T)=>string,extra?:(item:T)=>string){
  return items.filter(item=>!needle||[title(item),extra?.(item)].join(' ').toLowerCase().includes(needle))
   .sort((a,b)=>order==='name'?title(a).localeCompare(title(b),undefined,{numeric:true,sensitivity:'base'}):
    (order==='oldest'?1:-1)*(a.updatedAt??a.createdAt).localeCompare(b.updatedAt??b.createdAt));
 }
 const tracks=visible(songs.songs,s=>s.title,s=>s.caption),mixes=visible(projects??[],p=>p.name),sheets=visible(scores??[],s=>s.title);
 const noMatches=!!needle&&!!counts[tab]&&{songs:tracks,projects:mixes,scores:sheets}[tab].length===0;
 function changeTab(t:Tab){if(t!==tab){setTab(t);setQuery('');}}
 function tabKey(e:React.KeyboardEvent<HTMLDivElement>){
  const index=TABS.indexOf(tab),next=e.key==='ArrowRight'?(index+1)%3:e.key==='ArrowLeft'?(index+2)%3:e.key==='Home'?0:e.key==='End'?2:null;
  if(next===null)return;
  e.preventDefault();changeTab(TABS[next]);e.currentTarget.querySelectorAll('button')[next].focus();
 }
 return <div className="library">
  <header className="lib-head"><div><h1>Your library</h1>
   <p>{user.storage?<a href={`https://huggingface.co/datasets/${user.handle}/${LIBRARY}`} target="_blank" rel="noopener noreferrer"><CloudUpload size={15}/> Private storage on Hugging Face ↗</a>:'Songs, projects and scores'}</p></div></header>
  {!user.storage&&<div className="storage-banner"><CloudUpload size={18}/><div><strong>Turn on saving</strong><span>Kiku AI creates a private dataset in your account and keeps everything you make there.</span></div>
   <button onClick={()=>allowSaving('/library')}>Allow saving</button></div>}
  <div className="lib-tools">
   <div className="lib-tabs" role="tablist" aria-label="Library" onKeyDown={tabKey}>{TABS.map(t=><button key={t} id={'tab-'+t} role="tab" aria-controls="lib-panel" tabIndex={tab===t?0:-1} aria-selected={tab===t} className={tab===t?'on':''} onClick={()=>changeTab(t)}>
    {t==='songs'?'Songs':t==='projects'?'Projects':'Scores'}<em>{counts[t]??'…'}</em></button>)}</div>
   <label className="gen-search"><Search size={16}/><input type="search" aria-label={'Search '+tab} placeholder={'Search '+tab} value={query} onChange={e=>setQuery(e.target.value)}/></label>
   <label className="lib-sort"><ArrowDownWideNarrow size={16}/><select aria-label="Sort library" value={order} onChange={e=>setOrder(e.target.value)}>
    <option value="recent">Newest</option><option value="oldest">Oldest</option><option value="name">A to Z</option>
   </select></label>
  </div>
  <section id="lib-panel" role="tabpanel" aria-labelledby={'tab-'+tab}>
  {(error||songs.error)&&<p className="gen-error" role="alert">{error||songs.error}</p>}
  {noMatches&&<div className="collection-empty" role="status"><Search size={28}/><h3>No matching {tab}</h3><button onClick={()=>setQuery('')}>Clear search</button></div>}
  {tab==='songs'&&(songs.loading&&!songs.songs.length?<SongSkeletons label="Loading your songs…"/>
   :songs.songs.length?<ul className="song-list m-0 flex list-none flex-col gap-[2px] p-0">{tracks.map(s=><SongRow key={s.id} item={s} audioUrl={songs.audioUrl} remove={i=>void songs.remove(i)} rename={(i,t)=>void songs.rename(i,t)} paint={i=>void songs.paint(i)} painting={songs.painting.has(s.id)}
   share={(i,on)=>void songs.share(i,on)} sharing={songs.sharing.has(s.id)} owner={user.handle}/>)}
   </ul>:!songs.error&&<div className="collection-empty"><AudioLines size={32}/><h3>No songs yet</h3><Link href="/generate">Generate a song</Link></div>)}
  {tab==='projects'&&(projects===null?<SongSkeletons view="items" label="Loading studio projects…"/>
   :projects.length?<ul className="lib-list m-0 flex list-none flex-col gap-[2px] p-0">{mixes.map(p=><Row key={p.id} icon={<SlidersHorizontal size={17}/>} title={p.name} href={`/studio?project=${encodeURIComponent(p.id)}`}
    detail={`${p.tracks} track${p.tracks===1?'':'s'} · ${clock(p.duration)} · saved ${when(p.updatedAt)}`}
    remove={()=>void deleteProject(p).then(()=>setProjects(list=>list?.filter(x=>x.id!==p.id)??null)).catch(e=>setError((e as Error).message))}/>)}</ul>
   :!error&&<div className="collection-empty"><SlidersHorizontal size={32}/><h3>No saved projects</h3><a href="/studio">Open Studio</a></div>)}
  {tab==='scores'&&(scores===null?<SongSkeletons view="items" label="Loading scores…"/>
   :scores.length?<ul className="lib-list m-0 flex list-none flex-col gap-[2px] p-0">{sheets.map(s=><Row key={s.id} icon={<FileMusic size={17}/>} title={s.title} href={`/score?saved=${encodeURIComponent(s.id)}`}
    detail={`${clock(s.duration)} · ${when(s.createdAt)}`}
    remove={()=>void deleteScore(s).then(()=>setScores(list=>list?.filter(x=>x.id!==s.id)??null)).catch(e=>setError((e as Error).message))}/>)}</ul>
   :!error&&<div className="collection-empty"><FileMusic size={32}/><h3>No saved scores</h3><a href="/score">Transcribe a recording</a></div>)}
  </section>
 </div>;
}
