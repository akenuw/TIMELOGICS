import type { AdminUser, Dashboard, Employee, Session, BreakRecord, Student } from '../api';

export interface Lease {
  token:string; anchor:number; until:number;
  windows?: (Session & {close:Record<string,string>})[];
}
export interface Punch {
  clientEventId:string; employeeId:string; type:'check_in'|'check_out'|import('./actions').Action; breakId?:string; sessionId:string;
  capturedAt:string; sequence:number; checkInId?:string; recordId?:string;
  model?:string; score?:number; liveness?:boolean; anchor:number; device:string; org:string;
  elapsed:number; restarted:boolean; clockChanged:boolean;
}
export interface Envelope {
  event:Punch; token:string; payload:string; proof:string; signature:string; error?:string;
}
interface Box { iv:string; ciphertext:string }
export interface State {
  user:AdminUser; device:string; lease:Lease; wall:number; origin:number; monotonic:number;
  dashboard?:Dashboard; sequence:number; queue:Envelope[];
  breaks?:Record<string,{from?:string;to?:string;zone?:string;recordId?:string;last:BreakRecord|null}>;
  students?: Student[];
  studentsZone?:string;
  credentials:Record<string,{revision?:string;bcryptSalt?:string;salt:string; box:Box; attempts:number; lockedUntil:number}>;
  receipts:{time:string;status:string;id:string}[];
}
type Keys = {vault:CryptoKey; signing:CryptoKeyPair};
const scope = 'timelogic.station.scope.v2';
const encoder = new TextEncoder();
export const bytes = (s:string) => encoder.encode(s);
export function b64(buf:ArrayBuffer) {
  const data=new Uint8Array(buf);
  let binary='';
  for(let i=0;i<data.length;i+=8192) binary+=String.fromCharCode(...data.subarray(i,i+8192));
  return btoa(binary);
}
export const un64 = (s:string) => Uint8Array.from(atob(s),c=>c.charCodeAt(0));

async function database() {
  return new Promise<IDBDatabase>((resolve,reject)=>{
    // Separate from the legacy password-bearing outbox. Never replay it as trusted evidence.
    const req=indexedDB.open('timelogic_station_v2',1);
    req.onupgradeneeded=()=>req.result.createObjectStore('vault');
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
}
async function access<T>(key:string,value?:T) {
  const db=await database();
  try {
    return await new Promise<T>((resolve,reject)=>{
      const tx=db.transaction('vault',value===undefined?'readonly':'readwrite');
      const store=tx.objectStore('vault');
      const req=value===undefined?store.get(key):store.put(value,key);
      tx.oncomplete=()=>resolve(req.result);
      tx.onabort=()=>reject(tx.error || new Error('Station storage failed'));
    });
  } finally {db.close()}
}
async function deviceKeys():Promise<Keys> {
  return navigator.locks.request('tl-keys',async()=>{
    let keys=await access<Keys>('keys');
    if (!keys) {
      keys={
        vault:await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']),
        signing:await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify'])
      };
      await access('keys',keys);
    }
    return keys;
  });
}
export async function seal(key:CryptoKey,value:unknown,context:string):Promise<Box> {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:bytes(context)},key,bytes(JSON.stringify(value)));
  return {iv:b64(iv.buffer),ciphertext:b64(ciphertext)};
}
export async function openBox<T>(key:CryptoKey,box:Box,context:string):Promise<T> {
  const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:un64(box.iv),additionalData:bytes(context)},key,un64(box.ciphertext));
  return JSON.parse(new TextDecoder().decode(plain));
}
export async function publicKey() {
  return crypto.subtle.exportKey('jwk',(await deviceKeys()).signing.publicKey);
}
export async function sign(payload:string) {
  return b64(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},(await deviceKeys()).signing.privateKey,bytes(payload)));
}
export function logoutStation(){ localStorage.removeItem(scope) }
export function clock(lease:Lease) {
  return {lease,wall:Date.now(),origin:performance.timeOrigin,monotonic:performance.now()};
}
export function now(s:State) {
  const wall=Date.now()-s.wall;
  const restarted=performance.timeOrigin!==s.origin;
  const elapsed=Math.round(restarted?wall:performance.now()-s.monotonic);
  const clockChanged=wall<0 || Math.abs(wall-elapsed)>30000;
  return {elapsed,restarted,clockChanged,time:s.lease.anchor+elapsed};
}
// The clock and token must be from the same refresh, even when a live request stalls.
export function submissionTime(current:State,started:number,initial?:State){
  const source=initial??current;
  if(source.user.orgId!==current.user.orgId || source.user.id!==current.user.id || source.device!==current.device)
    throw Error('Station changed. Please retry.');
  const t=now(source);
  const delay=Math.round(performance.now()-started);
  if(delay>t.elapsed+2 || t.clockChanged || now(current).clockChanged || !current.lease.until)
    throw Error('Reconnect to verify station time and access.');
  const elapsed=Math.max(0,t.elapsed-delay);
  const time=source.lease.anchor+elapsed;
  if(time>source.lease.until)throw Error('Reconnect to refresh offline access.');
  return {...t,elapsed,time,lease:source.lease};
}
async function read(id:string) {
  const box=await access<Box>(id);
  return box?openBox<State>((await deviceKeys()).vault,box,id):undefined;
}
async function save(id:string,state:State) {
  if(localStorage.getItem(scope)!==id) throw Error('Station session changed');
  await access(id,await seal((await deviceKeys()).vault,state,id));
}
export async function activate(user:AdminUser,device:string,lease:Lease) {
  const id=[user.orgId,user.id,device].join(':');
  await navigator.locks.request('tl-station',async()=>{
    const prev=await read(id);
    localStorage.setItem(scope,id);
    // A fresh login must fetch a fresh roster before offline use.
    await save(id,{queue:prev?.queue??[],credentials:{},sequence:prev?.sequence??0,
      receipts:prev?.receipts??[],user,device,...clock(lease)});
  });
}
export async function state(){
  const id=localStorage.getItem(scope);
  if(!id || !navigator.locks)return;
  const s=await read(id);
  if(localStorage.getItem(scope)===id)return s;
}
export async function change<T>(fn:(s:State)=>T|Promise<T>) {
  return navigator.locks.request('tl-station',async()=>{
    const id=localStorage.getItem(scope);
    if(!id)throw Error('Sign in online to prepare this station');
    const s=await read(id);
    if(!s)throw Error('Station data unavailable');
    const result=await fn(s);
    await save(id,s);
    return result;
  });
}
export async function getOutboxCount(){return (await state())?.queue.length||0}
export async function offlineUser(){
  const s=await state();
  if(s && s.dashboard && now(s).time<=s.lease.until && !now(s).clockChanged) return {...s.user,isOffline:true};
}
export function overlay(emp:Employee,s:State) {
  const employee={...emp};
  for(const {event:e} of s.queue){
    if(e.employeeId!==emp.id)continue;
    if(e.type==='check_in')employee.attendance={sessionId:e.sessionId,clockInTime:e.capturedAt,clockOutTime:null,status:'PRESENT'};
    else if(e.type==='check_out')employee.attendance={...employee.attendance,clockOutTime:e.capturedAt};
  }
  return employee;
}
export async function localDashboard(sessionId?:string,search=''):Promise<Dashboard>{
  const s=await state();
  if(!s?.dashboard || now(s).time>s.lease.until || now(s).clockChanged)throw Error('Reconnect to refresh offline access');
  const time=now(s).time;
  const active=(x:Session)=>!!x.startTime && Date.parse(x.startTime)<=time && !!x.endTime && Date.parse(x.endTime)>=time;
  const activeSessions=s.dashboard.activeSessions.filter(active);
  for(const win of s.lease.windows||[]){
    if(active(win) && !activeSessions.some(x=>typeof x.office==='object' && x.office?.id===(typeof win.office==='object' && win.office?.id)))activeSessions.push(win);
  }
  const selectedSession=activeSessions.find(x=>x.id===sessionId)||activeSessions[0]||null;
  const officeId=typeof selectedSession?.office==='object'?selectedSession.office?.id:null;
  const employees=s.dashboard.employees.filter(emp=> !officeId || !emp.officeId || emp.officeId===officeId ||
    !!overlay(emp,s).attendance?.clockInTime).map(emp=>overlay(emp,s)).map(emp=>{
    if(emp.attendance?.clockOutTime && emp.attendance.sessionId!==selectedSession?.id)return {...emp,attendance:null};
    return emp;
  }).filter(e=>[e.email,e.firstName,e.lastName,e.employeeCode].some(v=>v?.toLowerCase().includes(search.toLowerCase())));
  return {...s.dashboard,employees,activeSessions,selectedSession,total:employees.length,isOffline:true,serverTime:new Date(time).toISOString()};
}
