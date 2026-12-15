'use client';
import {useEffect,useRef,useState} from 'react';
import {AudioLines,Dices} from 'lucide-react';
import {useRouter} from 'next/navigation';
import {HANDOFF} from '@/lib/song-handoff';
import {startSignIn} from '@/lib/sign-in';
import type {User} from '@/components/shell/session';

export const IDEAS=[
 'Dreamy indie pop about missing the last train, with chiming guitars and a soaring chorus.',
 'Mellow jazz for a rainy Sunday, with brushed drums, warm piano and upright bass.',
 'A midnight drive through neon streets, with pulsing synths and a slow disco beat.',
 'Sunlit acoustic folk about a childhood summer, with fingerpicked guitar and soft strings.',
 'A gritty hip-hop beat with dusty vinyl crackle, deep bass and a looping horn riff.',
];

/**
 * Describe a song and go to Generate, which starts it. Signed-out visitors are
 * asked to sign in first; the idea waits in session storage (never in a URL)
 * and Generate picks it up once they are back.
 */
export default function PromptBox({user}:{user:User|null}){
 const [idea,setIdea]=useState(''),[instrumental,setInstrumental]=useState(false),waiting=useRef(false),router=useRouter();
 const field=useRef<HTMLTextAreaElement>(null);
 const [error,setError]=useState('');
 function inspire(){
  const suggestions=IDEAS.filter(example=>example!==idea);
  setIdea(suggestions[Math.floor(Math.random()*suggestions.length)]);
  setError('');field.current?.focus();
 }
 // Signing in through a popup (the Space embedded on huggingface.co) stays on this page; carry on once it is done.
 useEffect(()=>{if(user&&waiting.current){waiting.current=false;router.push('/generate');}},[user,router]);
 function start(event:React.FormEvent){
  event.preventDefault();
  if(!idea.trim()){setError('Describe a song or try “Inspire me”.');field.current?.focus();return;}
  try{sessionStorage.setItem(HANDOFF,JSON.stringify({idea:idea.trim(),instrumental}));}
  catch{setError('Allow site storage to carry your idea into Generate.');return;}
  if(user)router.push('/generate');else{waiting.current=true;startSignIn('/generate');}
 }
 return <form className="home-prompt" onSubmit={start}>
  <textarea ref={field} value={idea} onChange={e=>{setIdea(e.target.value);setError('');}} rows={3} maxLength={500} aria-label="Describe the song you want to make"
   placeholder="Describe a mood, style, or story…" onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();e.currentTarget.form?.requestSubmit();}}}/>
  {error&&<p role="alert">{error}</p>}
  <div>
   {!idea.trim()||IDEAS.includes(idea)
    ?<button type="button" className="prompt-inspire" onClick={inspire} aria-label="Inspire me" title="Try a song idea"><Dices size={17}/><span>Inspire me</span></button>
    :<span className="prompt-count">{idea.length}/500</span>}
   <label className="gen-switch"><input type="checkbox" checked={instrumental} onChange={e=>setInstrumental(e.target.checked)}/><span>Instrumental</span></label>
   <button type="submit" className="gen-create"><AudioLines size={18}/> Create</button>
  </div>
 </form>;
}
