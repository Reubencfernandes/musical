import {freshSession,linkedHf} from '@/lib/auth';
import {supabase} from '@/lib/supabase';
export const runtime='nodejs';

/**
 * Hand the signed-in user's own token to the page, which then talks to the
 * services itself so each user's requests come from their own connection.
 * Only this app's own pages may ask: other sites never get a same-origin fetch.
 *
 * Plain: the Hugging Face token, for the engines on the user's ZeroGPU
 * allowance and a Hugging Face account's library. A Kiku account has one only
 * once Hugging Face is connected to it.
 * `?for=library`: a Kiku account's Supabase access token, with where the
 * library is kept. Storage policies limit it to that user's own folder.
 */
export async function GET(req:Request){
 if(req.headers.get('sec-fetch-site')!=='same-origin')return Response.json({error:'Please use Kiku AI.'},{status:403});
 const current=await freshSession(),headers={'Cache-Control':'no-store, private'};
 if(!current)return Response.json({error:'Sign in to continue.',signIn:true},{status:401});
 if(new URL(req.url).searchParams.get('for')==='library'){
  const config=supabase();
  if(current.provider!=='supabase'||!config)return Response.json({error:'This account keeps its library on Hugging Face.'},{status:409});
  // A token that could not be renewed just now is no use to the browser either.
  if(current.expires-30000<Date.now())return Response.json({error:'Could not reach your Kiku account. Check your connection and try again.'},{status:503});
  return Response.json({token:current.token,expires:current.expires,url:config.url,key:config.key,id:current.user.id},{headers});
 }
 if(current.provider!=='supabase')return Response.json({token:current.token,expires:current.expires},{headers});
 const hf=linkedHf(current);
 if(!hf)return Response.json({error:'This part of Kiku AI still runs on Hugging Face. Connect a Hugging Face account to use it.',connect:'hf'},{status:409});
 return Response.json({token:hf.token,expires:hf.expires},{headers});
}
