import { API_URL } from './config';
import { activate, change, localDashboard, logoutStation, overlay, publicKey, state, type Lease } from './offline/db';
import { capture, prepareEmployee } from './offline/attendanceEngine';
import {cachedBreak,kioskAction,studentList} from './offline/actions';
export function transport(error:any){
  if(error?.status)return [502,503,504].includes(error.status);
  return error?.message?.startsWith('Unable to connect');
}

let accessToken = localStorage.getItem('timelogic_admin_access');
let refreshPromise: Promise<boolean> | null = null;

export function getAccessToken() {
  if (!accessToken) {
    accessToken = localStorage.getItem('timelogic_admin_access');
  }
  return accessToken;
}

export function clearSession() {
  logoutStation();
  accessToken = null;
  localStorage.removeItem('timelogic_admin_access');
  localStorage.removeItem('timelogic_admin_refresh');
}

async function refresh(): Promise<boolean> {
  let token = localStorage.getItem('timelogic_admin_refresh');
  if (!token) return false;
  if (!refreshPromise) {
    refreshPromise = fetch(`${API_URL}/auth/refresh`, {
      method: 'POST',signal:AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: token }),
    }).then(async (response) => {
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.data?.accessToken) {
        if([502,503,504].includes(response.status))throw Error('Unable to connect to TimeLogic.');
        return false;
      }
      accessToken = body.data.accessToken;
      localStorage.setItem('timelogic_admin_access', body.data.accessToken);
      if (body.data.refreshToken) {
        localStorage.setItem('timelogic_admin_refresh', body.data.refreshToken);
      }
      return true;
    }).catch(() => {
      throw Error('Unable to connect to TimeLogic.');
    }).finally(() => {
      refreshPromise = null;
    });
  }
  return refreshPromise;
}

async function request<T>(path: string, options: RequestInit = {}, retry = true): Promise<T> {
  const currentToken = getAccessToken();
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      signal:AbortSignal.timeout(/check-in|offline\/(credential|prepare)/.test(path)?65000:20000),
      ...options,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        ...(currentToken ? { Authorization: `Bearer ${currentToken}` } : {}),
        ...(options.headers || {}),
      },
    });
  } catch {
    throw new Error('Unable to connect to TimeLogic services. Please check your internet connection and try again.');
  }
  const body = await response.json().catch(() => null);
  if (response.status === 401 && retry && (!path.includes('/auth/') || path==='/auth/me')) {
    if (await refresh()) return request<T>(path, options, false);
    await change(s=>{s.lease.until=0}).catch(()=>{});
    throw Object.assign(Error('Your session expired. Please sign in again.'),{status:401});
  }
  if (response.status === 403 && (body?.code === 'SUBSCRIPTION_EXPIRED' || body?.code === 'ORGANIZATION_SUSPENDED')) {
    await change(s=>{s.lease.until=0}).catch(()=>{});
    window.dispatchEvent(new CustomEvent('kiosk:subscription_expired', { detail: body }));
  }
  if (!response.ok) {
    const error = new Error(body?.message || `Request failed (${response.status})`) as Error & { code?: string; status?: number };
    error.code = body?.code;
    error.status = response.status;
    throw error;
  }
  return body as T;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, data: unknown) => request<T>(path, { method: 'POST', body: JSON.stringify(data) }),
  put: <T>(path: string, data: unknown) => request<T>(path, { method: 'PUT', body: JSON.stringify(data) }),
};

export function getOrCreateKioskDeviceId(): string {
  let id = localStorage.getItem('timelogic_kiosk_device_id');
  if (!id) {
    id = typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `kiosk-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    localStorage.setItem('timelogic_kiosk_device_id', id);
  }
  return id;
}

export function getKioskDeviceMeta() {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  let platform = 'PC Terminal';
  if (/windows/i.test(ua)) platform = 'Windows PC';
  else if (/macintosh|mac os x/i.test(ua)) platform = 'macOS Terminal';
  else if (/linux/i.test(ua)) platform = 'Linux Terminal';
  else if (/android/i.test(ua)) platform = 'Android Device';

  const host = typeof window !== 'undefined' && window.location.hostname ? window.location.hostname : 'kiosk';
  const deviceName = `${platform} (${host})`;

  return {
    deviceId: getOrCreateKioskDeviceId(),
    deviceName,
    platform,
  };
}

export async function login(identifier: string, password: string): Promise<AdminUser> {
  const meta = {...getKioskDeviceMeta(),stationKey:await publicKey().catch(()=>undefined)};
  const body = identifier.includes('@')
    ? { email: identifier, password, ...meta }
    : { identifier, password, ...meta };

  {
    const response = await api.post<{ data: { accessToken: string; refreshToken: string; user: AdminUser; offline?:Lease; boundDevice?: any } }>('/auth/station-login', body);
    if (!['ADMIN', 'SUPER_ADMIN'].includes(response.data.user.role)) throw new Error('Only administrator accounts can use this station.');
    accessToken = response.data.accessToken;
    localStorage.setItem('timelogic_admin_access', response.data.accessToken);
    localStorage.setItem('timelogic_admin_refresh', response.data.refreshToken);

    logoutStation();
    if(response.data.offline){
      await activate(response.data.user,meta.deviceId,response.data.offline).catch(()=>logoutStation());
      void navigator.storage?.persist?.().catch(()=>false);
    }
    return response.data.user;
  }
}

export interface AdminUser { id: string; firstName: string; lastName: string; role: string; orgId: string; organization?: Organization; isOffline?: boolean }
export interface Organization { id: string; name: string; allowManualCheckIn: boolean; hasStudents?: boolean; requireFaceVerification?: boolean; timezone?: string | null }
export interface Attendance { id?:string; sessionId?: string; clockInTime?: string | null; clockOutTime?: string | null; status?: string | null; penalty?: number | null; session?: { office?: { timezone?: string | null } | null } | null }
export interface Office { id: string; name: string; timezone?: string | null; openTime?: string | null; closeTime?: string | null; breakStart?: string | null; breakEnd?: string | null; breakMinutes?: number | null; graceMinutes?: number | null; lateAfterMinutes?: number | null }
export interface Employee { id: string; firstName: string; lastName: string; email?: string | null; employeeCode?: string | null; profileImageUrl?: string | null; hasFaceEnrolled?: boolean; department?: { name?: string | null } | string | null; officeId?: string | null; office?: Office | { id: string; name: string } | null; shiftType?: string | null; checkInMethod: string; attendance?: Attendance | null }
export interface Session { id: string; sessionName?: string | null; office?: Office | string | null; startTime?: string | null; endTime?: string | null }
export interface Dashboard { enabled: boolean; serverTime: string; organization: Organization; offices?: Office[]; activeSessions: Session[]; selectedSession: Session | null; employees: Employee[]; total?: number; totalPages?: number; isOffline?: boolean }
export interface LiveAttendance { employeeId: string; clockInTime?: string | null; clockOutTime?: string | null; employee?: Employee }
export interface ActionResult { record?: Attendance; status?: string; penalty?: number; clockInTime?: string; clockOutTime?: string; serverTime?: string; isOffline?: boolean }
export interface BreakRecord { isOffline?:boolean; id: string; employeeId: string; breakType: string; startTime: string; endTime?: string | null; durationMinutes?: number | null; lifecycleStatus?: string }
export interface Student { id: string; firstName: string; lastName: string; studentCode: string; className?: string | null; status: string; todayAttendance?: { id: string; checkInTime: string; checkOutTime?: string | null } | null }

export async function getMe() {
  return (await api.get<{ data: AdminUser }>('/auth/me')).data;
}

export async function getDashboard(sessionId?: string, search?: string): Promise<Dashboard> {
  const query = new URLSearchParams({ page: '1', limit: '200' });
  if (sessionId && !sessionId.startsWith('schedule:')) query.set('sessionId', sessionId);
  if (search) query.set('search', search);

  try {
    const data=(await api.get<{data:Dashboard}>('/admin/manual-attendance?'+query)).data;
    if(!data.enabled)await change(s=>{s.dashboard=data;s.credentials={}}).catch(()=>{});
    const s=await state().catch(()=>undefined);
    if(s && s.user.orgId===data.organization.id){
      // Offline storage is optional while the server is reachable.
      if(!search && !sessionId && data.totalPages===1 && !s.dashboard){
        await change(current=>{
          if(current.user.orgId===data.organization.id)current.dashboard=data;
        }).catch(()=>{});
      }
      data.employees=data.employees.map(e=>overlay(e,s));
    }
    return data;
  }catch(error){
    if(!transport(error))throw error;
    return localDashboard(sessionId,search);
  }
}

export async function findManualEmployee(email:string):Promise<Employee>{
  const value=email.trim().toLowerCase();
  try{
    const {data}=await api.get<{data:Employee}>('/admin/manual-attendance/employee?'+new URLSearchParams({email:value}));
    const s=await state().catch(()=>undefined);
    return s?overlay(data,s):data;
  }catch(error){
    if(!transport(error))throw error;
    const employee=(await localDashboard()).employees.find(e=>e.email?.toLowerCase()===value);
    if(!employee)throw Error('This employee is unavailable on this station.');
    return employee;
  }
}

async function submit(type:'check_in'|'check_out',employeeId:string,sessionId:string|undefined,password:string,
  faceImage?:string,livenessFrames:string[]=[],direction=0):Promise<ActionResult>{
  const started=performance.now();
  const idempotencyKey=crypto.randomUUID();
  const s=await state().catch(()=>undefined);
  const queued=s?.queue.some(x=>x.event.employeeId===employeeId);
  if(!queued && !sessionId?.startsWith('schedule:')){
    const path=type==='check_in'?'check-in':'check-out';
    try{
      const {data}=await api.post<{data:ActionResult}>('/admin/manual-attendance/'+path,
        {employeeId,sessionId,password,faceImage,livenessFrames,idempotencyKey});
      if(s){
        await change(current=>{
          const emp=current.dashboard?.employees.find(e=>e.id===employeeId);
          if(emp && data.record)emp.attendance=data.record;
        }).catch(()=>{});
        if(type==='check_in' && faceImage && !s.credentials[employeeId] && !s.breaks){
          void prepareEmployee(employeeId,password).catch(()=>{});
        }
      }
      return data;
    }catch(error){
      if(!transport(error))throw error;
    }
  }
  return capture(type,employeeId,sessionId,password,livenessFrames,direction,idempotencyKey,started,s);
}
export function manualCheckIn(employeeId:string,sessionId:string,password:string,
  faceImage?:string,frames?:string[],direction?:number){
  return submit('check_in',employeeId,sessionId,password,faceImage,frames,direction);
}
export function manualCheckOut(employeeId:string,sessionId:string|undefined,password:string){
  return submit('check_out',employeeId,sessionId,password);
}

export async function startEmployeeBreak(employeeId: string, breakType = 'LUNCH') {
  return kioskAction('break_start',employeeId,async()=>(await api.post<{ data: BreakRecord }>(`/admin/breaks/${employeeId}/start`, { breakType })).data);
}
export async function endEmployeeBreak(employeeId: string, breakId: string) {
  return kioskAction('break_end',employeeId,async()=>(await api.put<{ data: BreakRecord }>(`/admin/breaks/${employeeId}/${breakId}/end`, {})).data,breakId);
}
export async function getEmployeeBreak(employeeId: string) {
  try {
    const s=await state().catch(()=>undefined);
    if(s?.queue.some(x=>x.event.employeeId===employeeId && x.event.type.startsWith('break_')))return cachedBreak(employeeId);
    const records = (await api.get<{ data: BreakRecord[] }>(`/breaks/daily/${employeeId}`)).data;
    return records.find((record) => !record.endTime) ?? null;
  } catch (error) {
    const status = (error as Error & { status?: number }).status;
    if (status === 404) return null;
    if(transport(error))return cachedBreak(employeeId);
    throw error;
  }
}
export async function getLiveAttendance() {
  return (await api.get<{ data: LiveAttendance[] }>('/attendance/live')).data;
}
export const getStudents=(search='')=>studentList(search.trim());
type Visit=NonNullable<Student['todayAttendance']>;
export const checkInStudent=(id:string)=>kioskAction('student_in',id,
  async()=>(await api.post<{data:Visit}>('/admin/students/'+id+'/check-in',{})).data);
export const checkOutStudent=(id:string)=>kioskAction('student_out',id,
  async()=>(await api.post<{data:Visit}>('/admin/students/'+id+'/check-out',{})).data);
export async function enrollFace(
  employeeId: string,
  imageOrBlob: string | Blob
): Promise<{ success: boolean; data: { id: string; firstName: string; lastName: string; profileImageUrl: string; hasFaceEnrolled?: boolean } }> {
  if (typeof imageOrBlob === 'string') {
    const res = await api.post<{ success: boolean; data: { id: string; firstName: string; lastName: string; profileImageUrl: string; hasFaceEnrolled?: boolean } }>(
      `/admin/users/${employeeId}/face`,
      { image: imageOrBlob }
    );
    return res;
  }

  const formData = new FormData();
  formData.append('photo', imageOrBlob, 'face.jpg');
  const token = getAccessToken();
  const response = await fetch(`${API_URL}/admin/users/${employeeId}/face`, {
    method: 'POST',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: formData,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.message || 'Failed to enroll face.');
  }
  return response.json();
}
export async function releaseFace(employeeId: string): Promise<{ success: boolean; message: string }> {
  return api.post<{ success: boolean; message: string }>(`/admin/users/${employeeId}/release-face`, {});
}
