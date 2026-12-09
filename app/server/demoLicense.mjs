import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DB_PATH } from './db.mjs';

// 배포용 데모 빌드 시 true로 설정됩니다 (개발/정식 원본 app/에서는 false 유지)
const BUILTIN_DEMO_MODE = false;
const BUILTIN_DEMO_DAYS = 7;

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const CLOCK_ROLLBACK_TOLERANCE_MS = 10 * 60 * 1000; // 10분 오차 허용
const SYNC_THROTTLE_MS = 60 * 1000; // 정상 동작 중 1분 주기로 lastSeenAt 갱신

// 내부 서명 키 (단순 텍스트 편집 위변조 방지)
const SIGN_SECRET = crypto
  .createHash('sha256')
  .update('hvac-erp::trial-guard::v1::2026::7d-demo-anchor')
  .digest();

let _lastSyncAt = 0;

export function isDemoModeEnabled() {
  if (BUILTIN_DEMO_MODE) return true;
  return process.env.ERP_DEMO_MODE === '1';
}

export function getTrialDays() {
  if (BUILTIN_DEMO_MODE) return BUILTIN_DEMO_DAYS;
  const envDays = Number(process.env.ERP_DEMO_DAYS);
  if (Number.isFinite(envDays) && envDays > 0) return envDays;
  return BUILTIN_DEMO_DAYS;
}

function getNowMs() {
  if (!BUILTIN_DEMO_MODE && process.env.ERP_DEMO_NOW_MS) {
    const mocked = Number(process.env.ERP_DEMO_NOW_MS);
    if (Number.isFinite(mocked) && mocked > 0) return mocked;
  }
  return Date.now();
}

function getAnchorPaths() {
  const dataAnchor = path.join(path.dirname(DB_PATH), '.erp_trial_state');
  let profileDir;
  if (!BUILTIN_DEMO_MODE && process.env.ERP_DEMO_ANCHOR_DIR) {
    profileDir = process.env.ERP_DEMO_ANCHOR_DIR;
  } else if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    profileDir = path.join(process.env.LOCALAPPDATA, 'HVAC_ERP_Demo');
  } else {
    profileDir = path.join(os.homedir(), '.hvac_erp_demo');
  }
  const profileAnchor = path.join(profileDir, '.trial_state.dat');
  return { dataAnchor, profileAnchor };
}

function signPayload(payload) {
  const canonical = JSON.stringify({
    v: payload.v,
    installId: payload.installId,
    firstStartedAt: payload.firstStartedAt,
    trialDays: payload.trialDays,
    lastSeenAt: payload.lastSeenAt,
  });
  const sig = crypto.createHmac('sha256', SIGN_SECRET).update(canonical).digest('hex');
  return Buffer.from(JSON.stringify({ d: canonical, s: sig }), 'utf8').toString('base64');
}

function verifyPayload(encoded) {
  if (!encoded || typeof encoded !== 'string') return { ok: false, tampered: true };
  try {
    const wrapper = JSON.parse(Buffer.from(encoded.trim(), 'base64').toString('utf8'));
    if (!wrapper || typeof wrapper.d !== 'string' || typeof wrapper.s !== 'string') {
      return { ok: false, tampered: true };
    }
    const expected = crypto.createHmac('sha256', SIGN_SECRET).update(wrapper.d).digest('hex');
    const a = Buffer.from(wrapper.s, 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, tampered: true };
    }
    const parsed = JSON.parse(wrapper.d);
    if (
      parsed.v !== 1 ||
      typeof parsed.installId !== 'string' ||
      !Number.isFinite(parsed.firstStartedAt) ||
      !Number.isFinite(parsed.lastSeenAt) ||
      !Number.isFinite(parsed.trialDays)
    ) {
      return { ok: false, tampered: true };
    }
    return { ok: true, payload: parsed };
  } catch {
    return { ok: false, tampered: true };
  }
}

function ensureLicenseTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS system_license_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
  `);
}

function readDbAnchor(db) {
  try {
    ensureLicenseTable(db);
    const row = db.prepare("SELECT value FROM system_license_state WHERE key = 'trial_v1'").get();
    if (!row) return { exists: false };
    const v = verifyPayload(row.value);
    return { exists: true, ...v };
  } catch {
    return { exists: false };
  }
}

function writeDbAnchor(db, encoded) {
  try {
    ensureLicenseTable(db);
    db.prepare(`
      INSERT INTO system_license_state (key, value, updated_at)
      VALUES ('trial_v1', ?, datetime('now','localtime'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now','localtime')
    `).run(encoded);
  } catch {
    // 무시
  }
}

function readFileAnchor(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { exists: false };
    const raw = fs.readFileSync(filePath, 'utf8');
    const v = verifyPayload(raw);
    return { exists: true, ...v };
  } catch {
    return { exists: false };
  }
}

function writeFileAnchor(filePath, encoded) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, encoded, 'utf8');
  } catch {
    // 권한 제한 환경에서는 가능한 앵커에만 저장
  }
}

export function formatKstDateTime(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function getDemoStatus(db, { forceSync = false } = {}) {
  if (!isDemoModeEnabled()) {
    return {
      isDemo: false,
      expired: false,
      reason: 'full',
      message: '',
    };
  }

  const now = getNowMs();
  const trialDays = getTrialDays();
  const { dataAnchor, profileAnchor } = getAnchorPaths();

  const anchors = [
    { name: 'db', res: db ? readDbAnchor(db) : { exists: false } },
    { name: 'data', res: readFileAnchor(dataAnchor) },
    { name: 'profile', res: readFileAnchor(profileAnchor) },
  ];

  // 기존 앵커 중 하나라도 변조된 경우 차단
  const tamperedAnchor = anchors.find((a) => a.res.exists && a.res.tampered);
  if (tamperedAnchor) {
    return {
      isDemo: true,
      trialDays,
      startedAt: null,
      expiresAt: null,
      startedAtDisplay: '',
      expiresAtDisplay: '',
      remainingMs: 0,
      remainingDays: 0,
      remainingHours: 0,
      remainingDaysFloor: 0,
      remainingHoursMod: 0,
      expired: true,
      reason: 'tampered',
      message: '데모 라이선스 정보 변조가 감지되어 사용이 제한되었습니다. 정식 버전을 문의해 주세요.',
    };
  }

  const validPayloads = anchors.filter((a) => a.res.exists && a.res.ok).map((a) => a.res.payload);
  let state;
  let needsSync = forceSync;

  if (validPayloads.length === 0) {
    // 최초 실행: 지금 시각부터 7일 카운트 시작
    state = {
      v: 1,
      installId: crypto.randomBytes(8).toString('hex'),
      firstStartedAt: now,
      trialDays,
      lastSeenAt: now,
    };
    needsSync = true;
  } else {
    const firstStartedAt = Math.min(...validPayloads.map((p) => p.firstStartedAt));
    const maxLastSeenAt = Math.max(...validPayloads.map((p) => p.lastSeenAt));
    const installId = validPayloads[0].installId;

    // 시스템 시계를 과거로 돌린 경우 감지
    if (now < maxLastSeenAt - CLOCK_ROLLBACK_TOLERANCE_MS) {
      const expiresAt = firstStartedAt + trialDays * MS_PER_DAY;
      return {
        isDemo: true,
        trialDays,
        startedAt: new Date(firstStartedAt).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        startedAtDisplay: formatKstDateTime(firstStartedAt),
        expiresAtDisplay: formatKstDateTime(expiresAt),
        remainingMs: 0,
        remainingDays: 0,
        remainingHours: 0,
        remainingDaysFloor: 0,
        remainingHoursMod: 0,
        expired: true,
        reason: 'clock_rollback',
        message: 'PC 시스템 시간이 이전으로 변경되어 7일 데모 버전 사용이 잠겼습니다. 시스템 시간을 현재 시각으로 복원해 주세요.',
      };
    }

    state = {
      v: 1,
      installId,
      firstStartedAt,
      trialDays,
      lastSeenAt: Math.max(maxLastSeenAt, now),
    };

    // 일부 앵커가 삭제(예: DB 초기화 후 재실행)되었거나 갱신 주기가 지났으면 재동기화
    const missingAny = anchors.some((a) => !a.res.exists && (a.name !== 'db' || Boolean(db)));
    if (missingAny || now - _lastSyncAt >= SYNC_THROTTLE_MS) {
      needsSync = true;
    }
  }

  if (needsSync) {
    const encoded = signPayload(state);
    if (db) writeDbAnchor(db, encoded);
    writeFileAnchor(dataAnchor, encoded);
    writeFileAnchor(profileAnchor, encoded);
    _lastSyncAt = now;
  }

  const expiresAt = state.firstStartedAt + trialDays * MS_PER_DAY;
  const remainingMs = Math.max(0, expiresAt - now);
  const expired = remainingMs <= 0;
  const remainingDays = expired ? 0 : Math.ceil(remainingMs / MS_PER_DAY);
  const remainingHours = expired ? 0 : Math.ceil(remainingMs / MS_PER_HOUR);
  const remainingDaysFloor = expired ? 0 : Math.floor(remainingMs / MS_PER_DAY);
  const remainingHoursMod = expired ? 0 : Math.floor((remainingMs % MS_PER_DAY) / MS_PER_HOUR);

  return {
    isDemo: true,
    trialDays,
    startedAt: new Date(state.firstStartedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    startedAtDisplay: formatKstDateTime(state.firstStartedAt),
    expiresAtDisplay: formatKstDateTime(expiresAt),
    remainingMs,
    remainingDays,
    remainingHours,
    remainingDaysFloor,
    remainingHoursMod,
    expired,
    reason: expired ? 'expired' : 'active',
    message: expired
      ? `${trialDays}일 무료 체험(데모) 기간이 만료되었습니다. 정식 버전 도입을 문의해 주세요.`
      : `${trialDays}일 한정 데모 버전 (${remainingDaysFloor}일 ${remainingHoursMod}시간 남음)`,
  };
}

export function createDemoGuard(db) {
  return function requireValidDemo(req, res, next) {
    if (req.path === '/health' || req.path === '/demo/status') {
      return next();
    }
    const status = getDemoStatus(db);
    if (status.isDemo && status.expired) {
      return res.status(403).json({
        error: status.message,
        code: 'DEMO_EXPIRED',
        demo: status,
      });
    }
    next();
  };
}
