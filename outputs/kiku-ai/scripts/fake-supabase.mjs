// A stand-in for a Supabase project, for exercising Kiku accounts without one:
// the Auth and Storage endpoints the app calls, kept in memory. It checks the
// same things the real services do that the app relies on (the PKCE verifier,
// refresh-token rotation, a user only reaching their own library folder), so
// the app's side of each flow can be run end to end. It is not Supabase: a
// passing run here says the app's plumbing is right, not that a real project
// is configured correctly.
//
//   node scripts/fake-supabase.mjs            # listens on 127.0.0.1:54399
//   SUPABASE_URL=http://127.0.0.1:54399 SUPABASE_ANON_KEY=test-anon-key \
//     APP_ORIGIN=http://localhost:3105 npx next dev -p 3105
//   node scripts/auth-flow.test.mjs
//
// Extra routes under /__test let the test read the last emailed link, end a
// session from the server side, and see what was stored.
import {createServer} from 'node:http';
import {createHash,randomBytes,randomUUID} from 'node:crypto';

const PORT=Number(process.env.FAKE_SUPABASE_PORT)||54399;
const KEY=process.env.SUPABASE_ANON_KEY||'test-anon-key';
/**
 * Seconds an access token lasts. The app renews one with under a minute left, so
 * 64 seconds lets a test watch a renewal after four, where a real token takes an hour.
 */
const LIFE=Number(process.env.FAKE_SUPABASE_TOKEN_SECONDS)||64;

const users=new Map();      // id -> user
const byEmail=new Map();    // email -> id
const codes=new Map();      // auth code -> {challenge,user}
const access=new Map();     // access token -> {user,expires,session}
const refresh=new Map();    // refresh token -> {user,session,used,next}
const sessions=new Set();   // live session ids
const objects=new Map();    // `${bucket}/${path}` -> {body:Buffer,type:string}
const log={logouts:0,emails:[]};

const b64=value=>Buffer.from(value).toString('base64url');
function userFor(email,meta={}){
 let id=byEmail.get(email);
 if(!id){id=randomUUID();byEmail.set(email,id);users.set(id,{id,email,user_metadata:meta});}
 return users.get(id);
}
function issue(user,session=randomUUID()){
 sessions.add(session);
 // Shaped like a JWT and padded like a real one with a Google profile in it, so the
 // app's session cookie is as large as it will be in production.
 const token=[b64('{"alg":"HS256","typ":"JWT"}'),b64(JSON.stringify({sub:user.id,email:user.email,exp:Math.floor(Date.now()/1000)+LIFE,pad:'x'.repeat(2600)})),randomBytes(32).toString('base64url')].join('.');
 const next=randomBytes(18).toString('base64url');
 access.set(token,{user,expires:Date.now()+LIFE*1000,session});
 refresh.set(next,{user,session,used:0,next:null});
 return {tokens:{access_token:token,token_type:'bearer',expires_in:LIFE,refresh_token:next,user},refresh:next};
}
const bearer=req=>{
 const token=/^Bearer\s+(.+)$/i.exec(req.headers.authorization||'')?.[1];
 const found=token?access.get(token):null;
 return found&&found.expires>Date.now()&&sessions.has(found.session)?found:null;
};
const read=req=>new Promise((done,fail)=>{const parts=[];req.on('data',part=>parts.push(part));req.on('end',()=>done(Buffer.concat(parts)));req.on('error',fail);});
const cors={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'apikey, authorization, content-type, x-upsert, cache-control','Access-Control-Allow-Methods':'GET, POST, DELETE, OPTIONS'};
const json=(res,status,body)=>{res.writeHead(status,{'Content-Type':'application/json',...cors});res.end(JSON.stringify(body));};

createServer(async(req,res)=>{
 const url=new URL(req.url,'http://'+req.headers.host),path=url.pathname;
 try{
  if(req.method==='OPTIONS'){res.writeHead(204,cors);return res.end();}

  if(path==='/__test/last-link')return json(res,200,log.emails.at(-1)||null);
  if(path==='/__test/end-sessions'){sessions.clear();return json(res,200,{ok:true});}
  if(path==='/__test/state')return json(res,200,{logouts:log.logouts,objects:[...objects.keys()].sort(),users:users.size,sessions:sessions.size});

  // /authorize is a page the browser is sent to, so it arrives without the project's key.
  if((path.startsWith('/auth/v1/')&&path!=='/auth/v1/authorize')||path.startsWith('/storage/v1/')){
   if(req.headers.apikey!==KEY)return json(res,401,{message:'Invalid API key'});
  }

  if(path==='/auth/v1/settings')return json(res,200,{external:{google:true,apple:true,email:true,github:false},disable_signup:false});

  if(path==='/auth/v1/authorize'){
   const provider=url.searchParams.get('provider'),back=url.searchParams.get('redirect_to'),challenge=url.searchParams.get('code_challenge');
   if(!['google','apple'].includes(provider)||!back||!challenge)return json(res,400,{message:'Unsupported provider or missing parameters'});
   // The real page asks the person to sign in at Google or Apple; here they already have.
   const user=provider==='google'
    ?userFor('ada@example.com',{full_name:'Ada Lovelace',avatar_url:'https://lh3.googleusercontent.com/a/test-picture'})
    :userFor('relay@privaterelay.appleid.com',{});
   const code=randomBytes(16).toString('hex');codes.set(code,{challenge,user});
   const target=new URL(back);target.searchParams.set('code',code);
   res.writeHead(302,{Location:target.href});return res.end();
  }

  if(path==='/auth/v1/otp'&&req.method==='POST'){
   const body=JSON.parse((await read(req)).toString()||'{}'),back=url.searchParams.get('redirect_to');
   if(typeof body.email!=='string'||!back||!body.code_challenge)return json(res,400,{message:'Missing email, redirect or challenge'});
   if(log.emails.some(sent=>sent.email===body.email&&Date.now()-sent.at<1500))return json(res,429,{message:'For security purposes, you can only request this after a moment.'});
   const code=randomBytes(16).toString('hex');codes.set(code,{challenge:body.code_challenge,user:userFor(body.email,{})});
   const target=new URL(back);target.searchParams.set('code',code);
   log.emails.push({email:body.email,link:target.href,at:Date.now()});
   return json(res,200,{});
  }

  if(path==='/auth/v1/token'&&req.method==='POST'){
   const body=JSON.parse((await read(req)).toString()||'{}'),grant=url.searchParams.get('grant_type');
   if(grant==='pkce'){
    const found=codes.get(body.auth_code);codes.delete(body.auth_code);
    const proof=typeof body.code_verifier==='string'?createHash('sha256').update(body.code_verifier).digest('base64url'):'';
    if(!found||proof!==found.challenge)return json(res,400,{error:'invalid_grant',message:'code verifier does not match'});
    return json(res,200,issue(found.user).tokens);
   }
   if(grant==='refresh_token'){
    const found=refresh.get(body.refresh_token);
    if(!found||!sessions.has(found.session))return json(res,400,{error:'invalid_grant',message:'Invalid Refresh Token'});
    // A token used again within ten seconds answers with the session it already made.
    if(found.used&&found.next&&Date.now()-found.used<10000){
     const made=refresh.get(found.next),token=[...access].find(([,value])=>value.session===found.session&&value.expires>Date.now())?.[0];
     if(made&&token)return json(res,200,{access_token:token,token_type:'bearer',expires_in:LIFE,refresh_token:found.next,user:found.user});
    }
    if(found.used)return json(res,400,{error:'invalid_grant',message:'Refresh Token Already Used'});
    const made=issue(found.user,found.session);found.used=Date.now();found.next=made.refresh;
    return json(res,200,made.tokens);
   }
   return json(res,400,{message:'unsupported grant'});
  }

  if(path==='/auth/v1/user'){const who=bearer(req);return who?json(res,200,who.user):json(res,401,{message:'invalid JWT'});}
  if(path==='/auth/v1/logout'&&req.method==='POST'){const who=bearer(req);if(!who)return json(res,401,{message:'invalid JWT'});sessions.delete(who.session);log.logouts++;res.writeHead(204,cors);return res.end();}

  if(path.startsWith('/storage/v1/object')){
   const who=bearer(req);if(!who)return json(res,401,{statusCode:'401',error:'Unauthorized',message:'jwt expired'});
   // The same rule as the bucket's policies: only the folder named by your own id.
   const own=name=>name.split('/')[0]===who.user.id;
   const list=/^\/storage\/v1\/object\/list\/([^/]+)$/.exec(path);
   if(list&&req.method==='POST'){
    const body=JSON.parse((await read(req)).toString()||'{}'),prefix=`${list[1]}/${body.prefix||''}`.replace(/\/+$/,'')+'/';
    if(!own(body.prefix||''))return json(res,200,[]);
    const names=new Map();
    for(const key of objects.keys())if(key.startsWith(prefix)){const rest=key.slice(prefix.length).split('/');names.set(rest[0],rest.length===1);}
    const rows=[...names].map(([name,file])=>({name,id:file?randomUUID():null})).sort((a,b)=>body.sortBy?.order==='desc'?b.name.localeCompare(a.name):a.name.localeCompare(b.name));
    return json(res,200,rows.slice(0,body.limit||100));
   }
   const whole=/^\/storage\/v1\/object\/([^/]+)$/.exec(path);
   if(whole&&req.method==='DELETE'){
    const body=JSON.parse((await read(req)).toString()||'{}'),gone=[];
    for(const name of body.prefixes||[])if(own(name)&&objects.delete(`${whole[1]}/${name}`))gone.push({name});
    return json(res,200,gone);
   }
   const reading=/^\/storage\/v1\/object\/authenticated\/([^/]+)\/(.+)$/.exec(path);
   if(reading&&req.method==='GET'){
    const name=decodeURIComponent(reading[2]),found=own(name)?objects.get(`${reading[1]}/${name}`):null;
    if(!found)return json(res,400,{statusCode:'404',error:'not_found',message:'Object not found'});
    res.writeHead(200,{'Content-Type':found.type,...cors});return res.end(found.body);
   }
   const writing=/^\/storage\/v1\/object\/([^/]+)\/(.+)$/.exec(path);
   if(writing&&req.method==='POST'){
    const name=decodeURIComponent(writing[2]);
    if(!own(name))return json(res,403,{statusCode:'403',error:'Unauthorized',message:'new row violates row-level security policy'});
    if(objects.has(`${writing[1]}/${name}`)&&req.headers['x-upsert']!=='true')return json(res,409,{statusCode:'409',error:'Duplicate',message:'The resource already exists'});
    objects.set(`${writing[1]}/${name}`,{body:await read(req),type:req.headers['content-type']||'application/octet-stream'});
    return json(res,200,{Key:`${writing[1]}/${name}`});
   }
  }
  json(res,404,{message:'No such route in the stand-in: '+req.method+' '+path});
 }catch(error){json(res,500,{message:String(error)});}
}).listen(PORT,'127.0.0.1',()=>console.log(`Stand-in Supabase on http://127.0.0.1:${PORT} (access tokens last ${LIFE}s)`));
