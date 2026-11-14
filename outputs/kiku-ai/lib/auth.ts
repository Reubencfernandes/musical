import 'server-only';
import './server-tls';
import {createCipheriv,createDecipheriv,randomBytes,createHash} from 'node:crypto';
import {cookies} from 'next/headers';
import {profile,providers,refreshTokens,supabase,userOf} from './supabase';

export const SESSION_COOKIE='kiku-session';
export const FLOW_COOKIE='kiku-oauth';
/**
 * The OAuth client: a Client ID Metadata Document this app publishes at
 * /oauth/client (the document's URL is the client id). Locally, where Hugging
 * Face cannot fetch the document, the engine's older client is used instead.
 */
export function clientId(){
 if(process.env.HF_OAUTH_CLIENT_ID)return process.env.HF_OAUTH_CLIENT_ID;
 return process.env.NODE_ENV==='production'?appOrigin()+'/oauth/client':'https://reubencf-kiku-engine.hf.space/.well-known/oauth-cimd';
}
/**
 * Signing in asks only who the user is. Saving to their library needs their
 * permission to create and write repos, asked for the first time they save.
 */
export const SCOPES={base:'openid profile',storage:'openid profile read-repos write-repos manage-repos'};
/** A Hugging Face account connected to a Kiku account, for the engines that still run on the user's own ZeroGPU allowance. */
export type LinkedHf={token:string;expires:number;handle:string;storage:boolean};
/**
 * Who is signed in, and with what.
 *
 * A Hugging Face session (no `provider`, as sessions made before Kiku accounts
 * have none) holds the user's Hugging Face token until it expires. A Kiku
 * account (`provider: 'supabase'`) holds a Supabase access token that lasts an
 * hour and the refresh token that renews it; the session itself runs until
 * `until`, pushed out each time it is renewed. `avatar` is the profile picture,
 * shown instead of an initial; `fullname` the name on the profile.
 */
export type Session={provider?:'hf'|'supabase';token:string;refresh?:string;expires:number;until?:number;
 user:{id:string;name:string;handle?:string;avatar?:string;fullname?:string};storage?:boolean;hf?:LinkedHf};
/** `kind: 'supabase'` is a Kiku sign-in; `link` connects Hugging Face to the Kiku account already signed in. */
export type OAuthFlow={state:string;verifier:string;expires:number;popup?:boolean;next?:string;storage?:boolean;kind?:'supabase';link?:boolean};
/** How long a Kiku account stays signed in on a browser that keeps using it: thirty days from its last renewal. */
export const KIKU_SESSION=30*24*60*60;
/** Pages sign-in may return to. A fixed list, so the parameter can never become an open redirect. */
const RETURNS=new Set(['/','/score','/studio','/generate','/library','/home']);
export const returnPath=(value:string|null)=>value&&RETURNS.has(value)?value:'/';
const devGlobal=globalThis as typeof globalThis & {kikuSessionKey?:Buffer};
function key(){
 const secret=process.env.SESSION_SECRET;
 if(secret){if(!/^[a-f\d]{64}$/i.test(secret))throw new Error('SESSION_SECRET must contain 32 random bytes encoded as hex.');return Buffer.from(secret,'hex');}
 if(process.env.NODE_ENV==='production')throw new Error('SESSION_SECRET is required.');
 return devGlobal.kikuSessionKey??=(randomBytes(32));
}
export function seal(value:unknown){
 const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key(),iv);
 const encrypted=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
 return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64url');
}
export function unseal<T>(value?:string):T|null{
 if(!value)return null;
 try{if(!/^[A-Za-z0-9_-]+$/.test(value))return null;
  const bytes=Buffer.from(value,'base64url');if(bytes.length<29||bytes.toString('base64url')!==value)return null;
  const decipher=createDecipheriv('aes-256-gcm',key(),bytes.subarray(0,12));decipher.setAuthTag(bytes.subarray(12,28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8')) as T;
 }catch{return null;}
}
export function appOrigin(){
 const configured=process.env.APP_ORIGIN||(process.env.SPACE_HOST?'https://'+process.env.SPACE_HOST:undefined);
 if(!configured&&process.env.NODE_ENV==='production')throw new Error('APP_ORIGIN is required.');
 return new URL(configured||'http://localhost:3000').origin;
}
/**
 * On huggingface.co the app runs in an iframe from another site, where browsers
 * only send SameSite=None cookies. Requests that change anything are still
 * checked against the app's origin in authorize(), and the token route takes
 * same-origin requests only. Plain-http local runs cannot use None, so keep Lax.
 */
export function cookieOptions(maxAge:number){
 const secure=appOrigin().startsWith('https:');
 return {httpOnly:true,secure,sameSite:secure?'none' as const:'lax' as const,path:'/',maxAge};
}
type Jar=Awaited<ReturnType<typeof cookies>>;
/**
 * A Kiku account's sealed session carries a Supabase access token, which with a
 * Google profile inside can pass the 4 KB a browser allows one cookie. So the
 * sealed value is cut into pieces: `kiku-session`, then `kiku-session.1` and
 * so on. A Hugging Face session fits in the first, exactly as before.
 */
const PIECE=3600,PIECES=4;
const piece=(index:number)=>index?SESSION_COOKIE+'.'+index:SESSION_COOKIE;
function sealedSession(jar:Jar){
 let value=jar.get(SESSION_COOKIE)?.value||'';
 for(let index=1;value&&index<PIECES;index++){const more=jar.get(piece(index))?.value;if(!more)break;value+=more;}
 return value;
}
/** Keep `value` as the session for `maxAge` seconds, or end the session with null. Route handlers only. */
export function writeSession(jar:Jar,value:Session|null,maxAge=0){
 const sealed=value?seal(value):'';
 if(sealed.length>PIECE*PIECES)throw new Error('That session is too large to keep.');
 for(let index=0;index<PIECES;index++){
  const part=sealed.slice(index*PIECE,(index+1)*PIECE);
  if(part)jar.set(piece(index),part,cookieOptions(maxAge));
  else if(!index||jar.get(piece(index)))jar.set(piece(index),'',cookieOptions(0));
 }
}
const alive=(value:Session|null):value is Session=>!!value&&typeof value.token==='string'&&!!value.user?.id
 &&(value.provider==='supabase'?typeof value.refresh==='string'&&(value.until??0)>Date.now():value.expires>Date.now());
/**
 * The session as the cookie has it. For a Kiku account the access token inside
 * may have run out while the session has not; pages only need who the user is,
 * and anything that uses the token asks freshSession() instead.
 */
export async function session(){
 const value=unseal<Session>(sealedSession(await cookies()));
 return alive(value)?value:null;
}
/**
 * The session with an access token that has at least a minute left. A Kiku
 * account's is renewed with its refresh token and the cookie rewritten, which
 * only a route handler can do; a page render that lands here keeps the old
 * cookie and the next request renews it. Two requests renewing at once both
 * succeed: Supabase answers a refresh token used again within ten seconds, or
 * the one just before the current one, with the current session.
 */
export async function freshSession():Promise<Session|null>{
 const jar=await cookies(),current=unseal<Session>(sealedSession(jar));
 if(!alive(current))return null;
 if(current.provider!=='supabase'||current.expires-60000>Date.now())return current;
 const renewed=await refreshTokens(current.refresh!);
 if(renewed==='ended'){try{writeSession(jar,null);}catch{}return null;}
 // Supabase could not be reached: the user stays signed in, and what needs the token says so.
 if(!renewed)return current;
 const next:Session={...current,token:renewed.token,refresh:renewed.refresh,expires:renewed.expires,
  until:Date.now()+KIKU_SESSION*1000,user:{...current.user,...profile(renewed.user)}};
 try{writeSession(jar,next,KIKU_SESSION);}catch{}
 return next;
}
/** The Hugging Face account connected to a Kiku account, while its token lasts. */
export const linkedHf=(value:Session)=>value.provider==='supabase'&&value.hf&&value.hf.expires-60000>Date.now()?value.hf:null;
/**
 * What the pages may know about the signed-in user; tokens never leave the
 * sealed session this way. `storage` says whether the library can be written:
 * always for a Kiku account, and for a Hugging Face one once the user allowed
 * it. `hf` is the handle of a connected Hugging Face account.
 */
export function publicUser(value:Session){
 const kiku=value.provider==='supabase';
 return {id:value.user.id,name:value.user.name,handle:value.user.handle||value.user.name,storage:kiku||!!value.storage,
  avatar:value.user.avatar,fullname:value.user.fullname,provider:kiku?'supabase' as const:'hf' as const,hf:linkedHf(value)?.handle};
}
/** The ways to sign in that work on this deployment. Hugging Face always does; the rest need a Supabase project. */
export async function signInProviders(){return {hf:true,...await providers()};}
/**
 * Native apps (the Kiku AI Flutter app) sign in themselves and send the
 * user's own token as a bearer header instead of a cookie: a Hugging Face
 * token, or a Kiku account's Supabase access token. The token is checked with
 * whoever issued it and the answer kept for a few minutes, so a job's many
 * requests cost one check. No cookie is involved, so a forged cross-site
 * request has nothing to ride on and the origin check is not needed.
 */
const BEARER_TTL=5*60*1000;
const bearerStore=globalThis as typeof globalThis & {kikuBearers?:Map<string,{session:Session;checked:number}>};
const bearers=bearerStore.kikuBearers??=new Map();
async function bearerSession(header:string):Promise<Session|null>{
 const hf=/^Bearer\s+(hf_[A-Za-z0-9_-]{20,250})$/i.exec(header.trim())?.[1];
 // A Supabase access token is a JWT: three base64url parts.
 const kiku=hf?undefined:/^Bearer\s+([A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})$/i.exec(header.trim())?.[1];
 const token=hf||kiku;
 if(!token||token.length>4000||kiku&&!supabase())return null;
 const key=createHash('sha256').update(token).digest('base64url'),known=bearers.get(key);
 if(known&&Date.now()-known.checked<BEARER_TTL)return known.session;
 bearers.delete(key);
 try{
  let current:Session;
  if(kiku){
   const user=await userOf(kiku);
   if(!user)return null;
   current={provider:'supabase',token:kiku,expires:Date.now()+BEARER_TTL,storage:true,user:profile(user)};
  }else{
   const response=await fetch('https://huggingface.co/api/whoami-v2',{headers:{Authorization:'Bearer '+token},cache:'no-store',signal:AbortSignal.timeout(15000)});
   if(!response.ok)return null;
   const who=await response.json();
   if(who?.type!=='user'||typeof who.id!=='string'||typeof who.name!=='string')return null;
   const handle=who.name.slice(0,100);
   current={token,expires:Date.now()+BEARER_TTL,user:{id:who.id,name:handle,handle}};
  }
  if(bearers.size>=1000)bearers.delete(bearers.keys().next().value!);
  bearers.set(key,{session:current,checked:Date.now()});
  return current;
 }catch{return null;}
}
export async function authorize(req:Request){
 const header=req.headers.get('authorization');
 if(header){
  const app=await bearerSession(header);
  return app?{session:app} as const:{error:Response.json({error:'Sign in to continue.',signIn:true},{status:401})} as const;
 }
 const user=await freshSession();
 if(!user)return {error:Response.json({error:'Sign in to continue.',signIn:true},{status:401})} as const;
 if(req.method!=='GET'&&(req.headers.get('origin')!==appOrigin()||req.headers.get('sec-fetch-site')==='cross-site'))
  return {error:Response.json({error:'Please submit from Kiku AI.'},{status:403})} as const;
 return {session:user} as const;
}
export function createFlow(popup=false,next='/',storage=false,more:Partial<OAuthFlow>={}):OAuthFlow{return {state:randomBytes(32).toString('base64url'),verifier:randomBytes(32).toString('base64url'),expires:Date.now()+600000,popup,next,storage,...more};}
export function challenge(verifier:string){return createHash('sha256').update(verifier).digest('base64url');}
