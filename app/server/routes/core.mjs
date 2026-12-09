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

export function attachAuth(req, res, next) {
  const db = getDb();
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : (req.query.token || '');

  if (token) {
    const row = db.prepare(`
      SELECT u.id, u.username, u.name, u.title, u.role, u.can_view_cost, u.can_view_finance, u.permissions_json
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > datetime('now','localtime') AND u.is_active = 1
    `).get(token);
    if (row) {
      req.user = { ...row, permissions_detail: parseUserPerms(row) };
      req.user.permissions = db.prepare('SELECT * FROM user_entity_permissions WHERE user_id = ?').all(row.id);
      return next();
    }
  }
  // 로컬/CLI 편의: X-ERP-CLI: 1 또는 미로그인 시 기본 관리자 세션 없는 경우 read-only/admin fallback 제어
  if (req.headers['x-erp-cli'] === '1') {
    const admin = db.prepare("SELECT id, username, name, title, role, can_view_cost, can_view_finance, permissions_json FROM users WHERE role='admin' LIMIT 1").get();
    if (admin) {
      req.user = { ...admin, permissions_detail: parseUserPerms(admin) };
      req.user.permissions = db.prepare('SELECT * FROM user_entity_permissions WHERE user_id = ?').all(admin.id);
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
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '아이디와 비밀번호를 입력하세요.' });
  const user = db.prepare('SELECT * FROM users WHERE username = ? AND is_active = 1').get(username);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: '아이디 또는 비밀번호가 일치하지 않습니다.' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now','localtime','+30 days'))`).run(token, user.id);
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
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.json({ ok: true });
});

router.get('/auth/me', (req, res) => {
  if (!req.user) {
    // 자동 로그인 편의용 기본 admin 정보는 반환하지 않고 미인증 표시
    return res.json({ authenticated: false, user: null });
  }
  res.json({ authenticated: true, user: req.user });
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

  db.prepare(`
    UPDATE users SET
      name = ?, title = ?, phone = ?, role = ?,
      can_view_cost = ?, can_view_finance = ?, permissions_json = ?, is_active = ?,
      password_hash = ?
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
    password ? hashPassword(password) : existing.password_hash,
    id
  );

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
  res.json({ ok: true, permissions_detail: nextPerms });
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
