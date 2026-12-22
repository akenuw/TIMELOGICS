const crypto = require('node:crypto');
const { prisma } = require('../config/database');
const { attendanceDate, officeHoursFor } = require('../utils/attendanceClock');
const { authorize, check, credential, period } = require('./OfflineStation');
const Attendance = require('./AttendanceService');

async function resolveSession(orgId, id, at, type) {
  const scope = {orgId,isActive:true};
  const include = {office:{include:{organization:{select:{shiftSchedules:true}}}}};
  if (!id.startsWith('schedule:')) {
    return prisma.attendanceSession.findFirst({where:{id,office:scope},include});
  }
  // Scheduled windows have no database ID until the server scheduler runs.
  const officeId = id.split(':')[1];
  const open = new Date(id.slice(10 + officeId.length));
  check(Number.isFinite(+open),'Invalid shift reference');
  const sessions = await prisma.attendanceSession.findMany({
    where:{officeId,office:scope,startTime:{gte:new Date(+open-3*3600000),lte:new Date(+open+3600000)}},include,take:2
  });
  check(sessions.length===1, 'Scheduled shift requires administrator matching');
  return sessions[0];
}

async function guardPayroll(employeeId,orgId,date) {
  const finalized=await prisma.payslipRecord.findFirst({where:{orgId,employeeId,
    status:{in:['SENT','PAID']},periodStart:{lte:date},periodEnd:{gte:date}},select:{id:true}});
  check(!finalized,'Finalized payroll needs an audited adjustment');
}

async function ingest(user, item) {
  const {grant} = await authorize(user,item.token);
  const raw = Buffer.from(item.payload,'utf8');
  const pub = crypto.createPublicKey({key:grant.key,format:'jwk'});
  check(crypto.verify('sha256',raw,{key:pub,dsaEncoding:'ieee-p1363'},Buffer.from(item.signature,'base64')),
    'Invalid station signature');
  const e = JSON.parse(item.payload);
  const {employeeId,sessionId,type,clientEventId:id} = e;
  check(grant.org===e.org && grant.device===e.device && e.anchor===grant.anchor && id===item.clientEventId &&
    /^[0-9a-f-]{36}$/.test(id) && typeof sessionId==='string' && typeof employeeId==='string' &&
    ['check_in','check_out','break_start','break_end','student_in','student_out'].includes(type) && Number.isSafeInteger(e.sequence) && e.sequence>0,'Invalid event');
  const isIn = type==='check_in';
  const eventType = isIn?'CHECK_IN':'CHECK_OUT';
  const orgId = grant.org;
  const digest = crypto.createHash('sha256').update(raw).digest('hex');
  const lookup = key => prisma.attendanceEvent.findUnique({where:{orgId_idempotencyKey:{orgId,idempotencyKey:key}}});
  const punch = isIn || type==='check_out';
  const prior = punch && await lookup(id);
  if (prior) {
    check(prior.result==='ACCEPTED' && prior.employeeId===employeeId && prior.eventType===eventType &&
      prior.actorId===user.id && prior.source==='MANUAL' &&
      (prior.networkEvidence?.digest ? prior.networkEvidence.digest===digest : prior.sessionId===sessionId),
      'Event ID conflict');
    return {status:'ALREADY_SYNCED',recordId:prior.attendanceRecordId, sessionId:prior.sessionId};
  }
  const at = new Date(e.capturedAt);
  check(+at>=grant.anchor && +at<=grant.anchor+period && +at<=Date.now()+30000 &&
    Number.isFinite(e.elapsed) && Math.abs(+at-grant.anchor-e.elapsed)<2000 && !e.clockChanged,
    'Clock requires review');
  if(!punch)return require('./KioskActions').apply(user,e,at,digest,guardPayroll);
  const employee = await Attendance._loadEmployeeForChannel(employeeId,'MANUAL',true);
  check(employee.orgId===orgId,'Employee unavailable');
  const proof = crypto.createHmac('sha256',credential(employee,grant)).update(raw).digest();
  const supplied = Buffer.from(item.proof,'base64');
  check(supplied.length===proof.length && crypto.timingSafeEqual(proof,supplied),'Offline credentials changed');
  check(!isIn || (e.model==='yunet-sface-v1' && e.liveness===true && Number.isFinite(e.score) &&
    e.score>=0.42 && e.score<=1.00001 && (!employee.faceBlockedUntil || employee.faceBlockedUntil<=at)),
    'Biometric review required');
  let parent;
  if (!isIn && e.checkInId) {
    parent = await lookup(e.checkInId);
    check(parent,'Awaiting matching check-in',425);
    check(parent.employeeId===employeeId && parent.eventType==='CHECK_IN' &&
      parent.result==='ACCEPTED' && (parent.deviceId===grant.device ||
        (!parent.networkEvidence?.offline && parent.actorId===user.id && parent.sessionId===sessionId)),'Invalid check-in reference');
  }
  const session = await resolveSession(orgId,parent?.sessionId || sessionId,at,type);
  check(session && (!employee.officeId || employee.officeId===session.officeId),'Office or shift mismatch');
  const office = session.office;
  check(['ACTIVE','ENDED'].includes(session.status),'Shift suspended or unavailable');
  const event = {
    orgId,employeeId,actorId:user.id,sessionId:session.id,source:'MANUAL',eventType,
    deviceId:grant.device,ruleVersion:'offline-station-v1',idempotencyKey:id,clientTimestamp:at,
    identityEvidence:{method:'OFFLINE_STATION',faceVerified:isIn,model:e.model || null,score:e.score ?? null},
    livenessEvidence:isIn?{method:'local-directed-motion',passed:true}:null,
    networkEvidence:{offline:true,digest,sequence:e.sequence,anchor:e.anchor,effectiveTimestamp:at.toISOString(),
      restarted:!!e.restarted}
  };
  let persist;
  if (isIn) {
    check(at>=session.startTime && (!session.endTime || at<=session.endTime) && officeHoursFor(at,office),
      'Outside the original session window');
    await Attendance._assertEmployeeMayCheckIn(employeeId,at,office.timezone);
    const date = attendanceDate(at,{...office,openingReference:session.startTime});
    await guardPayroll(employeeId,orgId,date);
    const {status,penalty} = Attendance._computeStatusAndPenalty(at,session,employee);
    persist = async tx => {
      const other = await tx.attendanceRecord.findFirst({where:{employeeId,date,sessionId:{not:session.id}}});
      check(!other,'Another shift has a record on this date');
      const record = await Attendance._persistCheckIn({employeeId,sessionId:session.id,date,
        clockInTime:at,status,penalty,checkInSource:'MANUAL',checkInRecordedById:user.id,
        deviceId:grant.device,deviceVerified:true,wifiVerified:false,shiftTypeSnapshot:employee.shiftType},tx);
      return {record,status,penalty,clockInTime:at};
    };
  } else {
    const recordId = parent?.attendanceRecordId || e.recordId;
    check(typeof recordId==='string' && recordId.length>0,'Missing check-in reference');
    const row = await prisma.attendanceRecord.findFirst({where:{id:recordId,employeeId,sessionId:session.id}});
    check(row?.clockInTime && at>row.clockInTime && at-row.clockInTime<=36*3600000,'Invalid checkout interval');
    check(!row.clockOutTime || row.isAutoCheckedOut,'Conflicting checkout');
    await guardPayroll(employeeId,orgId,row.date);
    const record = {...row,session};
    Attendance._assertCheckoutAllowed(record,at);
    const {overtimeEvaluation:ot} = await Attendance._evaluateOvertimeAtCheckout(orgId,record,at);
    persist = async tx => {
      const openBreak = await tx.breakRecord.findFirst({where:{employeeId,endTime:null,startTime:{lte:at}}});
      check(!openBreak,'Open break requires review');
      if (row.isAutoCheckedOut) {
        const adjusted = await tx.breakRecord.findFirst({where:{employeeId,startTime:{gte:row.clockInTime},
          isAutoEnded:true,endTime:{lte:row.clockOutTime}}});
        check(!adjusted,'Automatic break requires review');
      }
      const changed = await tx.attendanceRecord.updateMany({
        where:{id:row.id,updatedAt:row.updatedAt,clockOutTime:row.clockOutTime},
        data:{clockOutTime:at,checkOutSource:'MANUAL',checkOutRecordedById:user.id,
          isAutoCheckedOut:false,autoCheckoutReason:null,totalWorkHours:Number(((at-row.clockInTime)/3600000).toFixed(2)),
          overtimeMinutes:ot?.overtimeMinutes??0,overtimeEarnings:ot?.overtimeEarnings??0,
          overtimeRuleVersion:ot?.ruleVersion??null,...(ot ? {overtimeDetails:ot} : {overtimeDetails:require('@prisma/client').Prisma.DbNull})}
      });
      check(changed.count===1,'Attendance changed during upload');
      const updated = await tx.attendanceRecord.findUnique({where:{id:row.id}});
      return {record:updated,clockOutTime:at,ruleEvaluation:{overtime:ot,previousAutoCheckout:row.clockOutTime}};
    };
  }
  const result = await Attendance._executeAttendanceEvent({...event,persist});
  if (result.duplicate) {
    check((await lookup(id))?.networkEvidence?.digest===digest,'Concurrent event conflict');
  } else {
    const io = require('../sockets/io');
    const name = isIn?'attendance:checkin':'attendance:checkout';
    const payload = {sessionId:session.id,employeeId,recordId:result.record.id,offline:true};
    io.emitToAdmins(orgId,name,payload);
    io.emitToUser(employeeId,name,payload);
  }
  return {status:result.duplicate?'ALREADY_SYNCED':'SYNCED',recordId:result.record.id,sessionId:session.id};
}

exports.batch = async (user,records) => {
  check(Array.isArray(records) && records.length && records.length<=25,'Invalid batch',400);
  const results = [];
  for (const item of records) {
    const clientEventId = item?.clientEventId;
    try {
      results.push({clientEventId,...await ingest(user,item)});
    } catch (err) {
      const review = [400,401,403,404,409,422].includes(err.status);
      results.push({clientEventId,status:review?'REVIEW_REQUIRED':'RETRY',
        error:review?err.message:'Waiting to retry'});
    }
  }
  return {results};
};
