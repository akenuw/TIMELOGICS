import { api, getAccessToken, getOrCreateKioskDeviceId, type AdminUser, type Dashboard } from '../api';
import { activate, change, clock, publicKey, state, type Lease } from './db';
import { runFace } from '../biometrics/faceEngine';

type Ack={clientEventId:string;recordId?:string;sessionId:string;status:string;error?:string};
function notify(name:string,detail:unknown){
  window.dispatchEvent(new CustomEvent('timelogic:'+name,{detail}));
}
import {applyIndex,prepareRoster,rosterIndex} from './roster';
import {applyAction,readStudents} from './actions';
let ready=false;
let lastError='';
export function offlineSetupError(){return lastError}
export async function ensureStationLease(user?:AdminUser){
  const existing=await state().catch(()=>undefined);
  if(existing)return existing;
  if(!user || user.role!=='ADMIN' || !getAccessToken() || !navigator.onLine)return;
  const deviceId=getOrCreateKioskDeviceId();
  const stationKey=await publicKey();
  const {data}=await api.post<{data:Lease}>('/admin/offline/activate',{deviceId,stationKey});
  await activate(user,deviceId,data);
  lastError='';
  notify('outbox_changed',{});
  return state();
}
export async function refreshStation(){
  const s=await state();
  if(!s || !getAccessToken())return;
  const {data}=await api.post<{data:Lease}>('/admin/offline/refresh',{token:s.lease.token});
  const anchor=clock(data);
  const first=await api.get<{data:Dashboard}>('/admin/manual-attendance?limit=200');
  const dashboard=first.data;
  for(let page=2;page<=(dashboard.totalPages||1);page++){
    const next=await api.get<{data:Dashboard}>('/admin/manual-attendance?limit=200&page='+page);
    dashboard.employees.push(...next.data.employees);
  }
  // Dashboard pages are scoped to a single office. Keep all authorized
  // sessions without allowing search results to replace the saved roster.
  const roster=new Map(dashboard.employees.map(emp=>[emp.id,emp]));
  for(const session of dashboard.activeSessions){
    if(session.id===dashboard.selectedSession?.id)continue;
    let page=1;
    for(;;){
      const part=await api.get<{data:Dashboard}>('/admin/manual-attendance?limit=200&sessionId='+encodeURIComponent(session.id)+'&page='+page);
      for(const emp of part.data.employees)roster.set(emp.id,emp);
      if(page++ >= (part.data.totalPages||1))break;
    }
  }
  dashboard.employees=[...roster.values()];
  const rows=await rosterIndex(data.token);
  const students=dashboard.organization.hasStudents?await readStudents().catch(()=>undefined):undefined;
  const missing=await change(current=>{
    if(current.lease.token!==s.lease.token || current.sequence!==s.sequence || current.queue.length!==s.queue.length)return;
    Object.assign(current,anchor,{dashboard,students:students?.students,studentsZone:students?.zone});
    return applyIndex(current,rows);
  });
  lastError='';
  if(missing?.length)void prepareRoster(data.token,missing).catch(()=>{});
  void loadModels().catch(()=>{});
  notify('outbox_changed',{});
}
async function loadModels(){
  if(ready)return;
  await runFace({loadOnly:true});
  ready=true;
  notify('outbox_changed',{});
}
export function faceReady(){return ready}
export async function syncOutboxNow(){
  if(!navigator.locks || !getAccessToken())return;
  return navigator.locks.request('tl-sync',{ifAvailable:true},async lock=>{
    if(!lock)return;
    let synced=0,attempted=false;
    try{
      const s=await state();
      if(!s)return;
      const blocked=new Set(s.queue.filter(x=>x.error).map(x=>x.event.employeeId));
      const waiting=s.queue.filter(x=>!x.error && !blocked.has(x.event.employeeId)).sort((a,b)=>a.event.sequence-b.event.sequence);
      if(!waiting.length)return;
      attempted=true;
      notify('sync_status',{syncing:true,pendingCount:s.queue.length});
      // Send one action per person at a time. Dependent actions wait for acknowledgement.
      while(waiting.length){
        const seen=new Set<string>();
        const group=waiting.filter(x=>{
          const subject=x.event.employeeId;
          if(seen.size>=25 || seen.has(subject) || blocked.has(subject))return false;
          seen.add(subject);
          return true;
        });
        if(!group.length)break;
        for(const x of group)waiting.splice(waiting.indexOf(x),1);
        const records=group.map(({event,token,payload,signature,proof})=>
          ({clientEventId:event.clientEventId,token,payload,signature,proof}));
        const res=await api.post<{data:{results:Ack[]}}>('/admin/offline/sync',{records});
        for(const x of group){
          const ack=res.data.results.find(a=>a.clientEventId===x.event.clientEventId);
          if(!ack?.recordId || !['SYNCED','ALREADY_SYNCED'].includes(ack.status))blocked.add(x.event.employeeId);
        }
        await change(current=>{
          if(current.user.orgId!==s.user.orgId || current.device!==s.device)return;
          for(const ack of res.data.results){
            const item=current.queue.find(x=>x.event.clientEventId===ack.clientEventId);
            if(!item || !records.some(r=>r.clientEventId===ack.clientEventId))continue;
            if(ack.status==='REVIEW_REQUIRED'){
              item.error=ack.error||'Needs review';
              continue;
            }
            if(!ack.recordId || !['SYNCED','ALREADY_SYNCED'].includes(ack.status))continue;
            const e=item.event;
            const emp=current.dashboard?.employees.find(x=>x.id===e.employeeId);
            if(e.type!=='check_in' && e.type!=='check_out')applyAction(current,e,ack.recordId);
            else if(emp){
              emp.attendance=e.type==='check_in'?{id:ack.recordId,sessionId:ack.sessionId,clockInTime:e.capturedAt}:
                {...emp.attendance,clockOutTime:e.capturedAt};
            }
            current.receipts.unshift({id:ack.clientEventId,status:ack.status,time:e.capturedAt});
            current.receipts.length=Math.min(100,current.receipts.length);
            current.queue=current.queue.filter(x=>x!==item);
            synced++;
          }
        });
      }
      return synced;
    }finally{
      if(attempted){
        notify('sync_status',{syncing:false});
        notify('sync_complete',{synced});
      }
    }
  });
}
export function startBackgroundSync(user?:AdminUser){
  let stopped=false,refreshAt=0,next=0,delay=2000;
  async function tick(){
    if(stopped || !getAccessToken() || Date.now()<next)return;
    try{
      const ensured=await ensureStationLease(user);
      if(ensured && !ready)void loadModels().catch(()=>{});
      if(await syncOutboxNow())refreshAt=0;
      if(Date.now()>=refreshAt){
        refreshAt=Date.now()+300000;
        await refreshStation();
      }
      delay=2000;
    }catch(err:any){
      const msg=String(err?.message||'');
      if(err?.status===403 && /released|unavailable|mismatch|expired|suspended/i.test(msg)){
        lastError=msg;
        await change(s=>{s.lease.until=0}).catch(()=>{});
      }else if(err?.status===401 || err?.status===403){
        lastError=msg;
      }
      next=Date.now()+delay;
      delay=Math.min(delay*2,60000);
      refreshAt=0;
      notify('outbox_changed',{});
    }
  }
  function wake(){next=0;refreshAt=0;void tick()}
  function retry(){void tick()}
  window.addEventListener('online',wake);
  window.addEventListener('pageshow',wake);
  window.addEventListener('timelogic:outbox_changed',retry);
  document.addEventListener('visibilitychange',wake);
  void state().then(s=>s && loadModels()).catch(()=>{});
  const timer=setInterval(retry,10000);
  wake();
  return ()=>{
    stopped=true;
    clearInterval(timer);
    window.removeEventListener('online',wake);
    window.removeEventListener('pageshow',wake);
    window.removeEventListener('timelogic:outbox_changed',retry);
    document.removeEventListener('visibilitychange',wake);
  };
}
