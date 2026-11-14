import {cookies} from 'next/headers';
import {appOrigin,FLOW_COOKIE,seal,createFlow,challenge,cookieOptions,returnPath} from '@/lib/auth';
import {providers,sendLink} from '@/lib/supabase';
export const runtime='nodejs';

/**
 * Email a sign-in link for a Kiku account. The link comes back to
 * /auth/callback with a one-time code bound to the verifier kept in this
 * browser's flow cookie, so it signs in the browser that asked and no other.
 * The cookie lasts as long as the link does: an hour.
 */
export async function POST(req:Request){
 if(req.headers.get('origin')!==appOrigin()||req.headers.get('sec-fetch-site')==='cross-site')
  return Response.json({error:'Please use Kiku AI.'},{status:403});
 if(!(await providers()).email)return Response.json({error:'Signing in by email is not available here.'},{status:404});
 let body:{email?:unknown;next?:unknown}|null=null;
 try{body=await req.json();}catch{}
 const email=typeof body?.email==='string'?body.email.trim().toLowerCase():'';
 if(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return Response.json({error:'Enter your email address, such as you@example.com.'},{status:400});
 const flow=createFlow(false,returnPath(typeof body?.next==='string'?body.next:null),false,{kind:'supabase',expires:Date.now()+3600000});
 const sent=await sendLink(email,appOrigin()+'/auth/callback',challenge(flow.verifier));
 if(sent==='wait')return Response.json({error:'A link was sent a moment ago. Wait a minute before asking for another.'},{status:429});
 if(sent!=='sent')return Response.json({error:'The email could not be sent. Try again in a moment.'},{status:502});
 (await cookies()).set(FLOW_COOKIE,seal(flow),cookieOptions(3600));
 return Response.json({ok:true},{headers:{'Cache-Control':'no-store'}});
}
