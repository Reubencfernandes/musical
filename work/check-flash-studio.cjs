// Run from outputs/kiku-ai with Playwright on NODE_PATH and an ABC fixture argument.
const fs=require("node:fs"),path=require("node:path"),{chromium}=require("playwright");
const ts=require(path.resolve('node_modules/typescript'));
const src={};
for(const name of ['lib/studio/score','lib/engrave','lib/studio/model','lib/studio/models','lib/studio/audio','lib/studio/waveform','lib/studio/scorePreview','lib/jobs','components/studio/useJobs']){
 src[name]=ts.transpile(fs.readFileSync(name+'.ts','utf8'),{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022});
}
(async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio']});
 try{
 const page=await browser.newPage();
 await page.route('http://localhost/**',r=>r.fulfill({contentType:'text/html',body:'<main></main>'}));
 await page.goto('http://localhost/');
 console.log(await page.evaluate(async({src,abc})=>{
  window.process={env:{}};
  const check=(v,msg)=>{if(!v)throw Error(msg)};
  const modules={react:{useState:v=>[v,()=>{}],useCallback:f=>f,useRef:current=>({current}),useEffect:f=>f()}};
  const load=name=>{
   if(modules[name])return modules[name];
   check(src[name],'Unknown module '+name);
   const exp=modules[name]={};
   new Function('require','exports',src[name])(n=>load(n.startsWith('@/')?n.slice(2):n.startsWith('.')?new URL(n,'http://localhost/'+name).pathname.slice(1):n),exp);
   return exp;
  };
  const {JOBS,route,ENGINE,FLASH}=load('lib/jobs');
  for(const kind of ['song','cover','instrumental','plan','part']){
   const spec=JOBS[kind],input={style:'rock',lyrics:'test',instrument:'bass',voice:'play',abc};
   check(route(spec,input).engine===FLASH&&spec.endpoint==='/flash',kind);
   check(route(spec,{model:'yue2'}).error&&route(spec,{model:'ace1'}).error,'old model');
   const built=spec.build(input,'flash');
   check(!built.error,built.error);
   check(JSON.parse(built.args()[0]).kind===kind,'request');
  }
  check(route(JOBS.score,{}).engine===ENGINE,'SheetSage');
  const {readScore}=load('lib/studio/score'),doc=readScore(abc);
  const clock=Array.from({length:doc.bars.length+1},(_,i)=>.2+2.4*i);
  modules['lib/studio/engine']={wavFile:()=>new Blob(),runJob:async()=>({abc,summary:{clock,beats:[],lyrics:''}})};
  const {useJobs}=load('components/studio/useJobs'),{renderMix}=load('lib/studio/audio');
  const source=new AudioBuffer({numberOfChannels:1,length:24*24000,sampleRate:24000});
  source.getChannelData(0).fill(.035);
  const buffers=new Map([['src',source]]);
  let project={key:'',bpm:90,chords:[],tracks:[{id:'t',volume:1,pan:0,mute:false,solo:false}],clips:[{id:'a',trackId:'t',start:4,buffer:'src',offset:0,duration:24}]};
  const jobs=useJobs({buffers,project:()=>project,commit:fn=>{project=fn(project)}});
  await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error('transcription did not finish')),6000);
   jobs.readScore({range:{start:5,end:27,tracks:['t']},clips:[]},{timeline:true,words:false},()=>{clearTimeout(timer);resolve()});
  });
  check(project.clips.length===2&&project.clips[1].start===5&&project.clips[1].duration===22,'placement');
  check(project.clips[1].score.abc===abc&&!project.tracks[0].mute&&!project.tracks[1].mute,'non destructive');
  const mix=async()=> (await renderMix(project,buffers,{start:5,end:27})).getChannelData(0);
  const both=await mix();project.tracks[1].mute=true;const only=await mix();
  project.tracks[1].mute=false;project.tracks[1].solo=true;const solo=await mix();
  check(only[5000]>.01&&solo.some(v=>v>.04)&&both.every((v,i)=>Math.abs(v-only[i]-solo[i])<.0001),'mix, mute or solo');
  return {notes:doc.notes.length,first:solo.findIndex(v=>Math.abs(v)>.001)/44100,tracks:project.tracks.length,passed:true};
 },{src,abc:fs.readFileSync(process.argv[2],'utf8')}));
 }finally{await browser.close()}
})();
