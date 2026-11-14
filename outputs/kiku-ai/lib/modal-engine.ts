import {seal,unseal} from './auth';
import {ACE15,YUE2,asFile,type Engine,type ModalApp} from './jobs';
import type {Download} from './types';

/**
 * Where a Modal app is served, and the proxy token that opens it: MODAL_ENGINE_ORIGIN
 * is the ACE-Step 1.5 app (kiku-acestep15), MODAL_YUE2_ORIGIN the YuE2-Turbo app
 * (kiku-yue2), and one MODAL_PROXY_KEY / MODAL_PROXY_SECRET pair opens both.
 * These credentials are used only by Next.js, never by the browser.
 */
export function modalEngine(model:ModalApp):{engine:Engine;headers:Record<string,string>;model:ModalApp}{
 const app=model==='yue2'?YUE2:ACE15;
 const origin=new URL((model==='yue2'?process.env.MODAL_YUE2_ORIGIN:process.env.MODAL_ENGINE_ORIGIN)||app.origin).origin;
 const key=process.env.MODAL_PROXY_KEY,secret=process.env.MODAL_PROXY_SECRET;
 if(!key||!secret)throw new Error('The Modal GPU connection is not configured.');
 return {engine:{space:app.space,origin},headers:{'Modal-Key':key,'Modal-Secret':secret},model};
}

type Ticket={owner:string;path:string;expires:number;model?:ModalApp};
const validPath=(path:string)=>(path.startsWith('/results/')||/^\/tmp\/gradio\/[a-f0-9]{64}\//.test(path))
 &&!path.split('/').includes('..')&&!/[\\\x00-\x1f]/.test(path);

/** Limit downloads to this job's result files, the Modal app that made them and the user who made the request. */
export function modalFile(engine:Engine,value:unknown,owner:string,model:ModalApp):Download|undefined{
 const file=asFile(engine,value);if(!file)return;
 const url=new URL(file.url),prefix='/gradio_api/file=';
 if(!url.pathname.startsWith(prefix))return;
 let path:string;try{path=decodeURIComponent(url.pathname.slice(prefix.length));}catch{return;}
 if(!validPath(path))return;
 const ticket=seal({owner,path,model,expires:Date.now()+24*60*60*1000} satisfies Ticket);
 return {url:'/api/modal/file?ticket='+encodeURIComponent(ticket),name:file.name};
}

export function readModalFile(ticket:string,owner:string):{path:string;model:ModalApp}|null{
 const data=unseal<Ticket>(ticket);
 return data&&data.owner===owner&&data.expires>Date.now()&&typeof data.path==='string'&&validPath(data.path)
  &&(data.model===undefined||data.model==='ace15'||data.model==='yue2')?{path:data.path,model:data.model??'ace15'}:null;
}
