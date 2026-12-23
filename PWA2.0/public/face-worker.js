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
function iou(a,b){
  const ox=Math.max(0,Math.min(a.left+a.w,b.left+b.w)-Math.max(a.left,b.left));
  const oy=Math.max(0,Math.min(a.top+a.h,b.top+b.h)-Math.max(a.top,b.top));
  const inter=ox*oy;
  return inter/Math.max(1e-6,a.w*a.h+b.w*b.h-inter);
}
function detect(out){
  const raw=[];
  for(const stride of [8,16,32]){
    const cls=out['cls_'+stride].data, obj=out['obj_'+stride].data;
    const boxes=out['bbox_'+stride].data, kps=out['kps_'+stride].data;
    const width=640/stride;
    for(let i=0;i<cls.length;i++){
      const score=Math.sqrt(Math.max(0,cls[i])*Math.max(0,obj[i]));
      if(!(score>=0.50))continue;
      const x=i%width,y=Math.floor(i/width);
      const w=Math.exp(boxes[i*4+2])*stride,h=Math.exp(boxes[i*4+3])*stride;
      const left=(x+boxes[i*4])*stride-w/2, top=(y+boxes[i*4+1])*stride-h/2;
      const points=Array.from({length:5},(_,j)=>[
        (x+kps[i*10+2*j])*stride,(y+kps[i*10+2*j+1])*stride]);
      raw.push({score,left,top,w,h,area:w*h,points});
    }
  }
  raw.sort((a,b)=>b.score-a.score);
  // Standard NMS so overlapping anchors for the same face never trigger multi-face rejection.
  const kept=[];
  for(const cand of raw){
    if(kept.every(k=>iou(cand,k)<0.3))kept.push(cand);
  }
  if(!kept.length)throw Error('No face detected. Face the camera directly in good light.');
  // Pick the largest foreground face (matches online deepface-service/app.py behavior).
  kept.sort((a,b)=>b.area-a.area);
  const primary=kept[0];
  if(primary.w<70)throw Error('Move closer and keep your whole face visible.');
  // Only reject when another similarly-sized prominent person stands right next to the user.
  for(const other of kept.slice(1)){
    if(other.area>=primary.area*0.45 && other.score>=0.65)
      throw Error('Only one person should be in front of the camera.');
  }
  return primary;
}
function yawOf(points){
  const [left,right,nose]=points;
  const span=right[0]-left[0];
  if(Math.abs(span)<1e-3)throw Error('Keep your face upright in the frame.');
  return (nose[0]-(left[0]+right[0])/2)/span;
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
async function decodeFrame(url){
  const parts=String(url).split(',');
  const mimeMatch=parts[0].match(/data:([^;]+)/);
  const mime=mimeMatch?mimeMatch[1]:'image/jpeg';
  const bytes=Uint8Array.from(atob(parts[1]||parts[0]),c=>c.charCodeAt(0));
  return createImageBitmap(new Blob([bytes],{type:mime}));
}
async function runDetect(frame,detector){
  const canvas=new OffscreenCanvas(640,640);
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  const scale=640/Math.max(frame.width,frame.height);
  ctx.drawImage(frame,0,0,frame.width*scale,frame.height*scale);
  const primary=detect(await detector.run({input:tensor(ctx,640,false)}));
  return {primary,scale,canvas};
}
async function matchFace(frame,primary,scale,recognizer,template,strict){
  const faceCanvas=new OffscreenCanvas(112,112);
  const face=faceCanvas.getContext('2d',{willReadFrequently:true});
  face.imageSmoothingEnabled=true;
  face.imageSmoothingQuality='high';
  // Align directly from the original frame for maximum sharpness on webcam captures.
  const origPts=primary.points.map(([px,py])=>[px/scale,py/scale]);
  align(origPts,face);
  face.drawImage(frame,0,0);
  const vector=(await recognizer.run({data:tensor(face,112,true)})).fc1.data;
  const norm=Math.hypot(...vector)||1e-9;
  const score=template.reduce((sum,value,i)=>sum+value*(vector[i]/norm),0);
  const l2=Math.hypot(...template.map((value,i)=>value-(vector[i]/norm)));
  const minScore=strict?0.42:0.28;
  const maxL2=strict?1.08:1.22;
  if(!(score>=minScore && l2<=maxL2)){
    throw Error(strict
      ?'Face did not match your enrollment. Move closer in good light and look straight.'
      :'Keep your face clearly visible during the head turn.');
  }
  return {score,l2};
}
self.onmessage=async ({data})=>{
  try{
    engines ||= Promise.all([session(['yunet.onnx']),session(['sface.0','sface.1'])]);
    const [detector,recognizer]=await engines;
    if(data.loadOnly){self.postMessage({ready:true});return;}
    if(data.detectOnly){
      const frame=await decodeFrame(data.frame);
      try{
        const {primary}=await runDetect(frame,detector);
        self.postMessage({ok:true,yaw:yawOf(primary.points),width:primary.w,score:primary.score});
      }finally{frame.close();}
      return;
    }
    const frames=data.frames;
    if(!Array.isArray(frames) || frames.length!==3)throw Error('Complete the camera challenge.');
    if(![-1,1].includes(data.direction))throw Error('Invalid verification direction. Please retry.');
    const samples=[];
    for(let i=0;i<frames.length;i++){
      const frame=await decodeFrame(frames[i]);
      try{
        const {primary,scale}=await runDetect(frame,detector);
        const strict=i!==1; // Strict dual-metric identity on frontal frames; profile-tolerant on turned frame.
        const match=await matchFace(frame,primary,scale,recognizer,data.template,strict);
        samples.push({...match,yaw:yawOf(primary.points)});
      }finally{frame.close();}
    }
    const [first,middle,last]=samples;
    const turned=(middle.yaw-first.yaw)*data.direction;
    const returned=(middle.yaw-last.yaw)*data.direction;
    const recentered=Math.abs(last.yaw-first.yaw);
    if(!(turned>=0.06 && returned>=0.04 && recentered<=0.14)){
      throw Error('Turn slightly in the requested direction, then look straight at the camera.');
    }
    // Report the minimum strict frontal score (guaranteed >= 0.42 for backend verification).
    self.postMessage({score:Math.min(first.score,last.score)});
  }catch(error){
    self.postMessage({error:error?.message || 'Offline verification unavailable'});
  }
};
