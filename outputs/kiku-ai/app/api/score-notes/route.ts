import {authorize} from '@/lib/auth';
import {readScore} from '@/lib/studio/score';
import {recordingTime} from '@/lib/studio/scorePreview';

/** Mobile uses the same ABC parser and SheetSage2 time mapping as the browser. */
export async function POST(req:Request){
 const auth=await authorize(req);
 if(auth.error)return auth.error;
 try{
  if(Number(req.headers.get('content-length'))>500000)throw Error();
  const {abc,clock,beats}=await req.json();
  if(typeof abc!=='string'||abc.length>200000)throw Error();
  const score=readScore(abc);
  const time=recordingTime(score,Array.isArray(clock)?clock:[],Array.isArray(beats)&&beats.length<=10000?beats:[]);
  return Response.json(score.notes.map(n=>[time(n.start),time(n.start+n.duration),n.pitch]));
 }catch{return Response.json({error:'Invalid score or timing.'},{status:400});}
}
