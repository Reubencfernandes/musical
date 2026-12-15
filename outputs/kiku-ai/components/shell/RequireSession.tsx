'use client';
import SignIn from '@/components/SignIn';
import Logo from '@/components/Logo';
import {useSession,type User} from './session';

/** This gate is presentation only; every private API still authorizes its requests on the server. */
const INTRO={
 generate:{title:'Generate a song',blurb:'Start with an idea, write your own lyrics, or give a recording a new sound.'},
 library:{title:'Your library',blurb:'Play your songs, reopen a studio project, or pick up where you left off on a score.'},
 studio:{title:'Open the studio',blurb:'Record a take, layer instruments, and turn a mix into editable sheet music.'},
};

export default function RequireSession({page,children}:{page:keyof typeof INTRO;children:(user:User)=>React.ReactNode}){
 const {user}=useSession();
 return user?children(user):<div className={'hub-gate gate-'+page}>
  {page==='studio'&&<Logo className="studio-logo" documentNavigation/>}
  <SignIn {...INTRO[page]}/>
 </div>;
}
