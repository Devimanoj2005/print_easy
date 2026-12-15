import { generateOTP } from '@/lib/session';
import type { PrintJob, PrintJobStatus, PrintSettings } from '@/types/printJob';

const JOBS_STORAGE_KEY = 'secureprint_jobs';
const DB_NAME = 'secureprint_db';
const DB_VERSION = 1;
const FILE_STORE_NAME = 'files';
const JOB_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_OTP_ATTEMPTS = 3;

interface StoredPrintJob extends PrintJob {
  otp_hash: string;
}

export interface PublicPrintJobInfo {
  id: string;
  file_name: string;
  file_type?: string;
  copies: number;
  color_mode: 'color' | 'bw';
  paper_size: string;
  orientation: string;
  status: PrintJobStatus;
  expires_at: string;
  otp_attempts: number;
  max_otp_attempts: number;
}

export interface VerifyOtpResult {
  success: boolean;
  error?: string;
  attempts_remaining?: number;
  file_path?: string;
}

/**
 * Pure-JS SHA-256 hex digest so OTP hashing works consistently in both
 * secure contexts (HTTPS/localhost) and non-secure HTTP origins.
 */
function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((val) => val.toString(16).padStart(8, '0'))
    .join('');
}

function openFileDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not supported in this browser'));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(FILE_STORE_NAME)) {
        db.createObjectStore(FILE_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open local file storage'));
  });
}

export async function savePrintFile(filePath: string, file: Blob): Promise<void> {
  const db = await openFileDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FILE_STORE_NAME, 'readwrite');
    tx.objectStore(FILE_STORE_NAME).put(file, filePath);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error('Failed to store print file locally'));
    };
  });
}

export async function getPrintFile(filePath: string): Promise<Blob | null> {
  const db = await openFileDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FILE_STORE_NAME, 'readonly');
    const request = tx.objectStore(FILE_STORE_NAME).get(filePath);
    request.onsuccess = () => {
      db.close();
      resolve((request.result as Blob | undefined) ?? null);
    };
    request.onerror = () => {
      db.close();
      reject(request.error ?? new Error('Failed to load print file from local storage'));
    };
  });
}

export async function deletePrintFiles(filePaths: string[]): Promise<void> {
  if (filePaths.length === 0) return;
  const db = await openFileDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FILE_STORE_NAME, 'readwrite');
    const store = tx.objectStore(FILE_STORE_NAME);
    for (const filePath of filePaths) {
      store.delete(filePath);
    }
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error('Failed to delete local print files'));
    };
  });
}

function readStoredJobs(): StoredPrintJob[] {
  try {
    const raw = localStorage.getItem(JOBS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as StoredPrintJob[];
    if (!Array.isArray(parsed)) return [];

    const now = new Date();
    let changed = false;
    const normalized = parsed.map((job) => {
      if (job.status === 'pending' && new Date(job.expires_at) < now) {
        changed = true;
        return { ...job, status: 'expired' as const };
      }
      return job;
    });

    if (changed) {
      writeStoredJobs(normalized);
    }

    return normalized;
  } catch {
    return [];
  }
}

function writeStoredJobs(jobs: StoredPrintJob[]): void {
  localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify(jobs));
}

function stripHash(job: StoredPrintJob): PrintJob {
  const { otp_hash: _otpHash, ...publicJob } = job;
  return publicJob;
}

export function getJobsBySession(sessionId: string): PrintJob[] {
  return readStoredJobs()
    .filter((job) => job.session_id === sessionId)
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .map(stripHash);
}

export async function createLocalPrintJob(
  file: File,
  settings: PrintSettings,
  sessionId: string,
): Promise<PrintJob> {
  const otp = generateOTP();
  const otpHash = sha256Hex(otp);

  const nameParts = file.name.split('.');
  const fileExt = nameParts.length > 1 ? nameParts.pop() : 'bin';
  const filePath = `${sessionId}/${crypto.randomUUID()}.${fileExt}`;

  await savePrintFile(filePath, file);

  const now = new Date();
  const newJob: StoredPrintJob = {
    id: crypto.randomUUID(),
    file_name: file.name,
    file_path: filePath,
    file_type: file.type,
    copies: settings.copies,
    color_mode: settings.colorMode,
    paper_size: settings.paperSize,
    orientation: settings.orientation,
    otp_plain: otp,
    otp_hash: otpHash,
    access_token: crypto.randomUUID(),
    status: 'pending',
    otp_attempts: 0,
    max_otp_attempts: MAX_OTP_ATTEMPTS,
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + JOB_EXPIRY_MS).toISOString(),
    printed_at: null,
    session_id: sessionId,
  };

  const existing = readStoredJobs();
  writeStoredJobs([newJob, ...existing]);

  return stripHash(newJob);
}

export async function clearSessionJobs(sessionId: string): Promise<void> {
  const jobs = readStoredJobs();
  const pathsToDelete = jobs
    .filter((job) => job.session_id === sessionId)
    .map((job) => job.file_path);

  await deletePrintFiles(pathsToDelete);
  writeStoredJobs(jobs.filter((job) => job.session_id !== sessionId));
}

export function getJobByAccessToken(token: string): PublicPrintJobInfo | null {
  const job = readStoredJobs().find((entry) => entry.access_token === token);
  if (!job) return null;

  return {
    id: job.id,
    file_name: job.file_name,
    file_type: job.file_type,
    copies: job.copies,
    color_mode: job.color_mode,
    paper_size: job.paper_size,
    orientation: job.orientation,
    status: job.status,
    expires_at: job.expires_at,
    otp_attempts: job.otp_attempts,
    max_otp_attempts: job.max_otp_attempts,
  };
}

export function verifyJobOTP(jobId: string, providedOtp: string): VerifyOtpResult {
  const jobs = readStoredJobs();
  const index = jobs.findIndex((job) => job.id === jobId);

  if (index === -1) {
    return { success: false, error: 'Print job not found' };
  }

  const job = jobs[index];

  if (job.status === 'locked') {
    return { success: false, error: 'This print job has been locked due to too many failed attempts' };
  }

  if (job.status === 'printed') {
    return { success: false, error: 'This print job has already been printed' };
  }

  if (job.status === 'expired' || new Date(job.expires_at) < new Date()) {
    jobs[index] = { ...job, status: 'expired' };
    writeStoredJobs(jobs);
    return { success: false, error: 'This print job has expired' };
  }

  if (sha256Hex(providedOtp) !== job.otp_hash) {
    const nextAttempts = job.otp_attempts + 1;
    const isLocked = nextAttempts >= job.max_otp_attempts;

    jobs[index] = {
      ...job,
      otp_attempts: nextAttempts,
      status: isLocked ? 'locked' : job.status,
    };
    writeStoredJobs(jobs);

    if (isLocked) {
      return {
        success: false,
        error: 'Too many incorrect OTP attempts. Print job is now locked.',
      };
    }

    return {
      success: false,
      error: 'Incorrect OTP',
      attempts_remaining: job.max_otp_attempts - nextAttempts,
    };
  }

  jobs[index] = {
    ...job,
    status: 'printed',
    printed_at: new Date().toISOString(),
  };
  writeStoredJobs(jobs);

  return {
    success: true,
    file_path: job.file_path,
  };
}
