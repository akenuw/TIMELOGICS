import * as ort from './face-v1/ort.wasm.min.mjs';
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = new URL('./face-v1/',self.location.href).href;

async function session(files) {
  const parts=await Promise.all(files.map(async name=>{
    const res=await fetch('./face-v1/'+name);
    if(!res.ok)throw Error('Face model missing');
    return res.arrayBuffer();
  }));
  return ort.InferenceSession.create(await new Blob(parts).arrayBuffer(),{executionProviders:['wasm']});
}
let engines;
function tensor(ctx,n,rgb) {
  const pixels=ctx.getImageData(0,0,n,n).data;
  const size=n*n, input=new Float32Array(size*3);
  for(let i=0;i<size;i++){
    input[i]=pixels[4*i+(rgb?0:2)];
    input[size+i]=pixels[4*i+1];
    input[2*size+i]=pixels[4*i+(rgb?2:0)];
  }
  return new ort.Tensor('float32',input,[1,3,n,n]);
}
function detect(out){
  const candidates=[];
  for(const stride of [8,16,32]){
    const cls=out['cls_'+stride].data, obj=out['obj_'+stride].data;
    const boxes=out['bbox_'+stride].data, kps=out['kps_'+stride].data;
    const width=640/stride;
    for(let i=0;i<cls.length;i++){
      const score=Math.sqrt(Math.max(0,cls[i])*Math.max(0,obj[i]));
      if(!(score>=0.60))continue;
      const x=i%width,y=Math.floor(i/width);
      const w=Math.exp(boxes[i*4+2])*stride,h=Math.exp(boxes[i*4+3])*stride;
      const left=(x+boxes[i*4])*stride-w/2, top=(y+boxes[i*4+1])*stride-h/2;
      const points=Array.from({length:5},(_,j)=>[
        (x+kps[i*10+2*j])*stride,(y+kps[i*10+2*j+1])*stride]);
      candidates.push({score,left,top,w,h,points});
    }
  }
  candidates.sort((a,b)=>b.score-a.score);
  const a=candidates[0];
  if(!a || a.w<90)throw Error('Move closer and keep your whole face visible.');
  for(const b of candidates.slice(1)){
    const overlap=(x,w,y,v)=>Math.max(0,Math.min(x+w,y+v)-Math.max(x,y));
    const intersection=overlap(a.left,a.w,b.left,b.w)*overlap(a.top,a.h,b.top,b.h);
    if(intersection/(a.w*a.h+b.w*b.h-intersection)<0.3)throw Error('Only one face should be visible.');
  }
  return a.points;
}
// Least-squares similarity transform to OpenCV FaceRecognizerSF landmarks.
function align(points,ctx){
  const target=[[38.2946,51.6963],[73.5318,51.5014],[56.0252,71.7366],[41.5493,92.3655],[70.7299,92.2041]];
  const mean=(p,i)=>p.reduce((sum,q)=>sum+q[i],0)/5;
  const x=mean(points,0),y=mean(points,1),u=mean(target,0),v=mean(target,1);
  let dot=0,cross=0,norm=0;
  points.forEach(([px,py],i)=>{
    const dx=px-x,dy=py-y,du=target[i][0]-u,dv=target[i][1]-v;
    norm+=dx*dx+dy*dy;dot+=dx*du+dy*dv;cross+=dx*dv-dy*du;
  });
  const a=dot/norm,b=cross/norm;
  ctx.setTransform(a,b,-b,a,u-a*x+b*y,v-b*x-a*y);
}

async function sample(url,detector,recognizer,template){
  const image=Uint8Array.from(atob(url.split(',')[1]),c=>c.charCodeAt(0));
  const frame=await createImageBitmap(new Blob([image],{type:'image/jpeg'}));
  const canvas=new OffscreenCanvas(640,640);
  const ctx=canvas.getContext('2d');
  const scale=640/Math.max(frame.width,frame.height);
  ctx.drawImage(frame,0,0,frame.width*scale,frame.height*scale);
  frame.close();
  const points=detect(await detector.run({input:tensor(ctx,640,false)}));
  const face=new OffscreenCanvas(112,112).getContext('2d');
  align(points,face);
  face.drawImage(canvas,0,0);
  const vector=(await recognizer.run({data:tensor(face,112,true)})).fc1.data;
  const norm=Math.hypot(...vector);
  const score=template.reduce((sum,value,i)=>sum+value*vector[i]/norm,0);
  const l2=Math.hypot(...template.map((value,i)=>value-vector[i]/norm));
  if(!(score>=0.42 && l2<=1.08))throw Error('Face did not match your enrollment.');
  const [left,right,nose]=points;
  return {score,yaw:(nose[0]-(left[0]+right[0])/2)/(right[0]-left[0])};
}
self.onmessage=async ({data})=>{
  try{
    engines ||= Promise.all([session(['yunet.onnx']),session(['sface.0','sface.1'])]);
    const [detector,recognizer]=await engines;
    if(data.loadOnly){self.postMessage({ready:true});return}
    const samples=[];
    for(const frame of data.frames)samples.push(await sample(frame,detector,recognizer,data.template));
    const [first,middle,last]=samples;
    if(!([-1,1].includes(data.direction) && (middle.yaw-first.yaw)*data.direction>0.09 &&
      (middle.yaw-last.yaw)*data.direction>0.07 && Math.abs(last.yaw-first.yaw)<0.12))
      throw Error('Turn in the requested direction, then return to center.');
    self.postMessage({score:Math.min(...samples.map(s=>s.score))});
  }catch(error){self.postMessage({error:error.message || 'Offline verification unavailable'});}
};
