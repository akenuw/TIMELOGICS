const {prisma}=require('../config/database');
const {dateOnly,zonedParts}=require('../utils/attendanceClock');
const {check}=require('./OfflineStation');
const Breaks=require('./BreakService');
const Students=require('./StudentAttendanceService');
const Work=require('./WorkEventService');

async function student(tx,user,e,at,org){
  const studentId=e.employeeId;
  const found=await tx.student.findFirst({where:{id:studentId,orgId:user.orgId,status:'ACTIVE',createdAt:{lte:at}}});
  check(found,'Student unavailable');
  const date=dateOnly(at,org.offices[0]?.timezone||org.timezone);
  if(e.type==='student_in'){
    const previous=await tx.studentAttendance.findFirst({where:{studentId,OR:[{date},{checkOutTime:null}]}});
    check(!previous,'Student attendance already exists');
    return tx.studentAttendance.create({data:{id:e.clientEventId,studentId,date,checkInTime:at,checkedInById:user.id}});
  }
  check(e.recordId,'Missing student check-in');
  const changed=await tx.studentAttendance.updateMany({where:{studentId,id:e.recordId,checkOutTime:null,
    checkInTime:{lte:at}},data:{checkOutTime:at,checkedOutById:user.id}});
  check(changed.count===1,'Student check-in conflict');
  return {id:e.recordId};
}
async function employeeBreak(tx,user,e,at,policy,guardPayroll){
  const employeeId=e.employeeId;
  let recordId=e.recordId;
  if(e.checkInId){
    const parent=await tx.attendanceEvent.findUnique({where:{orgId_idempotencyKey:{orgId:user.orgId,idempotencyKey:e.checkInId}}});
    check(parent,'Waiting for check-in',425);
    check(parent.eventType==='CHECK_IN' && parent.employeeId===employeeId && parent.result==='ACCEPTED','Check-in mismatch');
    recordId=parent.attendanceRecordId;
  }
  check(recordId,'Missing attendance reference');
  const row=await tx.attendanceRecord.findFirst({where:{id:recordId,employeeId,employee:{orgId:user.orgId,status:'ACTIVE'},
    clockInTime:{lte:at},clockOutTime:null},include:{session:{include:{office:true}},breakRecords:true}});
  check(row && row.session.office?.orgId===user.orgId,'Shift no longer open');
  await guardPayroll(employeeId,user.orgId,row.date);
  const office=row.session.office;
  const zone=office.timezone;
  const start=e.type==='break_start';
  let record;
  if(start){
    const parts=zonedParts(at,zone);
    const minutes=parts.hour*60+parts.minute;
    const minute=value=>Number(value.slice(0,2))*60+Number(value.slice(3,5));
    check(policy?.breakStart && policy?.breakEnd && minute(policy.breakStart)<=minutes &&
      minutes<minute(policy.breakEnd),'Outside department break window');
    check(!row.breakRecords.length && (await Breaks.checkBreakPolicy(employeeId,policy,[],'LUNCH')).allowed,'Break limit reached');
    record=await tx.breakRecord.create({data:{id:e.clientEventId,employeeId,attendanceRecordId:recordId,
      breakType:'LUNCH',startedByAdmin:true,startTime:at}});
  }else{
    const prior=row.breakRecords.find(r=>r.id===e.breakId && !r.endTime);
    check(prior && at>=prior.startTime,'Break has changed');
    const durationMinutes=Math.floor((at-prior.startTime)/60000);
    const penalty=Breaks._overstayPenalty(prior.startTime,at,policy,zone,office);
    const changed=await tx.breakRecord.updateMany({where:{id:prior.id,endTime:null},data:{durationMinutes,penalty,endTime:at}});
    check(changed.count===1,'Break already closed');
    await tx.attendanceRecord.update({where:{id:recordId},data:{totalBreakMinutes:{increment:durationMinutes}}});
    record={...prior,penalty,durationMinutes,endTime:at};
  }
  await Work.record({db:tx,orgId:user.orgId,actorId:user.id,employeeId,type:e.type.toUpperCase(),occurredAt:at,
    source:'ADMIN',sessionId:row.sessionId,deviceId:e.device,ruleVersion:'break-office-v1',sourceType:'BreakRecord',
    sourceId:record.id,dedupeKey:'offline-break:'+e.clientEventId,metadata:{offline:true,record}});
  return record;
}
exports.apply=async (user,e,at,digest,guardPayroll)=>{
  const id='kiosk:'+user.orgId+':'+e.clientEventId;
  const prior=await prisma.auditLog.findUnique({where:{id}});
  if(prior){
    check(prior.actorId===user.id && prior.details?.digest===digest,'Station action conflict');
    return {status:'ALREADY_SYNCED',recordId:prior.targetId};
  }
  const isStudent=e.type.startsWith('student_');
  const org=isStudent?await Students._organization(user.orgId):null;
  if(!isStudent){
    const emp=await require('./AttendanceService')._loadEmployeeForChannel(e.employeeId,'MANUAL');
    check(emp.orgId===user.orgId,'Office mismatch');
  }
  const policy=isStudent?null:await Breaks._getPolicy(e.employeeId);
  const result=await prisma.$transaction(async tx=>{
    const row=isStudent?await student(tx,user,e,at,org):await employeeBreak(tx,user,e,at,policy,guardPayroll);
    const actor=await tx.user.findUnique({where:{id:user.id},select:{email:true}});
    await tx.auditLog.create({data:{id,actorId:user.id,actorEmail:actor.email,actorRole:user.role,
      action:e.type.toUpperCase(),targetId:row.id,targetType:isStudent?'StudentAttendance':'BreakRecord',
      details:{orgId:user.orgId,deviceId:e.device,digest,effectiveTime:at.toISOString(),offline:true}}});
    return row;
  },{isolationLevel:'Serializable'});
  require('../sockets/io').emitToAdmins(user.orgId,'attendance:updated',{type:e.type,recordId:result.id});
  return {status:'SYNCED',recordId:result.id};
};
