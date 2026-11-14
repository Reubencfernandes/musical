// Kiku accounts, end to end against the stand-in Supabase (scripts/fake-supabase.mjs)
// and a running copy of the app. See the commands at the top of that file.
import test from 'node:test';
import assert from 'node:assert/strict';

const APP=(process.env.APP_ORIGIN||'http://localhost:3105').replace(/\/+$/,'');
const FAKE=(process.env.SUPABASE_URL||'http://127.0.0.1:54399').replace(/\/+$/,'');
const LIFE=Number(process.env.FAKE_SUPABASE_TOKEN_SECONDS)||64;
/** How long until the app renews a fresh access token: it does so with under a minute left. */
const DUE=Math.max(0,LIFE-60)*1000+1000;
const pause=ms=>new Promise(done=>setTimeout(done,ms));

/** One browser's cookies. */
class Jar{
 cookies=new Map();
 take(response){
  for(const line of response.headers.getSetCookie()){
   const [pair,...rest]=line.split(';'),at=pair.indexOf('='),name=pair.slice(0,at).trim(),value=pair.slice(at+1).trim();
   const gone=!value||rest.some(part=>/^\s*max-age=0\s*$/i.test(part));
   if(gone)this.cookies.delete(name);else this.cookies.set(name,value);
  }
 }
 header(){return [...this.cookies].map(([name,value])=>name+'='+value).join('; ');}
 has(name){return this.cookies.has(name);}
}
/** A request as that browser would make it, without following redirects. */
async function go(jar,url,options={}){
 const response=await fetch(url.startsWith('http')?url:APP+url,{redirect:'manual',...options,headers:{...(jar.cookies.size?{cookie:jar.header()}:{}),...options.headers}});
 jar.take(response);
 return response;
}
const sameOrigin={'sec-fetch-site':'same-origin'};
const fromApp={origin:APP,'sec-fetch-site':'same-origin','content-type':'application/json'};
const me=async jar=>(await (await go(jar,'/api/auth')).json());
const state=async()=>(await fetch(FAKE+'/__test/state')).json();

/** Sign in with Google in `jar`, as far as the app's callback. */
async function googleSignIn(jar,next='/library'){
 const start=await go(jar,'/auth/login?provider=google&next='+encodeURIComponent(next));
 assert.ok([302,307].includes(start.status),'login redirects');
 const authorize=new URL(start.headers.get('location'));
 assert.equal(authorize.origin+authorize.pathname,FAKE+'/auth/v1/authorize');
 assert.equal(authorize.searchParams.get('redirect_to'),APP+'/auth/callback');
 assert.equal(authorize.searchParams.get('code_challenge').length,43);
 const provider=await fetch(authorize,{redirect:'manual'});
 const back=provider.headers.get('location');
 assert.ok(back.startsWith(APP+'/auth/callback?code='));
 return {back,done:await go(jar,back)};
}

test('the sign-in page is told which methods the project has on',async()=>{
 const {user,providers}=await me(new Jar());
 assert.equal(user,null);
 assert.deepEqual(providers,{hf:true,google:true,apple:true,email:true});
});

test('Google sign-in makes a Kiku session that pages can see, without its tokens',async()=>{
 const jar=new Jar(),{done}=await googleSignIn(jar);
 assert.equal(done.headers.get('location'),APP+'/library');
 assert.ok(jar.has('kiku-session'),'session cookie set');
 assert.ok(jar.has('kiku-session.1'),'a session too big for one cookie is cut in pieces');
 assert.ok(!jar.has('kiku-oauth'),'the one-time flow cookie is gone');
 const {user}=await me(jar);
 assert.equal(user.provider,'supabase');assert.equal(user.name,'Ada Lovelace');assert.equal(user.storage,true);
 assert.equal(user.avatar,'https://lh3.googleusercontent.com/a/test-picture');
 assert.equal(JSON.stringify(user).includes('token'),false);
});

test('only the app’s own pages get a token, and the right one',async()=>{
 const jar=new Jar();await googleSignIn(jar);
 assert.equal((await go(jar,'/api/auth/token?for=library')).status,403);
 const library=await go(jar,'/api/auth/token?for=library',{headers:sameOrigin}),grant=await library.json();
 assert.equal(library.status,200);
 assert.equal(grant.url,FAKE);assert.equal(typeof grant.id,'string');assert.ok(grant.token.split('.').length===3);
 // The token works on the user's own folder and nowhere else.
 const headers={apikey:grant.key,authorization:'Bearer '+grant.token,'x-upsert':'true','content-type':'application/json'};
 const put=(folder)=>fetch(`${FAKE}/storage/v1/object/library/${folder}/probe/a.json`,{method:'POST',headers,body:'{}'});
 assert.equal((await put(grant.id)).status,200);
 assert.equal((await put('someone-else')).status,403);
 await fetch(`${FAKE}/storage/v1/object/library`,{method:'DELETE',headers,body:JSON.stringify({prefixes:[grant.id+'/probe/a.json']})});
 // No Hugging Face account is connected, so what still needs one says so.
 const hf=await go(jar,'/api/auth/token',{headers:sameOrigin}),answer=await hf.json();
 assert.equal(hf.status,409);assert.equal(answer.connect,'hf');
});

test('a spent access token is renewed and the cookie rewritten',async()=>{
 const jar=new Jar();await googleSignIn(jar);
 const first=(await (await go(jar,'/api/auth/token?for=library',{headers:sameOrigin})).json()).token,before=jar.header();
 await pause(DUE);
 const {user}=await me(jar);
 assert.equal(user?.name,'Ada Lovelace','still signed in');
 assert.notEqual(jar.header(),before,'cookie rewritten');
 const second=(await (await go(jar,'/api/auth/token?for=library',{headers:sameOrigin})).json()).token;
 assert.notEqual(second,first);
 assert.equal((await fetch(FAKE+'/auth/v1/user',{headers:{apikey:'test-anon-key',authorization:'Bearer '+second}})).status,200);
});

test('a native app’s bearer token is accepted, and a made-up one is not',async()=>{
 const jar=new Jar();await googleSignIn(jar);
 const {token}=await (await go(jar,'/api/auth/token?for=library',{headers:sameOrigin})).json();
 const real=await fetch(APP+'/api/modal/jobs?id=none',{headers:{authorization:'Bearer '+token}});
 assert.equal(real.status,404,'signed in, and that job does not exist');
 const forged=await fetch(APP+'/api/modal/jobs?id=none',{headers:{authorization:'Bearer aaaaaaaaaaaa.bbbbbbbbbbbb.cccccccccccc'}});
 assert.equal(forged.status,401);
});

test('signing out ends the session here and at Supabase',async()=>{
 const jar=new Jar();await googleSignIn(jar);
 const before=(await state()).logouts;
 assert.equal((await go(jar,'/api/auth',{method:'DELETE'})).status,403,'not from another site');
 const out=await go(jar,'/api/auth',{method:'DELETE',headers:fromApp});
 assert.equal(out.status,200);
 assert.ok(!jar.has('kiku-session')&&!jar.has('kiku-session.1'),'every piece of the cookie is cleared');
 assert.equal((await state()).logouts,before+1);
 assert.equal((await me(jar)).user,null);
});

test('a session Supabase has ended signs the user out here',async()=>{
 const jar=new Jar();await googleSignIn(jar);
 await fetch(FAKE+'/__test/end-sessions');
 await pause(DUE);
 assert.equal((await me(jar)).user,null);
 assert.ok(!jar.has('kiku-session'));
});

test('an emailed link signs in the browser that asked for it',async()=>{
 const jar=new Jar(),email=`grace+${Date.now()}@example.com`;
 const sent=await go(jar,'/auth/email',{method:'POST',headers:fromApp,body:JSON.stringify({email,next:'/generate'})});
 assert.equal(sent.status,200);
 const {link,email:to}=await (await fetch(FAKE+'/__test/last-link')).json();
 assert.equal(to,email);
 const done=await go(jar,link);
 assert.equal(done.headers.get('location'),APP+'/generate');
 const {user}=await me(jar);
 assert.equal(user.provider,'supabase');assert.equal(user.name,email.split('@')[0]);
});

test('the same link does nothing in another browser',async()=>{
 const asked=new Jar(),other=new Jar(),email=`alan+${Date.now()}@example.com`;
 await go(asked,'/auth/email',{method:'POST',headers:fromApp,body:JSON.stringify({email})});
 const {link}=await (await fetch(FAKE+'/__test/last-link')).json();
 const done=await go(other,link);
 assert.equal(done.headers.get('location'),APP+'/?signIn=retry');
 assert.equal((await me(other)).user,null);
});

test('a code from someone else’s sign-in is refused',async()=>{
 const victim=new Jar(),attacker=new Jar();
 await go(victim,'/auth/login?provider=google');
 const start=await go(attacker,'/auth/login?provider=google');
 const theirs=(await fetch(start.headers.get('location'),{redirect:'manual'})).headers.get('location');
 const done=await go(victim,theirs);
 assert.equal(done.headers.get('location'),APP+'/?signIn=retry');
 assert.equal((await me(victim)).user,null);
});

test('email sign-in refuses other sites, bad addresses and a second link straight away',async()=>{
 const jar=new Jar(),email=`kay+${Date.now()}@example.com`,post=(headers,body)=>go(jar,'/auth/email',{method:'POST',headers,body:JSON.stringify(body)});
 assert.equal((await post({'content-type':'application/json'},{email})).status,403);
 assert.equal((await post({...fromApp,origin:'https://elsewhere.example'},{email})).status,403);
 assert.equal((await post(fromApp,{email:'not-an-address'})).status,400);
 assert.equal((await post(fromApp,{email})).status,200);
 const again=await post(fromApp,{email});
 assert.equal(again.status,429);
 assert.match((await again.json()).error,/wait/i);
});

test('sign-in only returns to pages the app knows',async()=>{
 const jar=new Jar(),{done}=await googleSignIn(jar,'https://elsewhere.example/steal');
 assert.equal(done.headers.get('location'),APP+'/');
});
