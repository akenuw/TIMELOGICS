import {api} from '../api';
import {change, sign, state, type State} from './db';

type Packet=State['credentials'][string];
type Row={id:string;revision:string|null;shiftBreak:NonNullable<State['breaks']>[string]};
export async function requestRoster<T>(token:string,employeeId?:string){
  const signature=await sign(JSON.stringify(['roster-v1',token,employeeId||null]));
  const path=employeeId?'credential':'roster';
  const res=await api.post<{data:T}>('/admin/offline/'+path,{token,employeeId,signature});
  return res.data;
}
export const rosterIndex=(token:string)=>requestRoster<Row[]>(token);

export function applyIndex(s:State,rows:Row[]){
  const members=new Set(s.dashboard?.employees.map(emp=>emp.id));
  const active=new Map(rows.filter(row=>members.has(row.id)).map(row=>[row.id,row]));
  s.breaks=Object.fromEntries(Array.from(active.values(),row=>[row.id,row.shiftBreak]));
  for(const [id,old] of Object.entries(s.credentials)){
    const revision=active.get(id)?.revision;
    if(!revision || old.revision!==revision)delete s.credentials[id];
  }
  return Array.from(active.values()).filter(row=>row.revision && !s.credentials[row.id]);
}

export async function prepareRoster(token:string,missing:Row[]){
  // Populate one employee at a time so the foreground kiosk stays responsive.
  await navigator.locks.request('tl-roster',async()=>{
    for(const row of missing){
      const s=await state();
      if(!s || s.lease.token!==token || !navigator.onLine)return;
      if(s.credentials[row.id]?.revision===row.revision)continue;
      try{
        const packet=await requestRoster<Packet>(token,row.id);
        if(packet.revision!==row.revision)continue;
        await change(current=>{
          if(current.lease.token!==token)return;
          const old=current.credentials[row.id];
          current.credentials[row.id]={...packet,attempts:old?.attempts||0,lockedUntil:old?.lockedUntil||0};
        });
        window.dispatchEvent(new Event('timelogic:outbox_changed'));
      }catch(error:any){
        if([401,403,429].includes(error.status)||!navigator.onLine)return;
        // Skip a missing or unreadable enrollment. Revisit it on the next refresh.
      }
    }
  });
}
