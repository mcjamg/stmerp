import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { getDb, UPLOADS_DIR, BACKUPS_DIR, DB_PATH } from '../db.mjs';
import { isSingleEntityMode, getMaxEntities } from '../appConfig.mjs';
import { hashPassword, verifyPassword, DEFAULT_ADMIN_PERMS, DEFAULT_STAFF_PERMS } from '../../scripts/seed.mjs';

function parseUserPerms(row) {
  const base = row?.role === 'admin' ? DEFAULT_ADMIN_PERMS : DEFAULT_STAFF_PERMS;
  try {
    const parsed = JSON.parse(row?.permissions_json || '{}');
    return {
      ...base,
      ...parsed,
      cost_view: row?.role === 'admin' ? true : (parsed.cost_view ?? Boolean(row?.can_view_cost)),
      finance_view: row?.role === 'admin' ? true : (parsed.finance_view ?? Boolean(row?.can_view_finance)),
    };
  } catch {
    return { ...base };
  }
}

export function isAdminOrHasPerm(user, permKey) {
  if (!user) return true; // 로컬 기본 모드 (CLI/미로그인 관리자 동작 호환)
  if (user.role === 'admin') return true;
  const p = user.permissions_detail || parseUserPerms(user);
  return Boolean(p[permKey]);
}

const router = express.Router();

const stampUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(UPLOADS_DIR, 'stamps')),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '.png');
      cb(null, `stamp_${Date.now()}${ext}`);
    },
  }),
});

const AUTH_COOKIE_NAME = 'hvac_erp_token';
const AUTH_FALLBACK_COOKIE_NAME = 'hvac_erp_tok';
const AUTH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const AUTH_TOKEN_SECRET = crypto
  .createHash('sha256')
  .update(process.env.ERP_AUTH_SECRET || process.env.SESSION_SECRET || 'hvac-erp::auth-token-secret::v1::2026')
  .digest();
const revokedTokens = new Set();

function isTokenRevoked(db, token) {
  if (!token) return true;
  if (revokedTokens.has(token)) return true;
  try {
    const row = db.prepare('SELECT 1 FROM revoked_tokens WHERE token = ?').get(token);
    if (row) {
      revokedTokens.add(token);
      return true;
    }
  } catch {
    // 무시
  }
  return false;
}

function revokeToken(db, token) {
  if (!token) return;
  revokedTokens.add(token);
  if (revokedTokens.size > 5000) {
    const oldest = revokedTokens.values().next().value;
    if (oldest) revokedTokens.delete(oldest);
  }
  try {
    db.prepare('INSERT OR IGNORE INTO revoked_tokens (token) VALUES (?)').run(token);
  } catch {
    // 무시
  }
  try {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  } catch {
    // 무시
  }
}

function signAuthToken(user) {
  const now = Date.now();
  const payloadObj = {
    v: 2,
    uid: Number(user.id),
    u: String(user.username || ''),
    role: String(user.role || 'staff'),
    name: String(user.name || user.username || ''),
    title: String(user.title || ''),
    cvc: user.can_view_cost ? 1 : 0,
    cvf: user.can_view_finance ? 1 : 0,
    iat: now,
    exp: now + AUTH_TTL_MS,
    jti: crypto.randomBytes(8).toString('hex'),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_TOKEN_SECRET).update(payloadB64).digest('base64url');
  return `erp1.${payloadB64}.${sig}`;
}

function verifySignedAuthToken(token) {
  if (!token || typeof token !== 'string' || !token.startsWith('erp1.')) return null;
  if (revokedTokens.has(token)) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return null;
  try {
    const expected = crypto.createHmac('sha256', AUTH_TOKEN_SECRET).update(payloadB64).digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!payload || (payload.v !== 1 && payload.v !== 2) || !Number.isFinite(payload.exp) || payload.exp <= Date.now()) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const map = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return map;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      map[k] = decodeURIComponent(v);
    } catch {
      map[k] = v;
    }
  }
  return map;
}

function extractRequestTokens(req) {
  const seen = new Set();
  const list = [];
  const push = (val) => {
    const t = typeof val === 'string' ? val.trim() : '';
    if (t && !seen.has(t)) {
      seen.add(t);
      list.push(t);
    }
  };
  push(req.headers['x-erp-token']);
  const authHeader = String(req.headers.authorization || '').trim();
  if (authHeader) {
    const m = authHeader.match(/^Bearer\s+(.+)$/i);
    if (m && m[1]) push(m[1]);
  }
  if (typeof req.query?.token === 'string') push(req.query.token);
  const cookies = parseCookies(req.headers.cookie);
  push(cookies[AUTH_COOKIE_NAME]);
  push(cookies[AUTH_FALLBACK_COOKIE_NAME]);
  return list;
}

function isHttpsRequest(req) {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  if (String(req.headers['x-forwarded-ssl'] || '').toLowerCase() === 'on') return true;
  const cfVisitor = String(req.headers['cf-visitor'] || '');
  if (cfVisitor.includes('"https"')) return true;
  return false;
}

function setAuthCookie(req, res, token) {
  const secure = isHttpsRequest(req);
  // 브라우저/창 종료 시 만료되는 세션 쿠키로 발급 (로그아웃 또는 재접속 시 재로그인 필요)
  const httpOnlyParts = [
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (secure) httpOnlyParts.push('Secure');
  res.setHeader('Set-Cookie', httpOnlyParts.join('; '));
}

function clearAuthCookie(req, res) {
  const secure = isHttpsRequest(req);
  const c1 = [
    `${AUTH_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
    'SameSite=Lax',
  ];
  const c2 = [
    `${AUTH_FALLBACK_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'SameSite=Lax',
  ];
  if (secure) {
    c1.push('Secure');
    c2.push('Secure');
  }
  res.setHeader('Set-Cookie', [c1.join('; '), c2.join('; ')]);
}

function hydrateRequestUser(db, req, row) {
  const { password_hash: _ph, password_changed_at: _pca, ...safeRow } = row;
  req.user = { ...safeRow, permissions_detail: parseUserPerms(safeRow) };
  try {
    req.user.permissions = db.prepare('SELECT * FROM user_entity_permissions WHERE user_id = ?').all(safeRow.id);
  } catch {
    req.user.permissions = [];
  }
}

export function attachAuth(req, res, next) {
  const db = getDb();
  const tokens = extractRequestTokens(req);

  for (const token of tokens) {
    if (!token || isTokenRevoked(db, token)) continue;
    try {
      const row = db.prepare(`
        SELECT u.id, u.username, u.name, u.title, u.role, u.can_view_cost, u.can_view_finance, u.permissions_json
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token = ?
          AND (s.expires_at > datetime('now','localtime') OR s.expires_at > datetime('now'))
          AND u.is_active = 1
      `).get(token);
      if (row) {
        hydrateRequestUser(db, req, row);
        req.authToken = token;
        return next();
      }
    } catch {
      // sessions 조회 실패 시 서명 토큰 검증으로 폴백
    }

    // 멀티 인스턴스·컨테이너 재시작·임시 디스크 환경에서도 서명 토큰으로 세션 자동 검증/복원
    const signed = verifySignedAuthToken(token);
    if (signed) {
      let userRow = null;
      try {
        userRow = db.prepare(`
          SELECT id, username, name, title, role, can_view_cost, can_view_finance, permissions_json, password_changed_at, is_active
          FROM users
          WHERE id = ? AND LOWER(username) = LOWER(?)
        `).get(signed.uid, signed.u);
        if (!userRow && signed.u) {
          userRow = db.prepare(`
            SELECT id, username, name, title, role, can_view_cost, can_view_finance, permissions_json, password_changed_at, is_active
            FROM users
            WHERE LOWER(username) = LOWER(?)
          `).get(signed.u);
        }
      } catch {
        userRow = null;
      }

      if (userRow) {
        if (!userRow.is_active) continue;
        const pwChangedAt = Number(userRow.password_changed_at || 0);
        const tokenIat = Number(signed.iat || 0);
        if (pwChangedAt > 0 && tokenIat > 0 && tokenIat < pwChangedAt) continue;
        try {
          db.prepare(`INSERT OR IGNORE INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now','localtime','+30 days'))`).run(token, userRow.id);
        } catch {
          // 읽기전용/일시적 잠금 환경에서도 인증 유지
        }
        hydrateRequestUser(db, req, userRow);
        req.authToken = token;
        return next();
      }

      // 임시 디스크 초기화 직후 커스텀 계정이 DB에 아직 없는 경우에도 유효한 서명 토큰으로 세션 유지
      if (signed.u && signed.role) {
        const syntheticRow = {
          id: Number(signed.uid) || 0,
          username: String(signed.u),
          name: String(signed.name || signed.u),
          title: String(signed.title || ''),
          role: String(signed.role),
          can_view_cost: signed.cvc ? 1 : 0,
          can_view_finance: signed.cvf ? 1 : 0,
          permissions_json: '{}',
        };
        req.user = {
          ...syntheticRow,
          permissions_detail: parseUserPerms(syntheticRow),
          permissions: [],
        };
        req.authToken = token;
        return next();
      }
    }
  }
  // 로컬/CLI 편의: X-ERP-CLI: 1 또는 미로그인 시 기본 관리자 세션 없는 경우 read-only/admin fallback 제어
  if (req.headers['x-erp-cli'] === '1') {
    const admin = db.prepare("SELECT id, username, name, title, role, can_view_cost, can_view_finance, permissions_json FROM users WHERE role='admin' LIMIT 1").get();
    if (admin) {
      hydrateRequestUser(db, req, admin);
    }
  }
  next();
}

export function requireAuth(req, res, next) {
  if (req.path === '/health' || req.path === '/demo/status' || req.path === '/system/config' || req.path.startsWith('/auth/')) {
    return next();
  }
  if (!req.user) {
    return res.status(401).json({ error: '로그인이 필요합니다.' });
  }
  next();
}

export function canUserViewCost(user, entityId) {
  if (!user) return true; // 기본 로컬 모드
  if (user.role === 'admin') return true;
  if (entityId && user.permissions) {
    const p = user.permissions.find((x) => Number(x.entity_id) === Number(entityId));
    if (p) return Boolean(p.can_view_cost);
  }
  return Boolean(user.can_view_cost);
}

export function canUserViewFinance(user, entityId) {
  if (!user) return true;
  if (user.role === 'admin') return true;
  if (entityId && user.permissions) {
    const p = user.permissions.find((x) => Number(x.entity_id) === Number(entityId));
    if (p) return Boolean(p.can_view_finance);
  }
  return Boolean(user.can_view_finance);
}

// ===== 인증 (로그인 / 로그아웃 / 내 정보) =====
router.post('/auth/login', (req, res) => {
  const db = getDb();
  const rawUsername = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!rawUsername || !password) return res.status(400).json({ error: '아이디와 비밀번호를 입력하세요.' });
  const user = db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?) AND is_active = 1').get(rawUsername);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: '아이디 또는 비밀번호가 일치하지 않습니다.' });
  }
  const token = signAuthToken(user);
  try {
    db.prepare(`INSERT OR REPLACE INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now','localtime','+30 days'))`).run(token, user.id);
  } catch (err) {
    console.warn('[HVAC ERP] sessions 테이블 저장 경고(서명 토큰으로 계속 진행):', err.message);
  }
  setAuthCookie(req, res, token);
  const permissions = db.prepare('SELECT * FROM user_entity_permissions WHERE user_id = ?').all(user.id);
  res.json({
    token,
    user: {
      id: user.id,
      username: user.username,
      name: user.name,
      title: user.title,
      role: user.role,
      can_view_cost: Boolean(user.can_view_cost),
      can_view_finance: Boolean(user.can_view_finance),
      permissions_detail: parseUserPerms(user),
      permissions,
    },
  });
});

router.post('/auth/logout', (req, res) => {
  const db = getDb();
  const tokens = extractRequestTokens(req);
  for (const token of tokens) {
    revokeToken(db, token);
  }
  clearAuthCookie(req, res);
  res.json({ ok: true });
});

router.get('/auth/me', (req, res) => {
  if (!req.user) {
    // 자동 로그인 편의용 기본 admin 정보는 반환하지 않고 미인증 표시
    return res.json({ authenticated: false, user: null });
  }
  const activeToken = req.authToken && req.authToken.startsWith('erp1.')
    ? req.authToken
    : signAuthToken(req.user);
  setAuthCookie(req, res, activeToken);
  res.json({ authenticated: true, user: req.user, token: activeToken });
});

// ===== 사용자 관리 (3명+ 계정 및 사업자별/세부 권한) =====
router.get('/users', (req, res) => {
  const db = getDb();
  const users = db.prepare('SELECT id, username, name, title, phone, role, can_view_cost, can_view_finance, permissions_json, is_active, created_at FROM users WHERE is_active = 1 ORDER BY id').all();
  const perms = db.prepare('SELECT * FROM user_entity_permissions').all();
  res.json(users.map((u) => ({
    ...u,
    permissions_detail: parseUserPerms(u),
    permissions: perms.filter((p) => p.user_id === u.id),
  })));
});

router.post('/users', (req, res) => {
  const db = getDb();
  const { username, password, name, title, phone, role, can_view_cost, can_view_finance, permissions_detail } = req.body || {};
  if (!username || !password || !name) return res.status(400).json({ error: '아이디, 비밀번호, 이름은 필수입니다.' });
  const roleVal = role || 'staff';
  const permsObj = {
    ...(roleVal === 'admin' ? DEFAULT_ADMIN_PERMS : DEFAULT_STAFF_PERMS),
    ...(permissions_detail || {}),
  };
  const cvc = roleVal === 'admin' ? 1 : (can_view_cost ?? permsObj.cost_view ? 1 : 0);
  const cvf = roleVal === 'admin' ? 1 : (can_view_finance ?? permsObj.finance_view ? 1 : 0);
  permsObj.cost_view = Boolean(cvc);
  permsObj.finance_view = Boolean(cvf);
  try {
    const r = db.prepare(`
      INSERT INTO users (username, password_hash, name, title, phone, role, can_view_cost, can_view_finance, permissions_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(username, hashPassword(password), name, title || '', phone || '', roleVal, cvc, cvf, JSON.stringify(permsObj));
    const entities = db.prepare('SELECT id FROM business_entities').all();
    const insP = db.prepare('INSERT OR IGNORE INTO user_entity_permissions (user_id, entity_id, can_access, can_view_cost, can_view_finance) VALUES (?, ?, 1, ?, ?)');
    for (const e of entities) insP.run(r.lastInsertRowid, e.id, cvc, cvf);
    res.status(201).json({ id: Number(r.lastInsertRowid), username, name, role: roleVal, permissions_detail: permsObj });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/users/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const { name, title, phone, role, can_view_cost, can_view_finance, is_active, password, permissions, permissions_detail } = req.body || {};
  const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: '사용자를 찾을 수 없습니다.' });

  const nextRole = role ?? existing.role;
  const curPerms = parseUserPerms(existing);
  const nextPerms = permissions_detail
    ? { ...(nextRole === 'admin' ? DEFAULT_ADMIN_PERMS : curPerms), ...permissions_detail }
    : (nextRole === 'admin' ? { ...DEFAULT_ADMIN_PERMS } : curPerms);
  const nextCost = can_view_cost !== undefined ? (can_view_cost ? 1 : 0) : (nextPerms.cost_view ? 1 : 0);
  const nextFin = can_view_finance !== undefined ? (can_view_finance ? 1 : 0) : (nextPerms.finance_view ? 1 : 0);
  nextPerms.cost_view = Boolean(nextCost);
  nextPerms.finance_view = Boolean(nextFin);

  const pwChanged = Boolean(password);
  const pwChangedAt = pwChanged ? Date.now() : Number(existing.password_changed_at || 0);
  db.prepare(`
    UPDATE users SET
      name = ?, title = ?, phone = ?, role = ?,
      can_view_cost = ?, can_view_finance = ?, permissions_json = ?, is_active = ?,
      password_hash = ?, password_changed_at = ?
    WHERE id = ?
  `).run(
    name ?? existing.name,
    title ?? existing.title,
    phone ?? existing.phone,
    nextRole,
    nextCost,
    nextFin,
    JSON.stringify(nextPerms),
    is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active,
    pwChanged ? hashPassword(password) : existing.password_hash,
    pwChangedAt,
    id
  );

  let refreshedToken;
  if (pwChanged) {
    try {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    } catch {
      // 무시
    }
    if (req.user && Number(req.user.id) === id) {
      const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      if (updatedUser) {
        refreshedToken = signAuthToken(updatedUser);
        try {
          db.prepare(`INSERT OR REPLACE INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now','localtime','+30 days'))`).run(refreshedToken, id);
        } catch {
          // 무시
        }
        setAuthCookie(req, res, refreshedToken);
      }
    }
  }

  if (Array.isArray(permissions)) {
    const up = db.prepare(`
      INSERT INTO user_entity_permissions (user_id, entity_id, can_access, can_view_cost, can_view_finance)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id, entity_id) DO UPDATE SET
        can_access = excluded.can_access,
        can_view_cost = excluded.can_view_cost,
        can_view_finance = excluded.can_view_finance
    `);
    for (const p of permissions) {
      up.run(id, Number(p.entity_id), p.can_access ? 1 : 0, p.can_view_cost ? 1 : 0, p.can_view_finance ? 1 : 0);
    }
  }
  res.json({ ok: true, permissions_detail: nextPerms, ...(refreshedToken ? { token: refreshedToken } : {}) });
});

router.delete('/users/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: '사용자를 찾을 수 없습니다.' });
  if (target.username === 'admin') return res.status(400).json({ error: '기본 대표 관리자(admin) 계정은 삭제할 수 없습니다.' });
  db.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  res.json({ ok: true });
});

// ===== N개 멀티 사업자 관리 (무제한 추가/수정/직인 업로드) =====
router.get('/entities', (req, res) => {
  const db = getDb();
  let rows = db.prepare('SELECT * FROM business_entities WHERE is_active = 1 ORDER BY id').all();
  if (req.user && req.user.role !== 'admin' && req.user.permissions?.length) {
    const allowed = new Set(req.user.permissions.filter((p) => p.can_access).map((p) => p.entity_id));
    rows = rows.filter((r) => allowed.has(r.id));
  }
  res.json(rows);
});

router.post('/entities', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.name) return res.status(400).json({ error: '사업자명(상호)은 필수입니다.' });
  if (isSingleEntityMode()) {
    const activeCount = db.prepare('SELECT COUNT(*) as cnt FROM business_entities WHERE is_active = 1').get().cnt;
    const maxEnt = getMaxEntities() || 1;
    if (activeCount >= maxEnt) {
      return res.status(400).json({
        error: `본 배포판은 사업자 ${maxEnt}개만 등록할 수 있습니다. 기존 사업자를 수정하거나 삭제 후 등록하세요.`,
        code: 'MAX_ENTITIES_REACHED',
      });
    }
  }
  const vatCycle = b.vat_cycle || (b.entity_type === 'individual' ? 'semiannual' : b.entity_type === 'simplified' ? 'annual' : 'quarterly');
  const r = db.prepare(`
    INSERT INTO business_entities (
      name, entity_type, biz_no, corp_no, ceo_name, biz_type, biz_item,
      address, phone, fax, email, manager_name, manager_phone, slogan,
      doc_prefix, color_badge, vat_cycle,
      default_dc_outdoor, default_dc_indoor, default_dc_panel,
      default_dc_single, default_dc_erv, default_dc_option
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    b.name, b.entity_type || 'corporation', b.biz_no || '', b.corp_no || '', b.ceo_name || '',
    b.biz_type || '건설업, 도소매업', b.biz_item || '시스템에어컨 설치 및 납품',
    b.address || '', b.phone || '', b.fax || '', b.email || '',
    b.manager_name || '', b.manager_phone || '', b.slogan || '인연을 소중하게 생각하는 기업입니다',
    b.doc_prefix || `ENT${Date.now().toString().slice(-3)}`, b.color_badge || '#7c3aed', vatCycle,
    b.default_dc_outdoor ?? 0.62, b.default_dc_indoor ?? 0.65, b.default_dc_panel ?? 0.65,
    b.default_dc_single ?? 0.65, b.default_dc_erv ?? 0.70, b.default_dc_option ?? 1.0
  );
  const newId = Number(r.lastInsertRowid);
  // 기본 계좌 1개 생성 + 관리자 권한 자동 부여
  db.prepare(`INSERT INTO bank_accounts (entity_id, account_type, name, bank_name) VALUES (?, 'bank', ?, '')`).run(newId, `${b.name} 주거래 통장`);
  const users = db.prepare('SELECT id, role, can_view_cost, can_view_finance FROM users').all();
  const insP = db.prepare('INSERT OR IGNORE INTO user_entity_permissions (user_id, entity_id, can_access, can_view_cost, can_view_finance) VALUES (?, ?, 1, ?, ?)');
  for (const u of users) insP.run(u.id, newId, u.role === 'admin' ? 1 : u.can_view_cost, u.role === 'admin' ? 1 : u.can_view_finance);
  res.status(201).json(db.prepare('SELECT * FROM business_entities WHERE id = ?').get(newId));
});

router.patch('/entities/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM business_entities WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: '사업자를 찾을 수 없습니다.' });
  const b = req.body || {};
  if (isSingleEntityMode() && b.is_active === 1 && !existing.is_active) {
    const activeCount = db.prepare('SELECT COUNT(*) as cnt FROM business_entities WHERE is_active = 1 AND id != ?').get(id).cnt;
    if (activeCount >= (getMaxEntities() || 1)) {
      return res.status(400).json({ error: '본 배포판은 활성 사업자 1개만 사용할 수 있습니다.' });
    }
  }
  const fields = [
    'name', 'entity_type', 'biz_no', 'corp_no', 'ceo_name', 'biz_type', 'biz_item',
    'address', 'phone', 'fax', 'email', 'manager_name', 'manager_phone', 'slogan',
    'doc_prefix', 'color_badge', 'vat_cycle', 'is_active',
    'default_dc_outdoor', 'default_dc_indoor', 'default_dc_panel',
    'default_dc_single', 'default_dc_erv', 'default_dc_option',
  ];
  const sets = [];
  const vals = [];
  for (const f of fields) {
    if (b[f] !== undefined) {
      sets.push(`${f} = ?`);
      vals.push(b[f]);
    }
  }
  if (sets.length > 0) {
    vals.push(id);
    db.prepare(`UPDATE business_entities SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  res.json(db.prepare('SELECT * FROM business_entities WHERE id = ?').get(id));
});

router.post('/entities/:id/stamp', stampUpload.single('file'), (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  if (!req.file) return res.status(400).json({ error: '직인 이미지 파일이 필요합니다.' });
  const relPath = `/uploads/stamps/${req.file.filename}`;
  db.prepare('UPDATE business_entities SET stamp_path = ? WHERE id = ?').run(relPath, id);
  res.json({ ok: true, stamp_path: relPath });
});

router.delete('/entities/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM business_entities WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '사업자를 찾을 수 없습니다.' });

  if (req.query.force === '1') {
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM claims WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM cashbook_entries WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM withholding_records WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM tax_invoices WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM receipt_uploads WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM project_costs WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM billing_payments WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM billing_schedules WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM extra_works WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM contracts WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM estimates WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM schedules WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM sites WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM bank_accounts WHERE entity_id = ?').run(id);
      db.prepare('DELETE FROM business_entities WHERE id = ?').run(id);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      return res.status(500).json({ error: err.message });
    }
    return res.json({ ok: true, deleted: 'permanent' });
  }

  db.prepare('UPDATE business_entities SET is_active = 0 WHERE id = ?').run(id);
  res.json({ ok: true, deleted: 'hidden' });
});

// ===== 대시보드 (단일 사업자 OR 관리자 전체 사업자 통합 요약) =====
router.get('/dashboard', (req, res) => {
  const db = getDb();
  const entityId = req.query.entity_id && req.query.entity_id !== 'all' ? Number(req.query.entity_id) : null;
  const whereEnt = entityId ? 'WHERE entity_id = ?' : '';
  const params = entityId ? [entityId] : [];

  const stageRows = db.prepare(`SELECT stage, COUNT(*) as count FROM sites ${whereEnt} GROUP BY stage`).all(...params);
  const stageCounts = {};
  for (const r of stageRows) stageCounts[r.stage] = r.count;

  const contractAgg = db.prepare(`
    SELECT COUNT(*) as count, COALESCE(SUM(total_contract_amount), 0) as total_contract,
           COALESCE(SUM(total_supply_amount), 0) as total_supply
    FROM contracts ${whereEnt ? `${whereEnt} AND status != 'cancelled'` : "WHERE status != 'cancelled'"}
  `).get(...params);

  const billingAgg = db.prepare(`
    SELECT COALESCE(SUM(total_amount), 0) as total_billed,
           COALESCE(SUM(paid_amount), 0) as total_paid,
           COALESCE(SUM(total_amount - paid_amount), 0) as receivable
    FROM billing_schedules ${whereEnt}
  `).get(...params);

  const costAgg = db.prepare(`
    SELECT COALESCE(SUM(supply_amount), 0) as total_cost_supply,
           COALESCE(SUM(total_amount), 0) as total_cost_total,
           COALESCE(SUM(CASE WHEN payment_status = 'unpaid' THEN total_amount ELSE 0 END), 0) as payable
    FROM project_costs ${whereEnt}
  `).get(...params);

  const missingEvidence = db.prepare(`
    SELECT COUNT(*) as cnt FROM cashbook_entries
    ${whereEnt ? `${whereEnt} AND tx_type='out' AND evidence_type='none'` : "WHERE tx_type='out' AND evidence_type='none'"}
  `).get(...params).cnt;

  const upcomingSchedules = db.prepare(`
    SELECT s.*, st.name as site_name, e.name as entity_name, e.color_badge
    FROM schedules s
    LEFT JOIN sites st ON st.id = s.site_id
    LEFT JOIN business_entities e ON e.id = s.entity_id
    ${entityId ? 'WHERE s.entity_id = ?' : 'WHERE 1=1'}
    AND s.status NOT IN ('done','cancelled')
    AND date(s.start_at) >= date('now','localtime','-1 day')
    ORDER BY s.start_at ASC LIMIT 10
  `).all(...params);

  // 사업자별 비교 요약 (전체 통합 보기용)
  const entitySummaries = db.prepare(`
    SELECT e.id, e.name, e.entity_type, e.color_badge, e.vat_cycle,
      (SELECT COUNT(*) FROM sites s WHERE s.entity_id = e.id) as site_count,
      (SELECT COALESCE(SUM(c.total_contract_amount),0) FROM contracts c WHERE c.entity_id = e.id AND c.status != 'cancelled') as contract_total,
      (SELECT COALESCE(SUM(b.total_amount - b.paid_amount),0) FROM billing_schedules b WHERE b.entity_id = e.id) as receivable,
      (SELECT COALESCE(SUM(pc.total_amount),0) FROM project_costs pc WHERE pc.entity_id = e.id) as cost_total
    FROM business_entities e WHERE e.is_active = 1 ORDER BY e.id
  `).all();

  // 소비자 크레임(A/S) 현황 및 처리 리스트
  const claimWhere = entityId ? 'WHERE c.entity_id = ?' : 'WHERE 1=1';
  const openClaimCount = db.prepare(`SELECT COUNT(*) as cnt FROM claims c ${claimWhere} AND c.status IN ('received','in_progress')`).get(...params).cnt;
  const recentClaims = db.prepare(`
    SELECT c.*, e.name as entity_name, e.color_badge
    FROM claims c
    LEFT JOIN business_entities e ON e.id = c.entity_id
    ${claimWhere}
    ORDER BY CASE WHEN c.status IN ('received','in_progress') THEN 0 ELSE 1 END ASC, c.scheduled_date ASC, c.id DESC
    LIMIT 10
  `).all(...params);

  res.json({
    entity_id: entityId || 'all',
    stageCounts,
    contracts: contractAgg,
    billing: billingAgg,
    costs: canUserViewCost(req.user, entityId) ? costAgg : null,
    missingEvidenceCount: missingEvidence,
    upcomingSchedules,
    openClaimCount,
    recentClaims,
    entitySummaries: canUserViewFinance(req.user, entityId) ? entitySummaries : entitySummaries.map((e) => ({ ...e, cost_total: null })),
  });
});

// ===== DB 원클릭 백업 =====
router.post('/backup', (req, res) => {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dest = path.join(BACKUPS_DIR, `erp_backup_${stamp}.db`);
    fs.copyFileSync(DB_PATH, dest);
    res.json({ ok: true, file: path.basename(dest), path: dest });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/backups', (req, res) => {
  const files = fs.readdirSync(BACKUPS_DIR)
    .filter((f) => f.endsWith('.db'))
    .map((f) => {
      const st = fs.statSync(path.join(BACKUPS_DIR, f));
      return { name: f, size: st.size, created_at: st.mtime.toISOString() };
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  res.json(files);
});

export default router;
