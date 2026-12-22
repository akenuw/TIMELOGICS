// Isolated integration simulation. No database, network or real employee data.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),path=require('node:path');
const Module=require('node:module');
const resolve=Module._load;
let row=null,finalized=false;
const events=[],work=[];
const user={id:'admin',role:'ADMIN',orgId:'org1'};
const employee={id:'e1',orgId:'org1',role:'EMPLOYEE',status:'ACTIVE',checkInMethod:'BOTH',organization:{allowManualCheckIn:true},officeId:'of1',passwordHash:'dummy'};
const device={deviceId:'device1',isBound:true,boundAt:new Date(0),deviceType:'KIOSK'};
const office={id:'of1',timezone:'Africa/Lagos',openTime:'08:00',closeTime:'17:00',isActive:true,orgId:'org1',organization:{allowManualCheckIn:true}};
const session={id:'shift',officeId:'of1',office,startTime:new Date('2026-12-21T06:20Z'),endTime:new Date('2026-12-21T16:00Z'),status:'ENDED'};
const prisma={
  $transaction:fn=>fn(prisma),
  kioskDevice:{findUnique:()=>device},user:{findUnique:()=>employee},
  payslipRecord:{findFirst:()=>finalized?{id:'paid'}:null},
  leaveRequest:{findFirst:()=>null},breakRecord:{findFirst:()=>null},office:{findMany:()=>[office]},
  attendanceSession:{findFirst:()=>session,findMany:()=>[session]},
  attendanceEvent:{findUnique:({where})=>events.find(e=>e.idempotencyKey===where.orgId_idempotencyKey.idempotencyKey),
    create:({data})=>{const e={id:crypto.randomUUID(),serverTimestamp:new Date(),...data};events.push(e);return e},
    update:({where,data})=>Object.assign(events.find(e=>e.id===where.id),data)},
  attendanceRecord:{findUnique:()=>row,findFirst:({where})=>where.id?row:null,create:({data})=>row=data,
    updateMany:({data})=>{Object.assign(row,data);return {count:1}}},
  workEvent:{create:({data})=>work.push(data)}
};
const modules=path.resolve(__dirname,'../backend/node_modules');
Module._load=function(id,parent,...rest){
  if(id==='../utils/faceVerify')return {hasValidEnrolledFace:()=>true,offlineTemplate:async()=>Array(128).fill(0.1)};
 if(id==='./BreakService')return {checkBreakPolicy:async()=>({allowed:true}),_getPolicy:async()=>({breakStart:'12:00',breakEnd:'14:00'}),_overstayPenalty:()=>0};
 if(id==='../config/database')return {prisma};
  if(['../config/redis','../config/env','../config/logger','../utils/networkTime','../utils/faceVerify','./AuditService','./BreakService'].includes(id))return {};
  if(id==='../sockets/io')return {emitToUser(){},emitToAdmins(){}};
  if(id==='@prisma/client')return {Prisma:{DbNull:null}};
  if(id==='uuid')return {v4:crypto.randomUUID};
  if(['bcryptjs','jsonwebtoken'].includes(id))return resolve(require.resolve(id,{paths:[modules]}),parent,...rest);
  return resolve(id,parent,...rest);
};
process.env.KIOSK_OFFLINE_ENABLED='true';
process.env.KIOSK_OFFLINE_SECRET=crypto.randomBytes(32).toString('hex');
process.env.KIOSK_OFFLINE_ORG=user.orgId;
const source=path.resolve(__dirname,'..');
process.chdir(source);
const station=require(path.join(source,'backend/src/services/OfflineStation'));
const sync=require(path.join(source,'backend/src/services/OfflineSyncService'));
const ts=require('../PWA2.0/node_modules/typescript'), fs=require('node:fs');
const db=new Map();
global.localStorage={getItem:k=>db.get(k),setItem:(k,v)=>db.set(k,v),removeItem:k=>db.delete(k)};
global.window=new EventTarget();
Object.defineProperty(global,'navigator',{value:{onLine:true,locks:{request:(k,fn,other)=>other?other(true):fn()}}});
global.indexedDB={open(){
  const req={result:{close(){},transaction(){
    const tx={objectStore(){return {
      get(k){const result=db.get(k);queueMicrotask(()=>tx.oncomplete());return {result}},
      put(value,k){db.set(k,value);queueMicrotask(()=>tx.oncomplete());return {result:k}}
    }}};
    return tx;
  }}};
  queueMicrotask(()=>req.onsuccess());return req;
}};
function load(file,deps){
  const source=fs.readFileSync('./PWA2.0/src/offline/'+file+'.ts','utf8');
  const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.CommonJS}}).outputText;
  const out={};
  new Function('exports','require',code)(out,name=>deps[name]);return out;
}
const vault=load('db',{});
async function run(){
  let current=Date.parse('2026-12-21T06:50:00Z');
  Date.now=()=>current;
  Object.defineProperty(global,'performance',{value:{now:()=>current-1000000,timeOrigin:1000000}});
  const b=require('../PWA2.0/node_modules/bcryptjs');
  const roster=require('../backend/src/services/KioskRoster');
  const attendance=require('../backend/src/services/AttendanceService');
  employee.passwordHash=await b.hash('test-only',5);
  employee.attendanceRecords=[];
  employee.office={...office,breakStart:'12:00',breakEnd:'14:00'};
  employee.profileImageUrl='enrolled';
  prisma.user.findMany=async()=>[employee];
  const audits=new Map();
  prisma.auditLog={findUnique:({where})=>audits.get(where.id),create:({data})=>audits.set(data.id,data)};
  prisma.organization={findUnique:async()=>({hasStudents:true,offices:[office]})};
  prisma.student={findFirst:async()=>({id:'student'})};
  let visit;
  prisma.studentAttendance={findFirst:()=>visit,create:({data})=>visit=data,updateMany:({data,where})=>{
    assert.equal(where.id,visit.id);Object.assign(visit,data);return {count:1}}};
  let lunch;
  prisma.breakRecord.create=({data})=>lunch=data;
  prisma.breakRecord.updateMany=({data})=>{Object.assign(lunch,data);return {count:1}};
  prisma.attendanceRecord.update=()=>row;
  prisma.attendanceRecord.findFirst=({where,include})=>where.id&&row?(include?{...row,session,breakRecords:lunch?[lunch]:[]}:row):null;
  const lease=station.issue(user,device,await vault.publicKey());
  await vault.activate(user,device.deviceId,lease);
  let fail=true;
  const api={post:async(path,body)=>{
    if(path.endsWith('/roster'))return {data:await roster.index(user,body)};
    if(path.endsWith('/credential'))return {data:await roster.packet(user,body,attendance)};
    if(path.endsWith('/sync')){
      const data=await sync.batch(user,body.records);
      console.log(data.results.map(x=>x.error||x.status));
      if(fail){fail=false;throw Error('lost reply')}
      return {data};
    }
    throw Error('Unexpected endpoint '+path)
  }};
  const deps={'./db':vault,'../api':{api,transport:e=>e.message==='offline',getAccessToken:()=>true},
    '../biometrics/faceEngine':{runFace:async input=>{assert.equal(input.template.length,128);return 0.8}},'bcryptjs':b};
  const actions=deps['./actions']=load('actions',deps);
  const provision=deps['./roster']=load('roster',deps);
  const engine=load('attendanceEngine',deps);
  const client=load('syncEngine',deps);
  // Exercise the production online submission function with a controlled transport.
  const clientApi=load('../api',{'./config':{API_URL:'/api'},'./offline/db':vault,
    './offline/attendanceEngine':engine,'./offline/actions':actions});
  const serverTime='2026-12-21T06:50:01Z';
  global.fetch=async path=>{
    assert.equal(path,'/api/admin/manual-attendance/check-in');
    return Response.json({data:{clockInTime:serverTime}});
  };
  const live=await clientApi.manualCheckIn(employee.id,session.id,'test-only','image',[],1);
  assert.equal(live.clockInTime,serverTime);
  assert.equal(await vault.getOutboxCount(),0);
  const rows=await provision.rosterIndex(lease.token);
  const missing=await vault.change(s=>{
    s.dashboard={enabled:true,organization:{id:user.orgId,hasStudents:true},activeSessions:[JSON.parse(JSON.stringify(session))],
      employees:[{id:employee.id,officeId:office.id,hasFaceEnrolled:true}]};
    s.students=[{id:'student'}];
    return provision.applyIndex(s,rows);
  });
  await provision.prepareRoster(lease.token,missing);
  const packet=(await vault.state()).credentials.e1;
  assert.ok(packet?.revision);
  assert(!JSON.stringify(packet).includes(employee.passwordHash));
  const punch=(type,password='test-only')=>engine.capture(type,employee.id,session.id,password,['frame','frame','frame'],1,global.crypto.randomUUID(),performance.now());
  const offline=async()=>{throw Error('offline')};
  const action=(type,id,ref)=>actions.kioskAction(type,id,offline,ref);
  await assert.rejects(actions.kioskAction('student_in','student',async()=>{throw Error('denied')}),/denied/);
  await assert.rejects(punch('check_in','wrong'));
  assert.equal(await vault.getOutboxCount(),0);
  current=Date.parse('2026-12-21T06:55:12.321Z');
  const submit=()=>clientApi.manualCheckIn(employee.id,session.id,'test-only','image',['a','b','c'],1);
  global.fetch=async()=>Response.json({message:'Rejected'},{status:403});
  await assert.rejects(submit(),/Rejected/);
  assert.equal(await vault.getOutboxCount(),0);
  global.fetch=async()=>{current+=4200;throw Error('offline')};
  assert.equal((await submit()).isOffline,true);
  await action('student_in','student');
  current=Date.parse('2026-12-21T11:05:00Z');
  const start=await action('break_start',employee.id);
  await assert.rejects(punch('check_out'),/End your break/);
  current+=15*60000;
  await action('break_end',employee.id,start.id);
  await action('student_out','student');
  current=Date.parse('2026-12-21T16:10:12.321Z');
  await punch('check_out');
  assert.equal(await vault.getOutboxCount(),6);
  current+=86400000;
  await assert.rejects(client.syncOutboxNow(),/lost reply/);
  assert.equal(await vault.getOutboxCount(),6);
  await client.syncOutboxNow();
  assert.equal(await vault.getOutboxCount(),0);
  assert.equal(events.length,2);assert.equal(audits.size,4);
  assert.equal(lunch.durationMinutes,15);
  assert.equal(row.clockInTime.toISOString(),'2026-12-21T06:55:12.321Z');
  assert.equal(row.clockOutTime.toISOString(),'2026-12-21T16:10:12.321Z');
  assert.equal(visit.checkOutTime.toISOString(),'2026-12-21T11:20:00.000Z');
  await vault.change(s=>provision.applyIndex(s,[]));
  assert.equal((await vault.state()).credentials.e1,undefined);
  console.log('PASS automatic preparation, rejection, signed punches and breaks, student pair, lost reply, retry, original milliseconds and removal');
}
run().catch(e=>{console.error(e);process.exitCode=1});
