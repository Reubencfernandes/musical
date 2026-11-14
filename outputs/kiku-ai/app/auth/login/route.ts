import {cookies} from 'next/headers';
import {NextResponse} from 'next/server';
import {appOrigin,clientId,FLOW_COOKIE,SCOPES,seal,createFlow,challenge,cookieOptions,returnPath,session} from '@/lib/auth';
import {providers,providerUrl} from '@/lib/supabase';
export const runtime='nodejs';
export async function GET(req:Request){
 // Hugging Face sends X-Frame-Options on its OAuth page and the Spaces iframe
 // has no allow-top-navigation, so an embedded app must sign in through a
 // popup. The flag rides in the sealed cookie and closes that window at the end.
 // Google and Apple refuse to show their pages in a frame too, and take the same road.
 const params=new URL(req.url).searchParams,jar=await cookies();
 const popup=params.get('popup')==='1',next=returnPath(params.get('next')),provider=params.get('provider');
 if(provider==='google'||provider==='apple'){
  // A Kiku account: Supabase runs the provider's sign-in and returns here with a one-time code.
  if(!(await providers())[provider])return NextResponse.redirect(appOrigin()+next+'?signIn=retry',{headers:{'Cache-Control':'no-store'}});
  const flow=createFlow(popup,next,false,{kind:'supabase'});
  jar.set(FLOW_COOKIE,seal(flow),cookieOptions(600));
  return NextResponse.redirect(providerUrl(provider,appOrigin()+'/auth/callback',challenge(flow.verifier)),{headers:{'Cache-Control':'no-store'}});
 }
 // Sign-in always asks to save to the user's own Hugging Face account, so one
 // consent covers the library: asking separately came back with every new session.
 // With a Kiku account already signed in, this connects Hugging Face to it instead of replacing it.
 const flow=createFlow(popup,next,true,{link:(await session())?.provider==='supabase'});
 jar.set(FLOW_COOKIE,seal(flow),cookieOptions(600));
 const url=new URL('https://huggingface.co/oauth/authorize');
 url.search=new URLSearchParams({client_id:clientId(),redirect_uri:appOrigin()+'/auth/callback',response_type:'code',scope:flow.storage?SCOPES.storage:SCOPES.base,state:flow.state,code_challenge:challenge(flow.verifier),code_challenge_method:'S256'}).toString();
 return NextResponse.redirect(url,{headers:{'Cache-Control':'no-store'}});
}
