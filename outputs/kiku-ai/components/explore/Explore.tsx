'use client';
import {useRef,useState} from 'react';
import {Search,X} from 'lucide-react';
import PromptBox from '@/components/home/PromptBox';
import PublicSongs,{usePublicSongs} from './PublicSongs';
import type {User} from '@/components/shell/session';
import {useSession} from '@/components/shell/session';

export function ExploreScreen(){const {user}=useSession();return <Explore user={user}/>;}

/** The front page: describe a song, or listen to what everyone has shared. Open to visitors who are not signed in. */
export default function Explore({user}:{user:User|null}){
 const shared=usePublicSongs(),[query,setQuery]=useState(''),search=useRef<HTMLInputElement>(null);
 return <div className="home explore">
  <section className="home-hero">
   <h1>Create a song</h1>
   <PromptBox user={user}/>
  </section>
  <section className="explore-songs" aria-labelledby="community-title">
   <header><h2 id="community-title">Community songs</h2>
    <div className="gen-search"><Search size={16}/><input ref={search} value={query} onChange={e=>setQuery(e.target.value)}
     onKeyDown={e=>{if(e.key==='Escape')setQuery('');}} placeholder="Search songs, styles or creators" aria-label="Search shared songs"/>
     {query&&<button aria-label="Clear search" onClick={()=>{setQuery('');search.current?.focus();}}><X size={16}/></button>}
    </div>
   </header>
   <PublicSongs {...shared} query={query}/>
  </section>
 </div>;
}
