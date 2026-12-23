let worker:Worker|undefined;
let ready=false;
export function isFaceWorkerReady(){return ready}
type FaceRequest=
  | {loadOnly:true}
  | {detectOnly:true;frame:string}
  | {frames:string[];template:number[];direction:number};
type DetectReply={ok?:boolean;yaw?:number;width?:number;score?:number;error?:string};
function ensureWorker(){
  if(!worker) worker=new Worker('/face-worker.js',{type:'module'});
  return worker;
}
async function callWorker<T>(data:FaceRequest,timeoutMs:number):Promise<T>{
  return navigator.locks.request('tl-face',()=>new Promise<T>((resolve,reject)=>{
    const w=ensureWorker();
    const terminate=(message:string)=>{
      clearTimeout(timeout);
      w.terminate();
      if(worker===w){worker=undefined;ready=false;}
      reject(Error(message));
    };
    const timeout=setTimeout(()=>terminate('Face verification timed out. Please retry.'),timeoutMs);
    w.onerror=()=>terminate('Offline face engine unavailable. Reconnect to prepare it.');
    w.onmessage=({data:reply})=>{
      clearTimeout(timeout);
      resolve(reply as T);
    };
    w.postMessage(data);
  })) as Promise<T>;
}
export async function runFace(data:{loadOnly:true}|{frames:string[];template:number[];direction:number}){
  const reply=await callWorker<{ready?:boolean;score?:number;error?:string}>(data,60000);
  if('loadOnly' in data && data.loadOnly){
    if(reply.error)throw Error(reply.error);
    ready=true;
    return 0;
  }
  // Validation errors keep the warm worker & 50MB ONNX models alive for instant retry.
  ready=true;
  if(reply.error)throw Error(reply.error);
  return reply.score ?? 0;
}
export async function detectLiveFace(frame:string):Promise<DetectReply>{
  if(!ready)return {error:'not_ready'};
  return callWorker<DetectReply>({detectOnly:true,frame},5000).catch(err=>({error:err.message}));
}
