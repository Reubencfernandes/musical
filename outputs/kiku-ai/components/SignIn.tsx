'use client';
import {useEffect,useState} from 'react';
import {ArrowUpRight,Mail,Music2} from 'lucide-react';
import {SIGN_IN_STARTED,startSignIn,type SignInProvider} from '@/lib/sign-in';
import {useSession} from '@/components/shell/session';

/** Google's and Apple's own marks, as their sign-in guidelines ask for on these buttons. */
const GoogleMark=()=><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
 <path fill="#4285F4" d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844c-.209 1.125-.843 2.078-1.796 2.717v2.258h2.908c1.702-1.567 2.684-3.874 2.684-6.615z"/>
 <path fill="#34A853" d="M9 18c2.43 0 4.467-.806 5.956-2.184l-2.908-2.258c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z"/>
 <path fill="#FBBC05" d="M3.964 10.707A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.707V4.961H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.039l3.007-2.332z"/>
 <path fill="#EA4335" d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.961L3.964 7.293C4.672 5.166 6.656 3.58 9 3.58z"/>
</svg>;
const AppleMark=()=><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
 <path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"/>
</svg>;

/** `next` is the page sign-in returns to; it defaults to this one. */
type Copy={title?:React.ReactNode;blurb?:string;next?:string};
/**
 * Sign in. Where Kiku accounts are set up this offers Google, Apple and an
 * emailed link (whichever the deployment has switched on), with Hugging Face
 * underneath for people whose library is saved there. Without them it is the
 * Hugging Face button alone, as before.
 */
export default function SignIn({title=<>Your music.<br/>Written down.</>,blurb='Turn your audio recordings into a score you can play, edit, and make your own.',next}:Copy={}){
 const [retry,setRetry]=useState(false),[embedded,setEmbedded]=useState(true),[waiting,setWaiting]=useState(false),[back,setBack]=useState('/');
 const [blocked,setBlocked]=useState(false),{refresh,providers}=useSession();
 const [email,setEmail]=useState(''),[mail,setMail]=useState<'idle'|'sending'|'sent'>('idle'),[mailError,setMailError]=useState('');
 const kiku=providers.google||providers.apple||providers.email;
 // A browser that blocks third-party cookies keeps the popup's session from this
 // embedded page until the page is given storage access.
 useEffect(()=>{if(window.self!==window.top)document.hasStorageAccess?.().then(has=>setBlocked(!has),()=>{});},[]);
 async function allowAccess(){
  try{await document.requestStorageAccess();setBlocked(false);}catch{}
  refresh();
 }
 // Come back to the page sign-in started from; the server only honours known pages.
 useEffect(()=>{setRetry(new URLSearchParams(location.search).get('signIn')==='retry');setEmbedded(window.self!==window.top);setBack(next??location.pathname);},[next]);
 useEffect(()=>{
  if(typeof BroadcastChannel==='undefined')return;
  const channel=new BroadcastChannel('kiku-auth');
  channel.onmessage=event=>{if(event.data!=='signed-in')setWaiting(false);};
  return()=>channel.close();
 },[]);
 /** The plain link each button falls back to when scripts are off or the click opens a new tab. */
 const link=(provider:SignInProvider)=>{
  const query=new URLSearchParams();
  if(back!=='/')query.set('next',back);
  if(provider!=='hf')query.set('provider',provider);
  const text=query.toString();
  return '/auth/login'+(text?'?'+text:'');
 };
 const signIn=(provider:SignInProvider)=>(event:React.MouseEvent<HTMLAnchorElement>)=>{
  event.preventDefault();
  setWaiting(startSignIn(next,provider));
 };
 async function sendLink(event:React.FormEvent){
  event.preventDefault();
  if(mail==='sending')return;
  setMail('sending');setMailError('');
  try{
   const response=await fetch('/auth/email',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,next:back})});
   const data=await response.json().catch(()=>({}));
   if(!response.ok)throw new Error(data.error||'The email could not be sent. Try again in a moment.');
   setMail('sent');
   // The link opens in another tab of this browser; this one then notices it is signed in.
   window.dispatchEvent(new Event(SIGN_IN_STARTED));
  }catch(error){
   setMail('idle');
   setMailError(error instanceof TypeError?'Could not reach Kiku AI. Check your connection and try again.':(error as Error).message);
  }
 }
 const target=embedded?undefined:'_self';
 return <section className="sign-in-view view-enter">
  <div className="sign-in-content">
   <span className="sign-in-symbol"><Music2 size={31}/></span>
   <h1>{title}</h1>
   <p>{blurb}</p>
   {kiku?<div className="sign-in-options">
    {providers.google&&<a className="provider-sign-in" href={link('google')} onClick={signIn('google')} target={target} rel="noopener noreferrer"><GoogleMark/> Continue with Google</a>}
    {providers.apple&&<a className="provider-sign-in" href={link('apple')} onClick={signIn('apple')} target={target} rel="noopener noreferrer"><AppleMark/> Continue with Apple</a>}
    {providers.email&&(embedded
     ?<p className="sign-in-aside">To sign in by email, <a href="/" target="_blank" rel="noopener noreferrer">open Kiku AI in its own tab</a>.</p>
     :mail==='sent'
     ?<div className="email-sent" role="status"><strong>Check your email</strong>
       <span>A sign-in link is on its way to {email}. Open it in this browser within the hour.</span>
       <button type="button" className="link-button" onClick={()=>setMail('idle')}>Use a different address</button></div>
     :<form className="email-sign-in" onSubmit={sendLink}>
       {(providers.google||providers.apple)&&<span className="sign-in-or">or use your email</span>}
       <label htmlFor="sign-in-email">Email address</label>
       <input id="sign-in-email" type="email" name="email" autoComplete="email" required maxLength={254} placeholder="you@example.com" value={email} onChange={event=>setEmail(event.target.value)}/>
       <button type="submit" disabled={mail==='sending'}><Mail size={18}/> {mail==='sending'?'Sending…':'Email me a sign-in link'}</button>
       {mailError&&<p className="sign-in-error" role="alert">{mailError}</p>}
      </form>)}
    <p className="sign-in-aside">New here? The same buttons create your account.<br/>
     Used Kiku with Hugging Face before? <a href={link('hf')} onClick={signIn('hf')} target={target} rel="noopener noreferrer">Sign in with Hugging Face</a> to open the library saved there.</p>
   </div>:<>
    <a className="hf-sign-in" href={link('hf')} onClick={signIn('hf')} target={target} rel="noopener noreferrer"><span aria-hidden="true">🤗</span> Sign in with Hugging Face <ArrowUpRight size={18}/></a>
    <p className="sign-in-note">Use your account’s free processing allowance.<br/>New here? You can create an account when you sign in.</p>
   </>}
   {embedded&&<p className="sign-in-tab-note">{waiting
    ?'Finish signing in through the pop-up window. This page updates by itself.'
    :'Sign-in opens in a small window, then brings you straight back here.'}</p>}
   {embedded&&blocked&&waiting&&<p className="sign-in-tab-note">Signed in, but this page still asks? Your browser keeps
    embedded pages apart. <button type="button" className="link-button" onClick={allowAccess}>Continue here</button> or{' '}
    <a href="/" target="_blank" rel="noopener noreferrer">open Kiku AI in its own tab</a>.</p>}
   {retry&&<p className="error-message" role="alert">Sign-in didn’t complete. Please try again.</p>}
  </div>
 </section>;
}
