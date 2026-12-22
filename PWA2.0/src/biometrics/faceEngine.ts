let worker:Worker|undefined;
export function runFace(data:{loadOnly:true}|{frames:string[];template:number[];direction:number}){
  return navigator.locks.request('tl-face',()=>new Promise<number>((resolve,reject)=>{
    worker ||= new Worker('/face-worker.js',{type:'module'});
    const stop=(message:string)=>{
      clearTimeout(timeout);
      worker?.terminate();
      worker=undefined;
      reject(Error(message));
    };
    const timeout=setTimeout(()=>stop('Face verification timed out. Please retry.'),60000);
    worker.onerror=()=>stop('Offline face engine unavailable. Reconnect to prepare it.');
    worker.onmessage=({data})=>{
      clearTimeout(timeout);
      if(data.error)stop(data.error);
      else resolve(data.score ?? 0);
    };
    worker.postMessage(data);
  }));
}
