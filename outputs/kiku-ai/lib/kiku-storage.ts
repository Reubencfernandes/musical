import {SignedOut} from '@/lib/studio/engine';

/**
 * A Kiku account's library: the same files in the same layout as the Hugging
 * Face dataset (see lib/library.ts), kept in the project's private `library`
 * bucket on Supabase Storage under a folder named by the user's own id:
 *
 *   <user id>/songs/<id>.json, <user id>/projects/<id>/project.json, …
 *
 * The browser reads and writes it directly with the user's short-lived access
 * token. The bucket's policies (supabase/migrations) only let a signed-in user
 * touch the folder that carries their id, so nothing here is trusted to keep
 * users apart.
 */
const BUCKET='library';
type Access={token:string;expires:number;url:string;key:string;id:string};
let access:Promise<Access>|null=null;
async function grant():Promise<Access>{
 const current=access?await access.catch(()=>null):null;
 if(current&&current.expires-60000>Date.now())return current;
 const asked=fetch('/api/auth/token?for=library',{cache:'no-store'}).then(async response=>{
  const data=await response.json().catch(()=>({}));
  if(response.status===401)throw new SignedOut(data.error||'Sign in again to continue.');
  if(!response.ok||typeof data.token!=='string'||typeof data.url!=='string'||typeof data.key!=='string'||typeof data.id!=='string')
   throw new Error(data.error||'Could not reach Kiku AI. Check your connection and try again.');
  return {token:data.token,expires:Number(data.expires)||Date.now()+600000,url:data.url,key:data.key,id:data.id};
 });
 access=asked;
 return asked.catch(error=>{if(access===asked)access=null;throw error;});
}
/** Forget the token, after signing in again or out. */
export function forgetLibraryAccess(){access=null;}

const encoded=(path:string)=>path.split('/').map(encodeURIComponent).join('/');
async function call(method:string,route:string,options:{body?:Blob;json?:unknown;headers?:Record<string,string>}={}){
 const {token,url,key}=await grant();
 return fetch(`${url}/storage/v1/${route}`,{method,cache:'no-store',
  headers:{apikey:key,Authorization:'Bearer '+token,...(options.json!==undefined?{'Content-Type':'application/json'}:{}),...options.headers},
  body:options.json!==undefined?JSON.stringify(options.json):options.body});
}
/** Supabase Storage explains a refusal in JSON; say what failed in the user's terms and keep its reason. */
async function refused(response:Response,what:string):Promise<never>{
 const data=await response.json().catch(()=>({})) as {message?:string;error?:string};
 if(response.status===401||response.status===403&&/jwt|token/i.test(data.message||data.error||'')){access=null;throw new SignedOut('Sign in again to continue.');}
 if(response.status===413)throw new Error(what+': the file is larger than your library accepts.');
 throw new Error(`${what} (${data.message||data.error||'error '+response.status}).`);
}
/** Storage answers a missing object with 404, or 400 with a not-found body on older projects. */
async function missing(response:Response){
 if(response.status===404)return true;
 if(response.status!==400)return false;
 const data=await response.clone().json().catch(()=>({})) as {statusCode?:string;error?:string;message?:string};
 return data.statusCode==='404'||/not.?found/i.test((data.error||'')+' '+(data.message||''));
}

export const kikuStore={
 /**
  * Audio and artwork go up first and the JSON that lists an item last, so a
  * save cut short never leaves a song in the list with nothing to play.
  */
 async upload(files:{path:string;content:Blob}[]){
  const {id}=await grant();
  const put=async(file:{path:string;content:Blob})=>{
   const response=await call('POST',`object/${BUCKET}/${encoded(id+'/'+file.path)}`,{body:file.content,
    headers:{'x-upsert':'true','Content-Type':file.content.type||'application/octet-stream','Cache-Control':'max-age=3600'}});
   if(!response.ok)await refused(response,'That could not be saved to your library');
  };
  const listing=files.filter(file=>file.path.endsWith('.json')),media=files.filter(file=>!file.path.endsWith('.json'));
  for(let index=0;index<media.length;index+=3)await Promise.all(media.slice(index,index+3).map(put));
  for(const file of listing)await put(file);
 },
 async remove(paths:string[]){
  if(!paths.length)return;
  const {id}=await grant();
  const response=await call('DELETE',`object/${BUCKET}`,{json:{prefixes:paths.map(path=>id+'/'+path)}});
  if(!response.ok)await refused(response,'That could not be deleted from your library');
 },
 /** A file from the library, or null when it does not exist. */
 async read(path:string){
  const {id}=await grant();
  const response=await call('GET',`object/authenticated/${BUCKET}/${encoded(id+'/'+path)}`);
  if(await missing(response))return null;
  if(!response.ok)await refused(response,'Your library could not be read');
  return response.blob();
 },
 /** What is directly inside one folder: files, and folders (which Storage lists without an id). */
 async folder(path:string){
  const {id}=await grant();
  const response=await call('POST',`object/list/${BUCKET}`,{json:{prefix:`${id}/${path}`,limit:1000,offset:0,sortBy:{column:'name',order:'desc'}}});
  if(!response.ok)await refused(response,'Your library could not be read');
  const rows=await response.json() as {name?:string;id?:string|null}[];
  return (Array.isArray(rows)?rows:[]).filter(row=>typeof row.name==='string'&&row.name&&row.name!=='.emptyFolderPlaceholder')
   .map(row=>({path:`${path}/${row.name}`,type:row.id?'file':'directory'}));
 },
};
