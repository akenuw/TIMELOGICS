import { api, type ActionResult, type Attendance } from '../api';
import { b64,bytes,change,submissionTime,type State,openBox,overlay,seal,sign,state,un64,type Punch } from './db';
import { hash } from 'bcryptjs';
import { runFace } from '../biometrics/faceEngine';

type Secret={key:string;template:number[]};
async function passwordKey(password:string,salt:string){
  const key=await crypto.subtle.importKey('raw',bytes(password),'PBKDF2',false,['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',iterations:600000,salt:un64(salt)},
    key,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}
export async function prepareEmployee(employeeId:string,password:string){
  const s=await state();
  if(!s)throw Error('Sign in online on an authorized kiosk with offline mode enabled.');
  const {data}=await api.post<{data:Secret}>('/admin/offline/prepare',{employeeId,password,token:s.lease.token});
  const salt=b64(crypto.getRandomValues(new Uint8Array(16)).buffer);
  const box=await seal(await passwordKey(password,salt),data,employeeId);
  await runFace({loadOnly:true});
  await change(current=>{
    if(current.user.orgId!==s.user.orgId || current.device!==s.device)throw Error('Station changed');
    current.credentials[employeeId]={box,salt,attempts:0,lockedUntil:0};
  });
  window.dispatchEvent(new Event('timelogic:outbox_changed'));
}

export async function capture(type:'check_in'|'check_out',employeeId:string,sessionId:string|undefined,
  password:string,frames:string[],direction:number,id:string,started:number,initial?:State):Promise<ActionResult>{
  const outcome=await change(async s=>{
    const t=submissionTime(s,started,initial);
    if(!s.dashboard?.enabled)throw Error('Reconnect to verify the station clock and access.');
    const emp=s.dashboard.employees.find(e=>e.id===employeeId);
    const cred=s.credentials[employeeId];
    if(!emp || !cred)throw Error('Offline access is still pending for this employee. Reconnect and check enrollment.');
    if(cred.lockedUntil>t.time)throw Error('Too many attempts. Try again in 15 minutes.');
    const checkIn=type==='check_in';
    if(checkIn && !emp.hasFaceEnrolled)throw Error('Please complete face enrollment online.');
    const attendance=overlay(emp,s).attendance as (Attendance & {id?:string;checkInId?:string})|undefined;
    const pending=s.queue.filter(x=>x.event.employeeId===employeeId);
    if(pending.some(x=>x.error))throw Error('An earlier punch needs review.');
    if(!checkIn)sessionId=attendance?.sessionId;
    if(!sessionId)throw Error('Select a shift first.');
    const windows=s.lease.windows||[];
    const session=[...s.dashboard.activeSessions,...windows].find(x=>x.id===sessionId);
    const officeId=typeof session?.office==='object'?session.office?.id:undefined;
    if(checkIn){
      if(!session?.startTime || !session.endTime || !(Date.parse(session.startTime)<=t.time && t.time<=Date.parse(session.endTime))
        || (emp.officeId && officeId!==emp.officeId))throw Error('No authorized shift at this office.');
      if(attendance?.clockInTime && (!attendance.clockOutTime || attendance.sessionId===sessionId))
        throw Error('Already checked in for this shift.');
    }else{
      if(!attendance?.clockInTime || attendance.clockOutTime)throw Error('No open check-in on this kiosk.');
      const lastBreak=s.breaks?.[employeeId]?.last;
      const lastAction=pending.slice().reverse().find(x=>x.event.type.startsWith('break_'))?.event;
      if(lastAction?lastAction.type==='break_start':lastBreak && !lastBreak.endTime)
        throw Error('End your break before checking out.');
      const start=Date.parse(attendance.clockInTime);
      const win=windows.find(w=>typeof w.office==='object' && w.office?.id===(emp.officeId||officeId)
        && Date.parse(w.startTime!)<=start && start<=Date.parse(w.endTime!));
      if(win && t.time<Date.parse(win.close[emp.shiftType||'FULL_TIME']))throw Error('Checkout opens after your scheduled shift ends.');
    }
    let secret:Secret;
    let score:number|undefined;
    try{
      const input=cred.bcryptSalt?await hash(password,cred.bcryptSalt):password;
      secret=await openBox<Secret>(await passwordKey(input,cred.salt),cred.box,employeeId);
    }catch(error){
      if(++cred.attempts>=5){cred.lockedUntil=t.time+900000;cred.attempts=0}
      return {error:error instanceof DOMException?'Incorrect offline password.':(error as Error).message};
    }
    cred.attempts=0;
    if(checkIn){
      try{
        if(frames.length!==3)throw Error('Complete the camera challenge.');
        score=await runFace({frames,template:secret.template,direction});
      }catch(error){
        return {error:(error as Error).message || 'Face verification failed. Please retry.'};
      }
    }
    const previous=pending.slice().reverse().find(x=>x.event.type==='check_in' && x.event.sessionId===sessionId)?.event;
    const e:Punch={type,employeeId,sessionId,clientEventId:id,device:s.device,org:s.user.orgId,
      anchor:t.lease.anchor,capturedAt:new Date(t.time).toISOString(),elapsed:t.elapsed,restarted:t.restarted,
      clockChanged:t.clockChanged,sequence:++s.sequence,
      ...(checkIn?{model:'yunet-sface-v1',liveness:true,score}:
        {checkInId:previous?.type==='check_in'?previous.clientEventId:attendance?.checkInId,recordId:attendance?.id})};
    if(!checkIn && !e.recordId && !e.checkInId)throw Error('Reconnect to recover the original check-in.');
    const payload=JSON.stringify(e);
    const k=await crypto.subtle.importKey('raw',un64(secret.key),{name:'HMAC',hash:'SHA-256'},false,['sign']);
    s.queue.push({event:e,payload,token:t.lease.token,signature:await sign(payload),
      proof:b64(await crypto.subtle.sign('HMAC',k,bytes(payload)))});
    return {result:{isOffline:true,...(checkIn?{clockInTime:e.capturedAt}:{clockOutTime:e.capturedAt})}};
  });
  if(!outcome.result)throw Error(outcome.error);
  window.dispatchEvent(new Event('timelogic:outbox_changed'));
  return outcome.result;
}
