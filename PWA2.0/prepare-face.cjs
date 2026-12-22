// Run at build time. The runtime is served from the station's own origin.
const fs=require('node:fs');
const path=require('node:path');
const output=path.join(__dirname,'public','face-v1');
const models=path.join(__dirname,'..','deepface-service','models');
const dist=path.join(__dirname,'node_modules','onnxruntime-web','dist');
if(!fs.existsSync(dist))throw Error('Install dependencies with npm ci before building the PWA.');
fs.mkdirSync(output,{recursive:true});
for(const name of ['ort.wasm.min.mjs','ort-wasm-simd-threaded.wasm','ort-wasm-simd-threaded.mjs']){
  fs.copyFileSync(path.join(dist,name),path.join(output,name));
}
const model=fs.readFileSync(path.join(models,'face_recognition_sface.onnx'));
if(model.length!==38696353)throw Error('Missing or unexpected SFace model');
fs.copyFileSync(path.join(models,'face_detection_yunet.onnx'),path.join(output,'yunet.onnx'));
const half=Math.ceil(model.length/2);
fs.writeFileSync(path.join(output,'sface.0'),model.subarray(0,half));
fs.writeFileSync(path.join(output,'sface.1'),model.subarray(half));
