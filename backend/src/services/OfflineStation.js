// No raw employee credentials or image bytes travel in attendance batches.
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { prisma } = require('../config/database');
const { atZonedTime, officeHoursFor } = require('../utils/attendanceClock');
const { resolveShiftSchedule, getShiftClosingInstant } = require('../utils/shiftHelper');
const { offlineTemplate } = require('../utils/faceVerify');

const secret = () => process.env.KIOSK_OFFLINE_SECRET;
const enabled = () => process.env.KIOSK_OFFLINE_ENABLED === 'true' && secret()?.length >= 32;
const audience = 'timelogic-kiosk-v1';
const period = 72 * 3600000;
function check(ok, message, status = 409) {
  if (!ok) throw Object.assign(new Error(message), { status });
}
function issue(user, device, publicKey, since = Date.now()) {
  if (!enabled() || process.env.KIOSK_OFFLINE_ORG !== user.orgId || !device?.isBound || !publicKey || user.role !== 'ADMIN') return;
  const key = crypto.createPublicKey({ key: publicKey, format: 'jwk' });
  check(key.asymmetricKeyDetails?.namedCurve === 'prime256v1', 'Invalid station key', 400);
  const anchor = Date.now();
  const data = { org: user.orgId, sub: user.id, device: device.deviceId, bound: +new Date(device.boundAt),
    key: key.export({format:'jwk'}), anchor, since };
  return { token: jwt.sign(data, secret(), { audience, expiresIn:'30d' }), anchor, until: anchor + period };
}
async function authorize(user, token) {
  check(enabled() && process.env.KIOSK_OFFLINE_ORG === user.orgId, 'Offline mode unavailable', 403);
  let grant;
  try { grant = jwt.verify(token, secret(), { algorithms:['HS256'], audience }); }
  catch { check(false, 'Invalid or expired station authorization', 403); }
  check(user.role === 'ADMIN' && user.orgId === grant.org && user.id === grant.sub, 'Station mismatch', 403);
  const device = await prisma.kioskDevice.findUnique({ where:{orgId_deviceId:{orgId:user.orgId, deviceId:grant.device}} });
  check(device?.isBound && device.deviceType === 'KIOSK' && +device.boundAt === grant.bound, 'Station released', 403);
  return { grant, device };
}
function credential(emp, grant) {
  return crypto.createHmac('sha256', secret()).update(JSON.stringify([grant.org,grant.device,grant.bound,
    grant.key.x, emp.id, emp.passwordHash, emp.faceEncodingData, emp.profileImageUrl, emp.officeId, emp.shiftType])).digest();
}
async function prepare(user, body, service) {
  const { grant } = await authorize(user, body.token);
  const emp = await service._loadEmployeeForChannel(body.employeeId, 'MANUAL', true);
  check(emp.orgId === grant.org && typeof body.password === 'string' && await bcrypt.compare(body.password, emp.passwordHash),
    'Employee authentication failed',403);
  check(!emp.faceBlockedUntil || emp.faceBlockedUntil <= new Date(), 'Face verification locked',403);
  const template = await offlineTemplate(emp);
  return { template, key:credential(emp,grant).toString('base64') };
}
async function refresh(user, body) {
  const { device, grant } = await authorize(user,body.token);
  const offices = await prisma.office.findMany({ where:{orgId:user.orgId,isActive:true},
    include:{organization:{select:{shiftSchedules:true,allowManualCheckIn:true}}} });
  const now = new Date();
  const windows = [];
  for (const office of offices) {
    if (!office.organization.allowManualCheckIn) continue;
    const tz = office.timezone;
    for (let day=-1;day<7;day++) {
      const noon = atZonedTime(now,'12:00',tz,day);
      const h = officeHoursFor(noon,office);
      if (!h) continue;
      const open = atZonedTime(noon,h.openTime,tz);
      const end = atZonedTime(noon,h.closeTime,tz,h.closeTime <= h.openTime ? 1 : 0);
      if (!open || !end) continue;
      const start = new Date(+open - 60000 * (Number(process.env.AUTO_SESSION_LEAD_MIN) || 40));
      const close = {};
      for (const type of ['FULL_TIME','MORNING','AFTERNOON','EVENING', 'NIGHT', 'FLEXIBLE']) {
        const shift = resolveShiftSchedule(office,type,open,tz);
        const reference=atZonedTime(noon,shift.openTime,tz)||open;
        close[type] = getShiftClosingInstant({clockInTime:reference,session:{startTime:start,office}},shift,tz);
      }
      windows.push({id:'schedule:'+office.id+':'+open.toISOString(),sessionName:office.name,
        office:{id:office.id,name:office.name,timezone:tz},startTime:start,endTime:end,close});
    }
  }
  return { ...issue(user,device,grant.key,grant.since), windows };
}
async function activate(user, body) {
  check(enabled() && process.env.KIOSK_OFFLINE_ORG === user.orgId && user.role === 'ADMIN', 'Offline mode unavailable', 403);
  const deviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
  check(deviceId && body?.stationKey, 'Device ID and station key required', 400);
  const device = await prisma.kioskDevice.findUnique({ where: { orgId_deviceId: { orgId: user.orgId, deviceId } } });
  check(device?.isBound && device.deviceType === 'KIOSK', 'This device is not bound as a kiosk station', 403);
  const lease = issue(user, device, body.stationKey);
  check(lease, 'Offline mode unavailable', 403);
  return lease;
}
module.exports = { issue, activate, authorize, prepare, refresh, check, credential, period };
