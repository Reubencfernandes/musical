'use client';
import dynamic from 'next/dynamic';
import RequireSession from '@/components/shell/RequireSession';
import {useSession} from '@/components/shell/session';

// The studio is Web Audio from top to bottom, so it never renders on the server.
const Studio=dynamic(()=>import('@/components/studio/Studio'),{ssr:false,
 loading:()=><div className="auth-loading"><span className="spinner"/></div>});

export default function StudioScreen({open}:{open:{project?:string;song?:string;draft?:string}}){
 const {ready,signOut}=useSession();
 if(!ready)return <div className="auth-loading"><span className="spinner"/></div>;
 return <RequireSession page="studio">{user=><Studio key={[open.project,open.song,open.draft].join('|')} user={user} signOut={()=>void signOut()} open={open}/>}</RequireSession>;
}
