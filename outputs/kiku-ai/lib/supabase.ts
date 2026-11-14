import 'server-only';
import './server-tls';

/**
 * Kiku accounts. Sign-in with Google, Apple or an emailed link is run by the
 * project's own Supabase Auth, called here over its REST API the same way the
 * Hugging Face sign-in calls theirs: the server keeps the tokens in the sealed
 * session, and the browser only ever gets a short-lived access token for its
 * own library (see /api/auth/token).
 *
 * SUPABASE_URL and SUPABASE_ANON_KEY are both public by design (the key names
 * the project; storage policies decide what a signed-in user may touch) and
 * are read at run time, so a deployment turns Kiku accounts on by setting
 * them. Without them the app signs in with Hugging Face only, as before.
 */
export type SupabaseConfig={url:string;key:string};
export function supabase():SupabaseConfig|null{
 const url=(process.env.SUPABASE_URL||process.env.NEXT_PUBLIC_SUPABASE_URL||'').trim();
 const key=(process.env.SUPABASE_ANON_KEY||process.env.SUPABASE_PUBLISHABLE_KEY||process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY||'').trim();
 if(!url||!key)return null;
 try{
  const parsed=new URL(url);
  // Tokens travel to this address, so only https, or a Supabase running on this machine.
  if(parsed.protocol!=='https:'&&!/^(localhost|127\.0\.0\.1)$/.test(parsed.hostname))return null;
  return {url:parsed.origin,key};
 }catch{return null;}
}

export type SupabaseUser={id:string;email?:string;user_metadata?:Record<string,unknown>};
export type SupabaseTokens={token:string;refresh:string;expires:number;user:SupabaseUser};

async function call(path:string,options:{body?:unknown;token?:string;query?:Record<string,string>;timeout?:number}={}){
 const config=supabase();if(!config)throw new Error('Kiku accounts are not set up.');
 const url=new URL(config.url+'/auth/v1/'+path);
 for(const [name,value] of Object.entries(options.query||{}))url.searchParams.set(name,value);
 const sends=options.body!==undefined;
 return fetch(url,{method:sends?'POST':'GET',
  headers:{apikey:config.key,Authorization:'Bearer '+(options.token||config.key),...(sends?{'Content-Type':'application/json'}:{})},
  body:sends?JSON.stringify(options.body):undefined,cache:'no-store',signal:AbortSignal.timeout(options.timeout||20000)});
}
function tokens(data:unknown):SupabaseTokens|null{
 const found=data as {access_token?:unknown;refresh_token?:unknown;expires_in?:unknown;user?:SupabaseUser}|null;
 if(typeof found?.access_token!=='string'||typeof found.refresh_token!=='string'||typeof found.expires_in!=='number'
  ||!Number.isFinite(found.expires_in)||found.expires_in<=0||typeof found.user?.id!=='string')return null;
 return {token:found.access_token,refresh:found.refresh_token,expires:Date.now()+found.expires_in*1000,user:found.user};
}

export type Providers={google:boolean;apple:boolean;email:boolean};
const OFF:Providers={google:false,apple:false,email:false};
const store=globalThis as typeof globalThis&{kikuProviders?:{value:Providers;until:number;project:string}};
/**
 * The sign-in methods the project has switched on, asked of Supabase and kept
 * for five minutes, so the sign-in page only offers buttons that work. If
 * Supabase cannot be asked, the emailed link is offered (it is on by default)
 * and the question is put again half a minute later.
 */
export async function providers():Promise<Providers>{
 const config=supabase();if(!config)return OFF;
 const known=store.kikuProviders;
 if(known&&known.project===config.url&&known.until>Date.now())return known.value;
 let value:Providers={...OFF,email:true},asked=false;
 try{
  const response=await call('settings',{timeout:4000});
  if(response.ok){
   const external=((await response.json()) as {external?:Record<string,unknown>}|null)?.external||{};
   value={google:external.google===true,apple:external.apple===true,email:external.email===true};asked=true;
  }
 }catch{}
 store.kikuProviders={value,until:Date.now()+(asked?300000:30000),project:config.url};
 return value;
}

/** Where to send the browser to sign in with Google or Apple; Supabase returns to `redirect` with a one-time code. */
export function providerUrl(provider:'google'|'apple',redirect:string,codeChallenge:string){
 const config=supabase();if(!config)throw new Error('Kiku accounts are not set up.');
 const url=new URL(config.url+'/auth/v1/authorize');
 url.search=new URLSearchParams({provider,redirect_to:redirect,code_challenge:codeChallenge,code_challenge_method:'s256'}).toString();
 return url;
}
/** Trade the one-time code for a session. Only the browser that began the flow holds the verifier it was bound to. */
export async function exchangeCode(code:string,verifier:string){
 try{
  const response=await call('token',{query:{grant_type:'pkce'},body:{auth_code:code,code_verifier:verifier}});
  return response.ok?tokens(await response.json()):null;
 }catch{return null;}
}
/**
 * Email a sign-in link; a new address gets an account. The link carries a
 * one-time code back to `redirect`, bound to the same verifier as above, so it
 * signs in the browser that asked for it and no other.
 */
export async function sendLink(email:string,redirect:string,codeChallenge:string):Promise<'sent'|'wait'|'failed'>{
 try{
  const response=await call('otp',{query:{redirect_to:redirect},body:{email,create_user:true,data:{},code_challenge:codeChallenge,code_challenge_method:'s256'}});
  return response.ok?'sent':response.status===429?'wait':'failed';
 }catch{return 'failed';}
}
/**
 * A new access token from the refresh token. 'ended' means Supabase no longer
 * accepts the session (signed out elsewhere, or unused too long); null means it
 * could not be reached, which is no reason to sign the user out.
 */
export async function refreshTokens(refresh:string):Promise<SupabaseTokens|'ended'|null>{
 try{
  const response=await call('token',{query:{grant_type:'refresh_token'},body:{refresh_token:refresh}});
  if(response.ok)return tokens(await response.json());
  return response.status>=400&&response.status<500&&response.status!==429?'ended':null;
 }catch{return null;}
}
/** Who an access token belongs to, as Supabase sees it now: how native apps' bearer tokens are checked. */
export async function userOf(token:string):Promise<SupabaseUser|null>{
 try{
  const response=await call('user',{token,timeout:15000});
  if(!response.ok)return null;
  const user=await response.json() as SupabaseUser|null;
  return typeof user?.id==='string'?user:null;
 }catch{return null;}
}
/** End this browser's session at Supabase too, so its refresh token stops working. Signing out here never waits on it. */
export async function endSession(token:string){
 try{await call('logout',{token,query:{scope:'local'},body:{},timeout:8000});}catch{}
}

const text=(value:unknown,max=100)=>typeof value==='string'&&value.trim()?value.trim().slice(0,max):undefined;
/** Only Google's own profile-picture host, so the page never loads a picture from elsewhere. */
const picture=(value:unknown)=>typeof value==='string'&&value.length<500&&/^https:\/\/lh3\.googleusercontent\.com\//.test(value)?value:undefined;
/**
 * What the app shows of a Kiku account. Apple only shares a name the first
 * time and email sign-in has none, so the part of the address before the @
 * stands in. `handle` is this display name too: unlike a Hugging Face handle it
 * is not unique and never addresses anything.
 */
export function profile(user:SupabaseUser){
 const meta=user.user_metadata||{},email=text(user.email,254);
 const fullname=text(meta.full_name)||text(meta.name);
 const name=fullname||email?.split('@')[0].slice(0,100)||'Musician';
 return {id:user.id,name,handle:name,fullname,avatar:picture(meta.avatar_url)||picture(meta.picture)};
}
