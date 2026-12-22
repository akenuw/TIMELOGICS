import { api,transport,type Student,type BreakRecord } from '../api';
import { change,now,submissionTime,overlay,sign,state,type Punch,type State } from './db';

export type Action='student_in'|'student_out'|'break_start'|'break_end';
function checkState(s:State|undefined){
  if(!s || !s.dashboard?.enabled || now(s).clockChanged || now(s).time>s.lease.until)
    throw Error('Reconnect to refresh this station.');
  return s;
}
export function applyAction(s:State,e:Punch,id:string){
  if(e.type==='student_in'||e.type==='student_out'){
    const person=s.students?.find(x=>x.id===e.employeeId);
    if(e.type==='student_out' && !person?.todayAttendance)return;
    if(person)person.todayAttendance=e.type==='student_in'?{id,checkInTime:e.capturedAt}:
      {...person.todayAttendance!,checkOutTime:e.capturedAt};
  }else if(e.type==='break_start'||e.type==='break_end'){
    const info=s.breaks?.[e.employeeId];
    if(info)info.last=e.type==='break_start'?{id,employeeId:e.employeeId,startTime:e.capturedAt,breakType:'LUNCH'}:
      {...info.last!,id,endTime:e.capturedAt};
  }
}
export function pendingView(s:State){
  const copy=structuredClone(s);
  for(const {event:e} of copy.queue)applyAction(copy,e,e.clientEventId);
  return copy;
}
export async function studentList(search:string){
  const s=await state().catch(()=>undefined);
  let list:Student[]|undefined;
  let live=false;
  try{
    const result=await readStudents(search);
    list=result.students;
    live=true;
    if(s && !search)await change(current=>{current.students=result.students;current.studentsZone=result.zone}).catch(()=>{});
  }catch(err){
    if(!transport(err))throw err;
    list=checkState(s).students;
    if(!list)throw Error('Student directory is not cached yet.');
  }
  if(!s || (live && !s.queue.some(x=>x.event.type.startsWith('student_'))))return {students:list};
  const view=pendingView({...s,students:list});
  if(live)return {students:view.students!};
  const day=new Intl.DateTimeFormat('en-CA',{timeZone:s.studentsZone||s.dashboard?.organization.timezone||'Africa/Lagos'});
  const students=view.students!.filter(p=>[p.firstName,p.lastName,p.studentCode,p.className].some(
    x=>x?.toLowerCase().includes(search.toLowerCase()))).map(p=>{
      const visit=p.todayAttendance;
      if(visit?.checkOutTime && visit.checkInTime && day.format(Date.parse(visit.checkInTime))!==day.format(now(s).time))
        return {...p,todayAttendance:null};
      return p;
    });
  return {students};
}
export async function readStudents(search=''){
  const students:Student[]=[];
  let zone:string|undefined;
  for(let page=1;;page++){
    const query=new URLSearchParams({limit:'200',status:'ACTIVE',search,page:String(page)});
    const {data}=await api.get<{data:{students:Student[];totalPages:number;organization?:{offices?:{timezone:string}[];timezone:string}}}>('/admin/students?'+query);
    zone=data.organization?.offices?.[0]?.timezone||data.organization?.timezone;
    students.push(...data.students.map(({id,firstName,lastName,studentCode,className,status,todayAttendance})=>({
      id,firstName,lastName,studentCode,className,status,todayAttendance:todayAttendance?{id:todayAttendance.id,
        checkInTime:todayAttendance.checkInTime,checkOutTime:todayAttendance.checkOutTime}:null})));
    if(page>=(data.totalPages||1))return {students,zone};
  }
}
export async function cachedBreak(id:string){
  const s=await state();
  if(!s)return null;
  const last=pendingView(checkState(s)).breaks?.[id]?.last;
  return last && !last.endTime?last:null;
}
type Visit=NonNullable<Student['todayAttendance']>;
export async function kioskAction<T extends BreakRecord|Visit>(type:Action,id:string,online:()=>Promise<T>,breakId?:string):Promise<T & {isOffline?:boolean}>{
  const started=performance.now();
  const initial=await state().catch(()=>undefined);
  const student=type.startsWith('student');
  if(!initial?.queue.some(x=>x.event.employeeId===id)){
    try{
      const result=await online();
      if(initial)await change(s=>{
        if(s.user.orgId!==initial.user.orgId)return;
        if(student){
          const person=s.students?.find(p=>p.id===id);
          if(person)person.todayAttendance=result as Visit;
        }else if(s.breaks?.[id])s.breaks[id].last=result as BreakRecord;
      }).catch(()=>{});
      return result;
    }catch(err){if(!transport(err))throw err}
  }
  const result=await change(async s=>{
    checkState(s);
    const t=submissionTime(s,started,initial);
    const at=t.time;
    const view=pendingView(s);
    const queued=s.queue.filter(x=>x.event.employeeId===id);
    if(queued.some(x=>x.error))throw Error('An earlier action requires review.');
    const e:Punch={type,employeeId:id,sessionId:'student',clientEventId:crypto.randomUUID(),device:s.device,
      org:s.user.orgId,anchor:t.lease.anchor,sequence:++s.sequence,capturedAt:new Date(at).toISOString(),
      elapsed:t.elapsed,restarted:t.restarted,clockChanged:t.clockChanged};
    if(student){
      const person=view.students?.find(p=>p.id===id && p.status!=='INACTIVE');
      if(!person || !s.dashboard?.organization.hasStudents)throw Error('Student unavailable on this station.');
      const visit=person.todayAttendance;
      if(type==='student_in'){
        const day=new Intl.DateTimeFormat('en-CA',{timeZone:s.studentsZone||'Africa/Lagos'});
        if(visit?.checkInTime && (!visit.checkOutTime || day.format(Date.parse(visit.checkInTime))===day.format(at)))
          throw Error('Attendance already recorded for this student.');
      }else{
        if(!visit?.id || visit.checkOutTime)throw Error('No student check-in to close.');
        e.recordId=visit.id;
      }
    }else{
      const emp=s.dashboard?.employees.find(p=>p.id===id);
      const att=emp && overlay(emp,s).attendance;
      const policy=view.breaks?.[id];
      if(!policy || !att?.sessionId || !att.clockInTime || att.clockOutTime)throw Error('Open attendance required.');
      e.sessionId=att.sessionId;
      e.recordId=att.id;
      e.checkInId=queued.map(x=>x.event).reverse().find(x=>x.type==='check_in')?.clientEventId;
      if(!e.recordId&&!e.checkInId)throw Error('Reconnect to confirm your shift.');
      if(type==='break_start'){
        const local=new Intl.DateTimeFormat('en-GB',{hour:'2-digit',minute:'2-digit',hourCycle:'h23',
          timeZone:policy.zone||s.dashboard?.organization.timezone||'Africa/Lagos'}).format(at);
        if(!policy.from||!policy.to||local<policy.from||local>=policy.to)throw Error('Outside the scheduled break window.');
        if(policy.last && (!policy.last.endTime || Date.parse(policy.last.startTime||'')>=Date.parse(att.clockInTime)))
          throw Error('Break already recorded for this shift.');
      }else{
        if(!policy.last || policy.last.endTime || policy.last.id!==breakId)throw Error('Break has already changed.');
        e.breakId=breakId;
      }
    }
    const payload=JSON.stringify(e);
    s.queue.push({event:e,payload,signature:await sign(payload),token:t.lease.token,proof:''});
    applyAction(view,e,breakId || (type==='student_out'?e.recordId!:e.clientEventId));
    const saved=student?view.students?.find(p=>p.id===id)?.todayAttendance:view.breaks?.[id]?.last;
    if(!saved)throw Error('Unable to confirm the stored action.');
    return {...saved as T,isOffline:true};
  });
  window.dispatchEvent(new Event('timelogic:outbox_changed'));
  return result;
}
