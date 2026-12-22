const crypto=require('node:crypto');
const {promisify}=require('node:util');
const {authorize,credential,check}=require('./OfflineStation');
const {offlineTemplate,hasValidEnrolledFace}=require('../utils/faceVerify');
const {prisma}=require('../config/database');
const bcrypt=require('bcryptjs');

// Only the station bound at login can request an offline credential envelope.
// The bcrypt comparison value is never returned or saved on the kiosk.
async function access(user,body) {
  const {grant}=await authorize(user,body.token);
  check(Date.now()-grant.anchor<15*60000,'Refresh station authorization',401);
  const publicKey=crypto.createPublicKey({key:grant.key,format:'jwk'});
  const text=JSON.stringify(['roster-v1',body.token,body.employeeId||null]);
  check(crypto.verify('sha256',Buffer.from(text),{key:publicKey,dsaEncoding:'ieee-p1363'},
    Buffer.from(body.signature||'','base64')),'Station signature required',403);
  return grant;
}
const version=(emp,grant)=>crypto.createHash('sha256').update(credential(emp,grant)).digest('hex');

exports.index=async (user,body)=>{
  const grant=await access(user,body);
  const employees=await prisma.user.findMany({where:{orgId:grant.org,status:'ACTIVE',role:'EMPLOYEE',
    checkInMethod:{in:['BOTH','MANUAL']},organization:{allowManualCheckIn:true}},
    select:{id:true,officeId:true,passwordHash:true,profileImageUrl:true,shiftType:true,
      faceBlockedUntil:true,faceEncodingData:true,department:{select:{breakPolicy:{select:{breakStart:true,breakEnd:true}}}},
      office:{select:{timezone:true,breakStart:true,breakEnd:true}},
      attendanceRecords:{where:{clockInTime:{not:null},clockOutTime:null},take:1,orderBy:{clockInTime:'desc'},
        select:{id:true,breakRecords:{orderBy:{startTime:'desc'},take:1,select:{id:true,startTime:true,endTime:true,breakType:true}}}}}});
  return employees.map(emp=>{
    const open=emp.attendanceRecords[0];
    const policy=emp.department?.breakPolicy||emp.office;
    return {id:emp.id,revision:hasValidEnrolledFace(emp) && !(emp.faceBlockedUntil>new Date())?version(emp,grant):null,
      shiftBreak:{from:policy?.breakStart,to:policy?.breakEnd,zone:emp.office?.timezone,recordId:open?.id,
        last:open?.breakRecords[0]||null}};
  });
};

exports.packet=async (user,body,service)=>{
  const grant=await access(user,body);
  const emp=await service._loadEmployeeForChannel(body.employeeId,'MANUAL',true);
  check(emp.orgId===grant.org && hasValidEnrolledFace(emp) && !(emp.faceBlockedUntil>new Date()),'Enrollment unavailable',422);
  const template=await offlineTemplate(emp);
  const salt=crypto.randomBytes(16);
  const iv=crypto.randomBytes(12);
  const key=await promisify(crypto.pbkdf2)(emp.passwordHash,salt,600000,32,'sha256');
  const enc=crypto.createCipheriv('aes-256-gcm',key,iv);
  enc.setAAD(Buffer.from(emp.id));
  const encrypted=Buffer.concat([enc.update(JSON.stringify({template,key:credential(emp,grant).toString('base64')})),
    enc.final(),enc.getAuthTag()]);
  return {revision:version(emp,grant),bcryptSalt:bcrypt.getSalt(emp.passwordHash),salt:salt.toString('base64'),
    box:{iv:iv.toString('base64'),ciphertext:encrypted.toString('base64')}};
};
