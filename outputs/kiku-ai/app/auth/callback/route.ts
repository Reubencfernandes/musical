import {cookies} from 'next/headers';
import {NextResponse} from 'next/server';
import {appOrigin,clientId,FLOW_COOKIE,KIKU_SESSION,seal,unseal,cookieOptions,returnPath,session,writeSession,type OAuthFlow} from '@/lib/auth';
import {exchangeCode,profile} from '@/lib/supabase';
export const runtime='nodejs';
/**
 * End the popup sign-in.
 *
 * The embedded page cannot be navigated from here, so the popup tells every
 * same-origin tab what happened over a BroadcastChannel and closes itself. If
 * the browser refuses to close a scripted window the user still sees the state.
 */
function closePopup(ok:boolean){
 const body='<!doctype html><html lang="en"><head><meta charset="utf-8"><title>'
  +(ok?'Signed in':'Sign-in failed')+'</title><style>body{margin:0;display:grid;place-items:center;'
  +'height:100vh;font:15px Arial,sans-serif;background:#101010;color:#f5f4f2}</style></head><body><p>'
  +(ok?'Signed in. You can close this window.':'Sign-in did not complete. Close this window and try again.')
  +'</p><script>try{new BroadcastChannel("kiku-auth").postMessage('+(ok?'"signed-in"':'"failed"')
  +');}catch(e){}window.close();<\/script></body></html>';
 return new Response(body,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}});
}
export async function GET(req:Request){
 const jar=await cookies(),params=new URL(req.url).searchParams;
 const flow=unseal<OAuthFlow>(jar.get(FLOW_COOKIE)?.value);
 jar.set(FLOW_COOKIE,'',cookieOptions(0));
 const back=returnPath(flow?.next||null);
 const failure=()=>flow?.popup?closePopup(false):NextResponse.redirect(appOrigin()+back+'?signIn=retry',{headers:{'Cache-Control':'no-store'}});
 const done=()=>flow?.popup?closePopup(true):NextResponse.redirect(appOrigin()+back,{headers:{'Cache-Control':'no-store'}});
 if(!flow||flow.expires<Date.now()||!params.get('code')||params.has('error'))return failure();
 if(flow.kind==='supabase'){
  // A Kiku account, from Google, Apple or an emailed link. Supabase sends no state of ours
  // back; the code is only worth anything with the verifier this browser kept in the flow.
  const tokens=await exchangeCode(params.get('code')!,flow.verifier);
  if(!tokens)return failure();
  // Signing in again as the same account keeps the Hugging Face account connected to it.
  const before=await session(),user=profile(tokens.user);
  try{
   writeSession(jar,{provider:'supabase',token:tokens.token,refresh:tokens.refresh,expires:tokens.expires,until:Date.now()+KIKU_SESSION*1000,
    storage:true,user,hf:before?.provider==='supabase'&&before.user.id===user.id?before.hf:undefined},KIKU_SESSION);
  }catch{return failure();}
  return done();
 }
 if(params.get('state')!==flow.state)return failure();
 try{
  const response=await fetch('https://huggingface.co/oauth/token',{method:'POST',body:new URLSearchParams({client_id:clientId(),grant_type:'authorization_code',code:params.get('code')!,redirect_uri:appOrigin()+'/auth/callback',code_verifier:flow.verifier}),cache:'no-store',signal:AbortSignal.timeout(20000)});
  if(!response.ok)return failure();
  const tokens=await response.json();
  if(typeof tokens.access_token!=='string'||!Number.isFinite(tokens.expires_in)||tokens.expires_in<=0)return failure();
  const info=await fetch('https://huggingface.co/oauth/userinfo',{headers:{Authorization:'Bearer '+tokens.access_token},cache:'no-store',signal:AbortSignal.timeout(15000)});
  if(!info.ok)return failure();
  const user=await info.json();if(typeof user.sub!=='string')return failure();
  const age=Math.min(tokens.expires_in,28800);
  const granted=typeof tokens.scope==='string'?tokens.scope.split(/\s+/):[];
  const handle=typeof user.preferred_username==='string'?user.preferred_username.slice(0,100):undefined;
  const storage=granted.includes('write-repos')||!!flow.storage&&!granted.length;
  // Connecting Hugging Face to the Kiku account that is signed in: the account stays, and gains
  // the token the ZeroGPU engines need. Without a handle there is nothing to address, so fail.
  const current=flow.link?await session():null;
  if(current?.provider==='supabase'){
   if(!handle)return failure();
   writeSession(jar,{...current,hf:{token:tokens.access_token,expires:Date.now()+age*1000,handle,storage}},Math.max(60,Math.round(((current.until??0)-Date.now())/1000)));
   return done();
  }
  // Only Hugging Face's own image hosts, so the page never loads a picture from elsewhere.
  const avatar=typeof user.picture==='string'&&/^https:\/\/(cdn-avatars\.huggingface\.co|huggingface\.co)\//.test(user.picture)&&user.picture.length<500?user.picture:undefined;
  writeSession(jar,{token:tokens.access_token,expires:Date.now()+age*1000,storage,
   user:{id:user.sub,name:String(user.preferred_username||user.name||'Musician').slice(0,100),handle,avatar,
   fullname:typeof user.name==='string'&&user.name.trim()?user.name.trim().slice(0,100):undefined}},age);
  return done();
 }catch{return failure();}
}
