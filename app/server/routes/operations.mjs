import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { getDb, UPLOADS_DIR } from '../db.mjs';
import { loadEstimateFull } from './estimates.mjs';
import { numberToKorean } from '../calcEngine.mjs';
import { buildContractWorksheet } from '../contractExcel.mjs';
import { getTemplate } from '../docTemplates.mjs';
import { isAdminOrHasPerm } from './core.mjs';

const router = express.Router();

function decodeOriginalName(name) {
  if (!name) return '';
  if (/[^\u0000-\u00ff]/.test(name)) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\uFFFD') ? name : decoded;
}

const makeUploader = (subDir, prefix) => multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dest = path.join(UPLOADS_DIR, subDir);
      try {
        fs.mkdirSync(dest, { recursive: true });
        cb(null, dest);
      } catch (err) {
        cb(err);
      }
    },
    filename: (req, file, cb) => {
      const orig = decodeOriginalName(file.originalname || '');
      const ext = path.extname(orig).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
      cb(null, `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`);
    },
  }),
});

const drawingUpload = makeUploader('drawings', 'dwg');
const contractUpload = makeUploader('contracts', 'con');
const partnerUpload = makeUploader('partners', 'ptn');

const DEFAULT_STEPS = [
  ['order', '장비·자재 발주'],
  ['delivery', '장비 현장 반입 (중도금 60% 확인)'],
  ['piping', '배관·덕트 선시공'],
  ['install', '장비 설치·마감'],
  ['commissioning', '시운전·점검 (잔금 10% 확인)'],
  ['handover', '준공 및 인수인계'],
];

// ================= 1. 현장(프로젝트) · 미팅 · 도면 관리 =================
function parsePositiveInt(val) {
  if (val === undefined || val === null || val === '' || val === 'all') return null;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function resolveValidPartnerId(db, rawId) {
  const pid = parsePositiveInt(rawId);
  if (!pid) return null;
  const found = db.prepare('SELECT id FROM partners WHERE id = ?').get(pid);
  return found ? pid : null;
}

function resolveValidUserId(db, rawId) {
  const uid = parsePositiveInt(rawId);
  if (!uid) return null;
  const found = db.prepare('SELECT id FROM users WHERE id = ?').get(uid);
  return found ? uid : null;
}

function resolveOrEnsureEntity(db, requestedEntityId) {
  const reqId = parsePositiveInt(requestedEntityId);
  if (reqId) {
    const exact = db.prepare('SELECT * FROM business_entities WHERE id = ? AND is_active = 1').get(reqId);
    if (exact) return { entity: exact, autoCreated: false };
    const anyMatch = db.prepare('SELECT * FROM business_entities WHERE id = ?').get(reqId);
    if (anyMatch) return { entity: anyMatch, autoCreated: false };
  }
  const firstActive = db.prepare('SELECT * FROM business_entities WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
  if (firstActive) return { entity: firstActive, autoCreated: false };

  // 웹 최초 접속 시 사업자가 아직 미등록이어도 현장 등록이 바로 되도록 기본 사업자 자동 생성 (설정에서 언제든 수정 가능)
  const ins = db.prepare(`
    INSERT INTO business_entities (
      name, entity_type, biz_no, ceo_name, address, phone,
      doc_prefix, color_badge, vat_cycle, is_active
    ) VALUES (?, 'corporation', '', '', '', '', 'SITE', '#2563eb', 'quarterly', 1)
  `).run('기본 사업자');
  const newEntityId = Number(ins.lastInsertRowid);
  try {
    db.prepare(`INSERT INTO bank_accounts (entity_id, account_type, name, bank_name) VALUES (?, 'bank', '기본 주거래 통장', '')`).run(newEntityId);
    const users = db.prepare('SELECT id, role, can_view_cost, can_view_finance FROM users').all();
    const insP = db.prepare('INSERT OR IGNORE INTO user_entity_permissions (user_id, entity_id, can_access, can_view_cost, can_view_finance) VALUES (?, ?, 1, ?, ?)');
    for (const u of users) {
      insP.run(u.id, newEntityId, u.role === 'admin' ? 1 : u.can_view_cost, u.role === 'admin' ? 1 : u.can_view_finance);
    }
  } catch (err) {
    console.warn('[HVAC ERP] 기본 사업자 보조 데이터 초기화 경고:', err.message);
  }
  const created = db.prepare('SELECT * FROM business_entities WHERE id = ?').get(newEntityId);
  return { entity: created, autoCreated: true };
}

function loadSiteFull(db, id) {
  const site = db.prepare(`
    SELECT s.*, COALESCE(e.name, '기본 사업자') as entity_name, COALESCE(e.color_badge, '#2563eb') as color_badge, p.name as partner_name
    FROM sites s
    LEFT JOIN business_entities e ON e.id = s.entity_id
    LEFT JOIN partners p ON p.id = s.client_partner_id
    WHERE s.id = ?
  `).get(id);
  if (!site) return null;

  const meetings = db.prepare('SELECT * FROM site_meetings WHERE site_id = ? ORDER BY meeting_date DESC, id DESC').all(id);
  const drawings = db.prepare('SELECT * FROM site_drawings WHERE site_id = ? ORDER BY id DESC').all(id);
  const estimates = db.prepare('SELECT id, estimate_no, revision_no, version_label, estimate_type, status, is_locked, issue_date, revision_reason, totals_json FROM estimates WHERE site_id = ? ORDER BY estimate_type ASC, revision_no ASC, id ASC').all(id)
    .map((e) => ({ ...e, summary: JSON.parse(e.totals_json || '{}') }));
  const contracts = db.prepare('SELECT * FROM contracts WHERE site_id = ? ORDER BY id DESC').all(id);
  const tasks = db.prepare('SELECT * FROM construction_tasks WHERE site_id = ? ORDER BY sort_order, id').all(id);
  const schedules = db.prepare('SELECT * FROM schedules WHERE site_id = ? ORDER BY start_at ASC').all(id);
  const receipts = db.prepare('SELECT * FROM receipt_uploads WHERE site_id = ? ORDER BY receipt_date DESC, id DESC').all(id);
  const claims = db.prepare('SELECT * FROM claims WHERE site_id = ? ORDER BY id DESC').all(id);

  return { ...site, meetings, drawings, estimates, contracts, tasks, schedules, receipts, claims };
}

router.get('/sites', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  const entityIdFilter = parsePositiveInt(req.query.entity_id);
  if (entityIdFilter) {
    conds.push('s.entity_id = ?');
    params.push(entityIdFilter);
  }
  if (req.query.stage && req.query.stage !== 'all') {
    conds.push('s.stage = ?');
    params.push(req.query.stage);
  }
  if (req.query.q) {
    conds.push('(s.name LIKE ? OR s.project_name LIKE ? OR s.client_name LIKE ? OR s.contact_name LIKE ? OR s.address LIKE ? OR s.manager_name LIKE ? OR s.subcontractor_name LIKE ? OR s.notes LIKE ? OR p.name LIKE ?)');
    const like = `%${req.query.q}%`;
    params.push(like, like, like, like, like, like, like, like, like);
  }

  const rows = db.prepare(`
    SELECT s.*, COALESCE(e.name, '기본 사업자') as entity_name, COALESCE(e.color_badge, '#2563eb') as color_badge, p.name as partner_name,
      (SELECT COUNT(*) FROM estimates est WHERE est.site_id = s.id) as estimate_count,
      (SELECT id FROM estimates est WHERE est.site_id = s.id AND est.status = 'final_confirmed' AND est.estimate_type != 'additional' LIMIT 1) as final_estimate_id,
      (SELECT id FROM contracts c WHERE c.site_id = s.id AND c.status != 'cancelled' ORDER BY c.id DESC LIMIT 1) as contract_id,
      (SELECT total_contract_amount FROM contracts c WHERE c.site_id = s.id AND c.status != 'cancelled' ORDER BY c.id DESC LIMIT 1) as contract_amount,
      (SELECT COALESCE(SUM(total_amount - paid_amount), 0) FROM billing_schedules b WHERE b.site_id = s.id) as receivable,
      (SELECT COUNT(*) FROM claims cl WHERE cl.site_id = s.id) as claim_count,
      (SELECT COUNT(*) FROM claims cl WHERE cl.site_id = s.id AND cl.status IN ('received','in_progress')) as open_claim_count
    FROM sites s
    LEFT JOIN business_entities e ON e.id = s.entity_id
    LEFT JOIN partners p ON p.id = s.client_partner_id
    WHERE ${conds.join(' AND ')}
    ORDER BY s.id DESC
  `).all(...params);
  res.json(rows);
});

router.get('/sites/:id', (req, res) => {
  const db = getDb();
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: '유효하지 않은 현장 ID입니다.' });
  const full = loadSiteFull(db, id);
  if (!full) return res.status(404).json({ error: '현장을 찾을 수 없습니다.' });
  res.json(full);
});

router.post('/sites', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  const siteName = String(b.name || '').trim();
  if (!siteName) return res.status(400).json({ error: '현장명(name)은 필수입니다.' });

  const { entity, autoCreated } = resolveOrEnsureEntity(db, b.entity_id);
  if (!entity) return res.status(404).json({ error: '사업자를 찾을 수 없습니다.' });

  const clientPartnerId = resolveValidPartnerId(db, b.client_partner_id);
  const managerUserId = resolveValidUserId(db, b.manager_user_id ?? req.user?.id);
  const projectName = String(b.project_name || '').trim() || siteName;

  const seq = db.prepare('SELECT COUNT(*) + 1 as n FROM sites WHERE entity_id = ?').get(entity.id).n;
  const siteCode = `${entity.doc_prefix || 'S'}-${new Date().getFullYear()}-${String(seq).padStart(3, '0')}`;

  db.exec('BEGIN');
  let siteId;
  try {
    const r = db.prepare(`
      INSERT INTO sites (
        entity_id, site_code, project_name, name, client_partner_id, client_name,
        contact_name, contact_phone, address, building_type, stage, manager_user_id,
        manager_name, subcontractor_name, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entity.id,
      siteCode,
      projectName,
      siteName,
      clientPartnerId,
      String(b.client_name || '').trim(),
      String(b.contact_name || '').trim(),
      String(b.contact_phone || '').trim(),
      String(b.address || '').trim(),
      String(b.building_type || '').trim(),
      String(b.stage || 'meeting').trim() || 'meeting',
      managerUserId,
      String(b.manager_name ?? req.user?.name ?? '').trim(),
      String(b.subcontractor_name || '').trim(),
      String(b.notes || '')
    );
    siteId = Number(r.lastInsertRowid);

    // 기본 6단계 시공 공정 체크리스트 자동 초기화
    const insStep = db.prepare('INSERT INTO construction_tasks (site_id, step_key, step_label, sort_order) VALUES (?, ?, ?, ?)');
    DEFAULT_STEPS.forEach(([k, label], idx) => insStep.run(siteId, k, label, idx + 1));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: `현장 등록 중 오류가 발생했습니다: ${err.message}` });
  }

  const created = loadSiteFull(db, siteId);
  res.status(201).json({ ...created, entity_auto_created: autoCreated });
});

router.patch('/sites/:id', (req, res) => {
  const db = getDb();
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: '유효하지 않은 현장 ID입니다.' });
  const ex = db.prepare('SELECT * FROM sites WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '현장을 찾을 수 없습니다.' });

  const b = req.body || {};
  if (b.name !== undefined && !String(b.name).trim()) {
    return res.status(400).json({ error: '현장명은 비워둘 수 없습니다.' });
  }

  const sets = [];
  const vals = [];
  const pushField = (col, val) => {
    sets.push(`${col} = ?`);
    vals.push(val);
  };

  if (b.entity_id !== undefined) {
    const eid = parsePositiveInt(b.entity_id);
    if (eid) {
      const ent = db.prepare('SELECT id FROM business_entities WHERE id = ?').get(eid);
      if (ent) pushField('entity_id', eid);
    }
  }
  if (b.client_partner_id !== undefined) {
    pushField('client_partner_id', resolveValidPartnerId(db, b.client_partner_id));
  }
  if (b.manager_user_id !== undefined) {
    pushField('manager_user_id', resolveValidUserId(db, b.manager_user_id));
  }

  const textFields = ['project_name', 'name', 'client_name', 'contact_name', 'contact_phone', 'address', 'building_type', 'stage', 'manager_name', 'subcontractor_name', 'notes'];
  for (const f of textFields) {
    if (b[f] !== undefined) {
      const v = b[f] === null ? '' : String(b[f]);
      pushField(f, f === 'notes' ? v : v.trim());
    }
  }

  sets.push("updated_at = datetime('now','localtime')");
  vals.push(id);
  db.prepare(`UPDATE sites SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  res.json(loadSiteFull(db, id));
});

// ★ 현장 삭제 (연결된 계약·견적·수금·비용·일정·크레임 등 안전하게 정리 후 삭제)
router.delete('/sites/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM sites WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '현장을 찾을 수 없습니다.' });
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM claims WHERE site_id = ?').run(id);
    db.prepare('UPDATE cashbook_entries SET site_id = NULL WHERE site_id = ?').run(id);
    db.prepare('UPDATE tax_invoices SET site_id = NULL WHERE site_id = ?').run(id);
    db.prepare('UPDATE withholding_records SET site_id = NULL WHERE site_id = ?').run(id);
    db.prepare('DELETE FROM receipt_uploads WHERE site_id = ?').run(id);
    db.prepare('DELETE FROM project_costs WHERE site_id = ?').run(id);
    db.prepare('DELETE FROM schedules WHERE site_id = ?').run(id);
    db.prepare('DELETE FROM billing_schedules WHERE site_id = ?').run(id);
    db.prepare('DELETE FROM extra_works WHERE site_id = ?').run(id);
    db.prepare('DELETE FROM contracts WHERE site_id = ?').run(id);
    db.prepare('DELETE FROM estimates WHERE site_id = ?').run(id);
    db.prepare('DELETE FROM sites WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: err.message });
  }
  res.json({ ok: true, deleted_id: id });
});

// 현장 미팅 일지 등록 (+ 캘린더 자동 연동 옵션)
router.post('/sites/:id/meetings', (req, res) => {
  const db = getDb();
  const siteId = Number(req.params.id);
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  if (!site) return res.status(404).json({ error: '현장을 찾을 수 없습니다.' });
  const b = req.body || {};
  const summary = String(b.summary || '').trim();
  if (!summary) return res.status(400).json({ error: '미팅 내용을 입력하세요.' });
  const mDate = b.meeting_date || new Date().toISOString().slice(0, 10);
  const r = db.prepare('INSERT INTO site_meetings (site_id, meeting_date, attendees, summary, next_action, created_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(siteId, mDate, String(b.attendees || '').trim(), summary, String(b.next_action || '').trim(), req.user?.name || '관리자');

  if (b.add_to_schedule !== false) {
    db.prepare(`
      INSERT INTO schedules (entity_id, site_id, category, title, description, start_at, end_at, all_day, status)
      VALUES (?, ?, 'meeting', ?, ?, ?, ?, 1, 'done')
    `).run(site.entity_id, siteId, `[미팅] ${site.name}`, summary, mDate, mDate);
  }
  res.status(201).json(db.prepare('SELECT * FROM site_meetings WHERE id = ?').get(r.lastInsertRowid));
});

// 현장 미팅 일지 수정
router.patch('/sites/:id/meetings/:meetingId', (req, res) => {
  const db = getDb();
  const siteId = Number(req.params.id);
  const meetingId = Number(req.params.meetingId);
  const ex = db.prepare('SELECT * FROM site_meetings WHERE id = ? AND site_id = ?').get(meetingId, siteId);
  if (!ex) return res.status(404).json({ error: '미팅 기록을 찾을 수 없습니다.' });
  const b = req.body || {};
  const nextSummary = b.summary !== undefined ? String(b.summary).trim() : ex.summary;
  if (!nextSummary) return res.status(400).json({ error: '미팅 내용을 입력하세요.' });
  db.prepare(`
    UPDATE site_meetings
    SET meeting_date = ?, attendees = ?, summary = ?, next_action = ?
    WHERE id = ? AND site_id = ?
  `).run(
    b.meeting_date !== undefined ? String(b.meeting_date).trim() || ex.meeting_date : ex.meeting_date,
    b.attendees !== undefined ? String(b.attendees).trim() : ex.attendees,
    nextSummary,
    b.next_action !== undefined ? String(b.next_action).trim() : ex.next_action,
    meetingId,
    siteId
  );
  res.json(db.prepare('SELECT * FROM site_meetings WHERE id = ?').get(meetingId));
});

// 현장 미팅 일지 삭제
router.delete('/sites/:id/meetings/:meetingId', (req, res) => {
  const db = getDb();
  const siteId = Number(req.params.id);
  const meetingId = Number(req.params.meetingId);
  const ex = db.prepare('SELECT * FROM site_meetings WHERE id = ? AND site_id = ?').get(meetingId, siteId);
  if (!ex) return res.status(404).json({ error: '미팅 기록을 찾을 수 없습니다.' });
  db.prepare('DELETE FROM site_meetings WHERE id = ? AND site_id = ?').run(meetingId, siteId);
  res.json({ ok: true, deleted_id: meetingId });
});

// 현장 도면 파일 버전 업로드
router.post('/sites/:id/drawings', drawingUpload.single('file'), (req, res) => {
  const db = getDb();
  const siteId = Number(req.params.id);
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  if (!site) return res.status(404).json({ error: '현장을 찾을 수 없습니다.' });
  if (!req.file) return res.status(400).json({ error: '도면 파일(CAD/PDF/이미지)을 첨부하세요.' });

  const cnt = db.prepare('SELECT COUNT(*) as c FROM site_drawings WHERE site_id = ?').get(siteId).c;
  const verLabel = req.body.version_label || `v${cnt + 1}`;
  const origName = decodeOriginalName(req.file.originalname || req.file.filename);
  const title = req.body.title || origName;
  const relPath = `/uploads/drawings/${req.file.filename}`;

  const r = db.prepare(`
    INSERT INTO site_drawings (site_id, version_label, title, file_name, file_path, file_size, notes, uploaded_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(siteId, verLabel, title, origName, relPath, req.file.size, req.body.notes || '', req.user?.name || '관리자');

  if (site.stage === 'meeting') {
    db.prepare("UPDATE sites SET stage = 'drawing', updated_at = datetime('now','localtime') WHERE id = ?").run(siteId);
  }
  res.status(201).json(db.prepare('SELECT * FROM site_drawings WHERE id = ?').get(r.lastInsertRowid));
});

// 현장 도면 제목/메모 수정
router.patch('/sites/:id/drawings/:drawingId', (req, res) => {
  const db = getDb();
  const siteId = Number(req.params.id);
  const drawingId = Number(req.params.drawingId);
  const ex = db.prepare('SELECT * FROM site_drawings WHERE id = ? AND site_id = ?').get(drawingId, siteId);
  if (!ex) return res.status(404).json({ error: '도면을 찾을 수 없습니다.' });
  const b = req.body || {};
  db.prepare('UPDATE site_drawings SET version_label = ?, title = ?, notes = ? WHERE id = ? AND site_id = ?')
    .run(
      b.version_label !== undefined ? String(b.version_label).trim() || ex.version_label : ex.version_label,
      b.title !== undefined ? String(b.title).trim() || ex.title : ex.title,
      b.notes !== undefined ? String(b.notes) : ex.notes,
      drawingId,
      siteId
    );
  res.json(db.prepare('SELECT * FROM site_drawings WHERE id = ?').get(drawingId));
});

// 현장 도면 삭제
router.delete('/sites/:id/drawings/:drawingId', (req, res) => {
  const db = getDb();
  const siteId = Number(req.params.id);
  const drawingId = Number(req.params.drawingId);
  const ex = db.prepare('SELECT * FROM site_drawings WHERE id = ? AND site_id = ?').get(drawingId, siteId);
  if (!ex) return res.status(404).json({ error: '도면을 찾을 수 없습니다.' });
  db.prepare('DELETE FROM site_drawings WHERE id = ? AND site_id = ?').run(drawingId, siteId);
  if (ex.file_path && ex.file_path.startsWith('/uploads/drawings/')) {
    const abs = path.join(UPLOADS_DIR, 'drawings', path.basename(ex.file_path));
    try { if (fs.existsSync(abs)) fs.unlinkSync(abs); } catch {}
  }
  res.json({ ok: true, deleted_id: drawingId });
});

// 시공 공정 체크리스트 업데이트
router.patch('/sites/:id/tasks/:taskId', (req, res) => {
  const db = getDb();
  const taskId = Number(req.params.taskId);
  const ex = db.prepare('SELECT * FROM construction_tasks WHERE id = ?').get(taskId);
  if (!ex) return res.status(404).json({ error: '공정 항목을 찾을 수 없습니다.' });
  const b = req.body || {};
  const isDone = b.is_done !== undefined ? (b.is_done ? 1 : 0) : ex.is_done;
  const doneDate = isDone ? (b.done_date || ex.done_date || new Date().toISOString().slice(0, 10)) : '';
  db.prepare('UPDATE construction_tasks SET is_done = ?, done_date = ?, assignee = ?, notes = ? WHERE id = ?')
    .run(isDone, doneDate, b.assignee ?? ex.assignee, b.notes ?? ex.notes, taskId);
  res.json(db.prepare('SELECT * FROM construction_tasks WHERE id = ?').get(taskId));
});

// ================= 2. 거래처 & 자재/장비 매입처 전용 관리 =================
router.get('/partners', (req, res) => {
  const db = getDb();
  const conds = ['p.is_active = 1'];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    conds.push('(p.entity_id IS NULL OR p.entity_id = ?)');
    params.push(Number(req.query.entity_id));
  }
  if (req.query.partner_type && req.query.partner_type !== 'all') {
    const types = String(req.query.partner_type).split(',');
    conds.push(`p.partner_type IN (${types.map(() => '?').join(',')})`);
    params.push(...types);
  }
  if (req.query.q) {
    conds.push('(p.name LIKE ? OR p.contact_name LIKE ? OR p.handled_items LIKE ? OR p.biz_no LIKE ?)');
    const like = `%${req.query.q}%`;
    params.push(like, like, like, like);
  }

  const rows = db.prepare(`
    SELECT p.*,
      (SELECT COALESCE(SUM(pc.total_amount),0) FROM project_costs pc WHERE pc.partner_id = p.id) as total_purchased,
      (SELECT COALESCE(SUM(CASE WHEN pc.payment_status='unpaid' THEN pc.total_amount ELSE 0 END),0) FROM project_costs pc WHERE pc.partner_id = p.id) as total_payable,
      (SELECT COUNT(*) FROM material_items m WHERE m.primary_supplier_id = p.id AND m.is_active = 1) as linked_material_count
    FROM partners p
    WHERE ${conds.join(' AND ')}
    ORDER BY p.partner_type, p.name
  `).all(...params);
  res.json(rows);
});

router.post('/partners', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.name) return res.status(400).json({ error: '거래처명은 필수입니다.' });
  const r = db.prepare(`
    INSERT INTO partners (
      entity_id, partner_type, name, biz_no, ceo_name, contact_name, phone, email,
      address, bank_name, bank_account, bank_holder, handled_items, payment_terms, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    b.entity_id ? Number(b.entity_id) : null, b.partner_type || 'client', b.name,
    b.biz_no || '', b.ceo_name || '', b.contact_name || '', b.phone || '', b.email || '',
    b.address || '', b.bank_name || '', b.bank_account || '', b.bank_holder || '',
    b.handled_items || '', b.payment_terms || '', b.notes || ''
  );
  res.status(201).json(db.prepare('SELECT * FROM partners WHERE id = ?').get(r.lastInsertRowid));
});

router.patch('/partners/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM partners WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '거래처를 찾을 수 없습니다.' });
  const b = req.body || {};
  const fields = ['entity_id', 'partner_type', 'name', 'biz_no', 'ceo_name', 'contact_name', 'phone', 'email', 'address', 'bank_name', 'bank_account', 'bank_holder', 'handled_items', 'payment_terms', 'notes', 'is_active'];
  const sets = [];
  const vals = [];
  for (const f of fields) {
    if (b[f] !== undefined) { sets.push(`${f} = ?`); vals.push(f === 'entity_id' ? (b[f] ? Number(b[f]) : null) : b[f]); }
  }
  if (sets.length) {
    vals.push(id);
    db.prepare(`UPDATE partners SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  res.json(db.prepare('SELECT * FROM partners WHERE id = ?').get(id));
});

const PARTNER_DOC_COLS = {
  biz_license: { pathCol: 'biz_license_path', nameCol: 'biz_license_name' },
  bank_copy: { pathCol: 'bank_copy_path', nameCol: 'bank_copy_name' },
  other_doc: { pathCol: 'other_doc_path', nameCol: 'other_doc_name' },
};

router.post('/partners/:id/doc/:docType', partnerUpload.single('file'), (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM partners WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '거래처를 찾을 수 없습니다.' });
  const cfg = PARTNER_DOC_COLS[req.params.docType] || PARTNER_DOC_COLS.biz_license;
  if (!req.file) return res.status(400).json({ error: '첨부할 파일이 필요합니다.' });
  const origName = decodeOriginalName(req.file.originalname || req.file.filename);
  const relPath = `/uploads/partners/${req.file.filename}`;
  db.prepare(`UPDATE partners SET ${cfg.pathCol} = ?, ${cfg.nameCol} = ? WHERE id = ?`).run(relPath, origName, id);
  const updated = db.prepare('SELECT * FROM partners WHERE id = ?').get(id);
  res.json({ ok: true, doc_type: req.params.docType, path: relPath, file_name: origName, partner: updated });
});

router.delete('/partners/:id/doc/:docType', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM partners WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '거래처를 찾을 수 없습니다.' });
  const cfg = PARTNER_DOC_COLS[req.params.docType] || PARTNER_DOC_COLS.biz_license;
  const oldPath = ex[cfg.pathCol];
  db.prepare(`UPDATE partners SET ${cfg.pathCol} = '', ${cfg.nameCol} = '' WHERE id = ?`).run(id);
  if (oldPath && oldPath.startsWith('/uploads/partners/')) {
    const abs = path.join(UPLOADS_DIR, 'partners', path.basename(oldPath));
    try { if (fs.existsSync(abs)) fs.unlinkSync(abs); } catch {}
  }
  const updated = db.prepare('SELECT * FROM partners WHERE id = ?').get(id);
  res.json({ ok: true, partner: updated });
});

router.delete('/partners/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM partners WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '거래처를 찾을 수 없습니다.' });
  db.prepare('UPDATE partners SET is_active = 0 WHERE id = ?').run(id);
  res.json({ ok: true });
});

// ================= 3. 계약서 (최종확정 견적서 자동 반영 · 30/60/10 수금 · 추가공사) =================
export function recalcContractTotals(db, contractId) {
  const c = db.prepare('SELECT * FROM contracts WHERE id = ?').get(contractId);
  if (!c) return null;
  const exAgg = db.prepare("SELECT COALESCE(SUM(supply_amount),0) as s, COALESCE(SUM(vat_amount),0) as v, COALESCE(SUM(total_amount),0) as t FROM extra_works WHERE contract_id = ? AND status = 'confirmed'").get(contractId);
  const totS = c.base_supply_amount + exAgg.s;
  const totV = c.base_vat_amount + exAgg.v;
  const totT = c.base_total_amount + exAgg.t;
  db.prepare(`
    UPDATE contracts SET
      extra_supply_amount = ?, extra_vat_amount = ?, extra_total_amount = ?,
      total_supply_amount = ?, total_vat_amount = ?, total_contract_amount = ?,
      updated_at = datetime('now','localtime')
    WHERE id = ?
  `).run(exAgg.s, exAgg.v, exAgg.t, totS, totV, totT, contractId);
  return db.prepare('SELECT * FROM contracts WHERE id = ?').get(contractId);
}

router.get('/contracts', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    conds.push('c.entity_id = ?');
    params.push(Number(req.query.entity_id));
  }
  if (req.query.site_id) {
    conds.push('c.site_id = ?');
    params.push(Number(req.query.site_id));
  }
  const rows = db.prepare(`
    SELECT c.*, s.name as site_name, s.client_name, s.address as site_address,
           e.name as entity_name, e.color_badge,
           est.estimate_no, est.version_label as estimate_version,
           (SELECT COALESCE(SUM(paid_amount),0) FROM billing_schedules b WHERE b.contract_id = c.id) as paid_total
    FROM contracts c
    JOIN sites s ON s.id = c.site_id
    JOIN business_entities e ON e.id = c.entity_id
    JOIN estimates est ON est.id = c.final_estimate_id
    WHERE ${conds.join(' AND ')}
    ORDER BY c.id DESC
  `).all(...params);
  res.json(rows);
});

function loadContractFull(db, id) {
  const c = db.prepare(`
    SELECT c.*, s.name as site_name, s.client_partner_id, s.client_name as site_client_name,
           s.contact_name, s.contact_phone, s.address as site_address,
           p.name as partner_name, p.biz_no as partner_biz_no, p.ceo_name as partner_ceo, p.address as partner_address,
           e.name as entity_name, e.ceo_name as entity_ceo, e.biz_no as entity_biz_no,
           e.address as entity_address, e.phone as entity_phone, e.stamp_path as entity_stamp_path,
           est.estimate_no, est.version_label as estimate_version
    FROM contracts c
    JOIN sites s ON s.id = c.site_id
    LEFT JOIN partners p ON p.id = s.client_partner_id
    JOIN business_entities e ON e.id = c.entity_id
    JOIN estimates est ON est.id = c.final_estimate_id
    WHERE c.id = ?
  `).get(id);
  if (!c) return null;

  // partner_id가 미연결인 경우 발주처 상호명으로 거래처 테이블 보조 조회
  let fallbackPartner = null;
  if (!c.client_partner_id && (c.client_name || c.site_client_name)) {
    fallbackPartner = db.prepare('SELECT biz_no, ceo_name, address FROM partners WHERE is_active = 1 AND name = ? LIMIT 1')
      .get(c.client_name || c.site_client_name);
  }

  const extra_works = db.prepare('SELECT * FROM extra_works WHERE contract_id = ? ORDER BY work_date, id').all(id);
  const billings = db.prepare('SELECT * FROM billing_schedules WHERE contract_id = ? ORDER BY id').all(id);
  const amount_logs = db.prepare('SELECT * FROM contract_amount_logs WHERE contract_id = ? ORDER BY id DESC').all(id);

  return {
    ...c,
    client_name: c.client_name || c.site_client_name || c.partner_name || '',
    client_biz_no: c.client_biz_no || c.partner_biz_no || fallbackPartner?.biz_no || '',
    client_address: c.client_address || c.partner_address || fallbackPartner?.address || c.site_address || '',
    client_ceo: c.client_ceo || c.partner_ceo || fallbackPartner?.ceo_name || '',
    special_terms: JSON.parse(c.special_terms_json || '[]'),
    korean_total: numberToKorean(c.total_contract_amount),
    extra_works,
    billings,
    amount_logs,
  };
}

router.get('/contracts/:id', (req, res) => {
  const db = getDb();
  const full = loadContractFull(db, Number(req.params.id));
  if (!full) return res.status(404).json({ error: '계약서를 찾을 수 없습니다.' });
  res.json(full);
});

// ★ 표준공사도급계약서 Excel(.xlsx) 다운로드
router.get('/contracts/:id/export/xlsx', async (req, res) => {
  const db = getDb();
  const detail = loadContractFull(db, Number(req.params.id));
  if (!detail) return res.status(404).json({ error: '계약서를 찾을 수 없습니다.' });

  const { default: ExcelJS } = await import('exceljs');
  const contractTpl = getTemplate(db, 'contract').config;
  const wb = new ExcelJS.Workbook();
  wb.creator = detail.entity_name || 'HVAC ERP';
  wb.created = new Date();
  buildContractWorksheet(wb, detail, contractTpl);

  const safeName = encodeURIComponent(`${detail.contract_no}_${detail.site_name}_표준공사도급계약서.xlsx`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${safeName}`);
  await wb.xlsx.write(res);
  res.end();
});

// ★ 최종확정 견적서 -> 표준 계약서 전환 & 30/60/10 수금 회차 자동 생성
router.post('/contracts', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.final_estimate_id) return res.status(400).json({ error: '최종확정 견적서(final_estimate_id)를 선택하세요.' });

  const estFull = loadEstimateFull(db, Number(b.final_estimate_id), true);
  if (!estFull) return res.status(404).json({ error: '견적서를 찾을 수 없습니다.' });
  if (estFull.status !== 'final_confirmed') {
    return res.status(400).json({ error: '반드시 [최종확정] 상태의 견적서만 계약서로 전환할 수 있습니다. 먼저 견적서를 최종확정 처리하세요.' });
  }

  const entity = db.prepare('SELECT * FROM business_entities WHERE id = ?').get(estFull.entity_id);
  const seq = db.prepare('SELECT COUNT(*) + 1 as n FROM contracts WHERE entity_id = ?').get(estFull.entity_id).n;
  const contractNo = `CON-${entity.doc_prefix || 'E'}-${new Date().getFullYear()}-${String(seq).padStart(3, '0')}`;
  const contractDate = b.contract_date || new Date().toISOString().slice(0, 10);

  const baseSupply = estFull.summary.supplyAmount;
  const baseVat = estFull.summary.vatAmount;
  const baseTotal = estFull.summary.grandTotal;
  const depPct = Number(b.deposit_pct ?? 30);
  const midPct = Number(b.mid_pct ?? 60);
  const balPct = Number(b.balance_pct ?? 10);

  const contractTpl = getTemplate(db, 'contract').config;
  const initSpecialTerms = Array.isArray(b.special_terms)
    ? b.special_terms
    : (Array.isArray(contractTpl.default_special_terms) ? contractTpl.default_special_terms : []);

  const r = db.prepare(`
    INSERT INTO contracts (
      entity_id, site_id, final_estimate_id, contract_no, contract_date,
      start_date, end_date, delivery_date, vat_mode,
      base_supply_amount, base_vat_amount, base_total_amount,
      total_supply_amount, total_vat_amount, total_contract_amount,
      deposit_pct, mid_pct, balance_pct, warranty_months, special_terms_json, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    estFull.entity_id, estFull.site_id, estFull.id, contractNo, contractDate,
    b.start_date || '', b.end_date || '', b.delivery_date || '', estFull.vat_mode,
    baseSupply, baseVat, baseTotal, baseSupply, baseVat, baseTotal,
    depPct, midPct, balPct, Number(b.warranty_months ?? 12),
    JSON.stringify(initSpecialTerms), b.notes || ''
  );
  const contractId = Number(r.lastInsertRowid);

  // 계약금 30% / 중도금(납품전) 60% / 잔금(시운전후) 10% 수금 회차 자동 생성
  const depSup = Math.round(baseSupply * (depPct / 100));
  const midSup = Math.round(baseSupply * (midPct / 100));
  const balSup = baseSupply - depSup - midSup;

  const depVat = Math.round(depSup * 0.1);
  const midVat = Math.round(midSup * 0.1);
  const balVat = baseVat - depVat - midVat;

  const insBill = db.prepare(`
    INSERT INTO billing_schedules (
      entity_id, site_id, contract_id, round_type, round_label, ratio_pct,
      due_condition, due_date, supply_amount, vat_amount, total_amount
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const bDep = insBill.run(estFull.entity_id, estFull.site_id, contractId, 'deposit', `계약금 (${depPct}%)`, depPct, '계약 체결 시', contractDate, depSup, depVat, depSup + depVat);
  const bMid = insBill.run(estFull.entity_id, estFull.site_id, contractId, 'mid', `중도금 (${midPct}%)`, midPct, '장비 납품 전', b.delivery_date || '', midSup, midVat, midSup + midVat);
  const bBal = insBill.run(estFull.entity_id, estFull.site_id, contractId, 'balance', `잔금 (${balPct}%)`, balPct, '시운전 완료 후', b.end_date || '', balSup, balVat, balSup + balVat);

  // 납품일/시운전일이 있으면 캘린더 일정 자동 연동
  if (b.delivery_date) {
    db.prepare(`INSERT INTO schedules (entity_id, site_id, category, title, description, start_at, end_at, linked_billing_id) VALUES (?, ?, 'delivery', ?, '장비 반입 전 중도금 60% 입금 확인 필수', ?, ?, ?)`)
      .run(estFull.entity_id, estFull.site_id, `[장비반입] ${estFull.site_name}`, b.delivery_date, b.delivery_date, bMid.lastInsertRowid);
  }
  if (b.end_date) {
    db.prepare(`INSERT INTO schedules (entity_id, site_id, category, title, description, start_at, end_at, linked_billing_id) VALUES (?, ?, 'commissioning', ?, '시운전 완료 및 잔금 10% 정산', ?, ?, ?)`)
      .run(estFull.entity_id, estFull.site_id, `[시운전/준공] ${estFull.site_name}`, b.end_date, b.end_date, bBal.lastInsertRowid);
  }

  db.prepare("UPDATE sites SET stage = 'contracted', updated_at = datetime('now','localtime') WHERE id = ?").run(estFull.site_id);
  res.status(201).json(db.prepare('SELECT * FROM contracts WHERE id = ?').get(contractId));
});

// ★ 계약 후 추가 공사 반영 (추가 견적서 연동 OR 직접 입력 -> 계약 총액 합산 + 잔금 합산/별도 회차 선택)
router.post('/contracts/:id/extra-works', (req, res) => {
  const db = getDb();
  const contractId = Number(req.params.id);
  const c = db.prepare('SELECT * FROM contracts WHERE id = ?').get(contractId);
  if (!c) return res.status(404).json({ error: '계약서를 찾을 수 없습니다.' });

  const b = req.body || {};
  let supply = Math.round(Number(b.supply_amount) || 0);
  let vat = b.vat_amount !== undefined ? Math.round(Number(b.vat_amount)) : Math.round(supply * 0.1);
  let title = b.title || '';

  if (b.additional_estimate_id) {
    const addEst = loadEstimateFull(db, Number(b.additional_estimate_id), true);
    if (!addEst) return res.status(404).json({ error: '추가 견적서를 찾을 수 없습니다.' });
    supply = addEst.summary.supplyAmount;
    vat = addEst.summary.vatAmount;
    title = title || `[추가견적] ${addEst.version_label}`;
    db.prepare("UPDATE estimates SET status = 'final_confirmed', is_locked = 1 WHERE id = ?").run(addEst.id);
  }
  if (!title || supply <= 0) return res.status(400).json({ error: '추가공사명과 금액(공급가액)을 입력하세요.' });
  const total = supply + vat;
  const billingMode = b.billing_mode === 'merge_balance' ? 'merge_balance' : 'separate';

  const r = db.prepare(`
    INSERT INTO extra_works (
      entity_id, site_id, contract_id, additional_estimate_id, title,
      work_date, supply_amount, vat_amount, total_amount, billing_mode, status, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?)
  `).run(
    c.entity_id, c.site_id, contractId, b.additional_estimate_id || null, title,
    b.work_date || new Date().toISOString().slice(0, 10), supply, vat, total, billingMode, b.notes || ''
  );
  const extraId = Number(r.lastInsertRowid);

  if (billingMode === 'merge_balance') {
    const bal = db.prepare("SELECT * FROM billing_schedules WHERE contract_id = ? AND round_type = 'balance' ORDER BY id DESC LIMIT 1").get(contractId);
    if (bal) {
      const newSup = bal.supply_amount + supply;
      const newVat = bal.vat_amount + vat;
      const newTot = bal.total_amount + total;
      const newStatus = bal.paid_amount >= newTot ? 'paid' : bal.paid_amount > 0 ? 'partial' : 'unpaid';
      db.prepare('UPDATE billing_schedules SET supply_amount = ?, vat_amount = ?, total_amount = ?, status = ?, notes = ? WHERE id = ?')
        .run(newSup, newVat, newTot, newStatus, `${bal.notes ? bal.notes + ' / ' : ''}추가공사 합산(+${total.toLocaleString()}원)`, bal.id);
    }
  } else {
    db.prepare(`
      INSERT INTO billing_schedules (
        entity_id, site_id, contract_id, extra_work_id, round_type, round_label,
        due_condition, due_date, supply_amount, vat_amount, total_amount
      ) VALUES (?, ?, ?, ?, 'extra', ?, '추가공사 정산', ?, ?, ?, ?)
    `).run(c.entity_id, c.site_id, contractId, extraId, `추가공사: ${title}`, b.due_date || b.work_date || '', supply, vat, total);
  }

  const updated = recalcContractTotals(db, contractId);
  res.status(201).json({ extra_work_id: extraId, contract: updated });
});

router.post('/contracts/:id/signed-file', contractUpload.single('file'), (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  if (!req.file) return res.status(400).json({ error: '날인본 파일이 필요합니다.' });
  const relPath = `/uploads/contracts/${req.file.filename}`;
  db.prepare('UPDATE contracts SET signed_file_path = ? WHERE id = ?').run(relPath, id);
  res.json({ ok: true, signed_file_path: relPath });
});

// ★ 계약서 수정 (확정·취소·수정 + 도급금액 변경 시 관리자 권한 검증 및 수정이력 자동 기록)
router.patch('/contracts/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM contracts WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '계약서를 찾을 수 없습니다.' });

  const b = req.body || {};
  const isAmountChanging =
    (b.base_supply_amount !== undefined && Math.round(Number(b.base_supply_amount)) !== ex.base_supply_amount) ||
    (b.base_total_amount !== undefined && Math.round(Number(b.base_total_amount)) !== ex.base_total_amount);

  if (isAmountChanging && !isAdminOrHasPerm(req.user, 'contract_amount_edit')) {
    return res.status(403).json({ error: '도급금액 수정은 관리자(또는 도급금액 변경 권한 보유자)만 가능합니다.' });
  }

  let newBaseSupply = ex.base_supply_amount;
  let newBaseVat = ex.base_vat_amount;
  let newBaseTotal = ex.base_total_amount;

  if (isAmountChanging) {
    if (b.base_supply_amount !== undefined) {
      newBaseSupply = Math.round(Number(b.base_supply_amount) || 0);
      newBaseVat = b.base_vat_amount !== undefined ? Math.round(Number(b.base_vat_amount)) : Math.round(newBaseSupply * 0.1);
      newBaseTotal = newBaseSupply + newBaseVat;
    } else if (b.base_total_amount !== undefined) {
      newBaseTotal = Math.round(Number(b.base_total_amount) || 0);
      newBaseSupply = Math.round(newBaseTotal / 1.1);
      newBaseVat = newBaseTotal - newBaseSupply;
    }

    db.prepare(`
      INSERT INTO contract_amount_logs (
        contract_id, old_supply, old_vat, old_total,
        new_supply, new_vat, new_total, delta_total, reason, changed_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, ex.base_supply_amount, ex.base_vat_amount, ex.base_total_amount,
      newBaseSupply, newBaseVat, newBaseTotal, newBaseTotal - ex.base_total_amount,
      b.amount_change_reason || '관리자 도급금액 조정', req.user?.name || '관리자'
    );
  }

  const depPct = b.deposit_pct !== undefined ? Number(b.deposit_pct) : ex.deposit_pct;
  const midPct = b.mid_pct !== undefined ? Number(b.mid_pct) : ex.mid_pct;
  const balPct = b.balance_pct !== undefined ? Number(b.balance_pct) : ex.balance_pct;

  db.prepare(`
    UPDATE contracts SET
      contract_date = ?, start_date = ?, end_date = ?, delivery_date = ?,
      base_supply_amount = ?, base_vat_amount = ?, base_total_amount = ?,
      deposit_pct = ?, mid_pct = ?, balance_pct = ?,
      warranty_months = ?, special_terms_json = ?, status = ?, notes = ?,
      client_name = ?, client_biz_no = ?, client_address = ?, client_ceo = ?,
      updated_at = datetime('now','localtime')
    WHERE id = ?
  `).run(
    b.contract_date ?? ex.contract_date,
    b.start_date ?? ex.start_date,
    b.end_date ?? ex.end_date,
    b.delivery_date ?? ex.delivery_date,
    newBaseSupply, newBaseVat, newBaseTotal,
    depPct, midPct, balPct,
    b.warranty_months !== undefined ? Number(b.warranty_months) : ex.warranty_months,
    Array.isArray(b.special_terms) ? JSON.stringify(b.special_terms) : ex.special_terms_json,
    b.status ?? ex.status,
    b.notes ?? ex.notes,
    b.client_name !== undefined ? b.client_name : (ex.client_name || ''),
    b.client_biz_no !== undefined ? b.client_biz_no : (ex.client_biz_no || ''),
    b.client_address !== undefined ? b.client_address : (ex.client_address || ''),
    b.client_ceo !== undefined ? b.client_ceo : (ex.client_ceo || ''),
    id
  );

  // 회차별 지급시점 / 지급일자 / 비고 수정 반영
  if (Array.isArray(b.billings)) {
    const updRow = db.prepare(`
      UPDATE billing_schedules
      SET due_condition = ?, due_date = ?, notes = ?
      WHERE id = ? AND contract_id = ?
    `);
    for (const item of b.billings) {
      if (!item || !item.id) continue;
      const prev = db.prepare('SELECT due_condition, due_date, notes FROM billing_schedules WHERE id = ? AND contract_id = ?').get(Number(item.id), id);
      if (!prev) continue;
      updRow.run(
        item.due_condition !== undefined ? String(item.due_condition) : prev.due_condition,
        item.due_date !== undefined ? String(item.due_date) : prev.due_date,
        item.notes !== undefined ? String(item.notes) : prev.notes,
        Number(item.id),
        id
      );
    }
  }

  // 도급금액 변경 시 미입금 수금 회차(30/60/10) 자동 재계산 옵션 (기본 true)
  if (isAmountChanging && b.recalc_billings !== false) {
    const depSup = Math.round(newBaseSupply * (depPct / 100));
    const midSup = Math.round(newBaseSupply * (midPct / 100));
    const balSup = newBaseSupply - depSup - midSup;
    const depVat = Math.round(depSup * 0.1);
    const midVat = Math.round(midSup * 0.1);
    const balVat = newBaseVat - depVat - midVat;
    const updBill = db.prepare(`
      UPDATE billing_schedules
      SET supply_amount = ?, vat_amount = ?, total_amount = ?,
          status = CASE WHEN paid_amount >= ? THEN 'paid' WHEN paid_amount > 0 THEN 'partial' ELSE 'unpaid' END
      WHERE contract_id = ? AND round_type = ?
    `);
    updBill.run(depSup, depVat, depSup + depVat, depSup + depVat, id, 'deposit');
    updBill.run(midSup, midVat, midSup + midVat, midSup + midVat, id, 'mid');
    updBill.run(balSup, balVat, balSup + balVat, balSup + balVat, id, 'balance');
  }

  recalcContractTotals(db, id);
  res.json(loadContractFull(db, id));
});

// ★ 계약서 삭제
router.delete('/contracts/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM contracts WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '계약서를 찾을 수 없습니다.' });
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM billing_schedules WHERE contract_id = ?').run(id);
    db.prepare('DELETE FROM extra_works WHERE contract_id = ?').run(id);
    db.prepare('DELETE FROM contract_amount_logs WHERE contract_id = ?').run(id);
    db.prepare('DELETE FROM contracts WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: err.message });
  }
  res.json({ ok: true });
});

// ================= 5. 소비자 크레임 (A/S) 등록 · 처리 일정 · 처리 결과 관리 =================
router.get('/claims', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    conds.push('(c.entity_id IS NULL OR c.entity_id = ?)');
    params.push(Number(req.query.entity_id));
  }
  if (req.query.site_id) {
    conds.push('c.site_id = ?');
    params.push(Number(req.query.site_id));
  }
  if (req.query.status && req.query.status !== 'all') {
    conds.push('c.status = ?');
    params.push(req.query.status);
  }
  if (req.query.q) {
    conds.push('(c.project_name LIKE ? OR c.site_name LIKE ? OR c.manager_name LIKE ? OR c.subcontractor_name LIKE ? OR c.client_name LIKE ? OR c.claim_content LIKE ?)');
    const like = `%${req.query.q}%`;
    params.push(like, like, like, like, like, like);
  }
  const rows = db.prepare(`
    SELECT c.*, e.name as entity_name, e.color_badge, s.address as site_address
    FROM claims c
    LEFT JOIN business_entities e ON e.id = c.entity_id
    LEFT JOIN sites s ON s.id = c.site_id
    WHERE ${conds.join(' AND ')}
    ORDER BY CASE WHEN c.status IN ('received','in_progress') THEN 0 ELSE 1 END ASC, c.scheduled_date ASC, c.id DESC
  `).all(...params);
  res.json(rows);
});

router.post('/claims', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.claim_content) return res.status(400).json({ error: '크레임 내용을 입력하세요.' });
  let site = null;
  if (b.site_id) site = db.prepare('SELECT * FROM sites WHERE id = ?').get(Number(b.site_id));

  const entityId = b.entity_id ? Number(b.entity_id) : (site?.entity_id || null);
  const projectName = b.project_name || site?.project_name || site?.name || '';
  const siteName = b.site_name || site?.name || '';
  const managerName = b.manager_name ?? site?.manager_name ?? '';
  const subName = b.subcontractor_name ?? site?.subcontractor_name ?? '';
  const clientName = b.client_name ?? site?.client_name ?? '';
  const clientPhone = b.client_phone ?? site?.contact_phone ?? '';
  const receivedDate = b.received_date || new Date().toISOString().slice(0, 10);
  const scheduledDate = b.scheduled_date || '';
  const status = b.status || 'received';

  let scheduleId = null;
  if (scheduledDate) {
    const sch = db.prepare(`
      INSERT INTO schedules (entity_id, site_id, category, title, description, start_at, end_at, status)
      VALUES (?, ?, 'as', ?, ?, ?, ?, ?)
    `).run(
      entityId, site?.id || null,
      `[크레임/AS] ${siteName || projectName}`,
      `담당:${managerName} / 시공팀장:${subName} / ${b.claim_content}`,
      scheduledDate, scheduledDate, status === 'resolved' || status === 'closed' ? 'done' : 'planned'
    );
    scheduleId = Number(sch.lastInsertRowid);
  }

  const r = db.prepare(`
    INSERT INTO claims (
      entity_id, site_id, project_name, site_name, manager_name, subcontractor_name,
      client_name, client_phone, received_date, claim_content, priority,
      scheduled_date, status, result_notes, resolved_date, schedule_id, created_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entityId, site?.id || null, projectName, siteName, managerName, subName,
    clientName, clientPhone, receivedDate, b.claim_content, b.priority || 'normal',
    scheduledDate, status, b.result_notes || '',
    (status === 'resolved' || status === 'closed') ? (b.resolved_date || new Date().toISOString().slice(0, 10)) : '',
    scheduleId, req.user?.name || '관리자'
  );
  res.status(201).json(db.prepare('SELECT * FROM claims WHERE id = ?').get(r.lastInsertRowid));
});

router.patch('/claims/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM claims WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '크레임 기록을 찾을 수 없습니다.' });
  const b = req.body || {};
  const nextStatus = b.status ?? ex.status;
  const nextScheduled = b.scheduled_date ?? ex.scheduled_date;
  const nextResolved = b.resolved_date !== undefined
    ? b.resolved_date
    : ((nextStatus === 'resolved' || nextStatus === 'closed') && !ex.resolved_date ? new Date().toISOString().slice(0, 10) : ex.resolved_date);

  let scheduleId = ex.schedule_id;
  if (nextScheduled && !scheduleId) {
    const sch = db.prepare(`
      INSERT INTO schedules (entity_id, site_id, category, title, description, start_at, end_at, status)
      VALUES (?, ?, 'as', ?, ?, ?, ?, ?)
    `).run(
      ex.entity_id, ex.site_id,
      `[크레임/AS] ${b.site_name ?? ex.site_name}`,
      b.claim_content ?? ex.claim_content,
      nextScheduled, nextScheduled, nextStatus === 'resolved' || nextStatus === 'closed' ? 'done' : 'planned'
    );
    scheduleId = Number(sch.lastInsertRowid);
  } else if (scheduleId && nextScheduled) {
    db.prepare('UPDATE schedules SET start_at = ?, end_at = ?, status = ? WHERE id = ?')
      .run(nextScheduled, nextScheduled, nextStatus === 'resolved' || nextStatus === 'closed' ? 'done' : 'planned', scheduleId);
  }

  db.prepare(`
    UPDATE claims SET
      project_name = ?, site_name = ?, manager_name = ?, subcontractor_name = ?,
      client_name = ?, client_phone = ?, claim_content = ?, priority = ?,
      scheduled_date = ?, status = ?, result_notes = ?, resolved_date = ?, schedule_id = ?,
      updated_at = datetime('now','localtime')
    WHERE id = ?
  `).run(
    b.project_name ?? ex.project_name,
    b.site_name ?? ex.site_name,
    b.manager_name ?? ex.manager_name,
    b.subcontractor_name ?? ex.subcontractor_name,
    b.client_name ?? ex.client_name,
    b.client_phone ?? ex.client_phone,
    b.claim_content ?? ex.claim_content,
    b.priority ?? ex.priority,
    nextScheduled, nextStatus,
    b.result_notes ?? ex.result_notes,
    nextResolved, scheduleId, id
  );
  res.json(db.prepare('SELECT * FROM claims WHERE id = ?').get(id));
});

router.delete('/claims/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM claims WHERE id = ?').get(id);
  if (ex?.schedule_id) db.prepare('DELETE FROM schedules WHERE id = ?').run(ex.schedule_id);
  db.prepare('DELETE FROM claims WHERE id = ?').run(id);
  res.json({ ok: true });
});

// ================= 4. 통합 일정 관리 (+ 다사업자 담당자/시공팀 충돌 감지 + 세무 일정) =================
router.get('/schedules', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    conds.push('(s.entity_id IS NULL OR s.entity_id = ?)');
    params.push(Number(req.query.entity_id));
  }
  if (req.query.category && req.query.category !== 'all') {
    conds.push('s.category = ?');
    params.push(req.query.category);
  }
  if (req.query.month) {
    conds.push("(substr(s.start_at,1,7) = ? OR substr(s.end_at,1,7) = ?)");
    params.push(req.query.month, req.query.month);
  }

  const rows = db.prepare(`
    SELECT s.*, st.name as site_name, st.address as site_address,
           e.name as entity_name, e.color_badge,
           u.name as assignee_name, p.name as subcontractor_name
    FROM schedules s
    LEFT JOIN sites st ON st.id = s.site_id
    LEFT JOIN business_entities e ON e.id = s.entity_id
    LEFT JOIN users u ON u.id = s.assignee_user_id
    LEFT JOIN partners p ON p.id = s.subcontractor_partner_id
    WHERE ${conds.join(' AND ')}
    ORDER BY s.start_at ASC, s.id ASC
  `).all(...params);

  // 다사업자 포함 동일 날짜/기간 담당자 또는 외주 시공팀 중복 충돌 감지
  const conflicts = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];
      if (a.status === 'cancelled' || b.status === 'cancelled') continue;
      const overlap = a.start_at.slice(0, 10) <= b.end_at.slice(0, 10) && b.start_at.slice(0, 10) <= a.end_at.slice(0, 10);
      if (!overlap) continue;
      const sameUser = a.assignee_user_id && a.assignee_user_id === b.assignee_user_id;
      const sameSub = a.subcontractor_partner_id && a.subcontractor_partner_id === b.subcontractor_partner_id;
      if (sameUser || sameSub) {
        conflicts.push({
          schedule_a_id: a.id,
          schedule_b_id: b.id,
          reason: sameSub ? `시공팀 중복 (${a.subcontractor_name})` : `담당자 중복 (${a.assignee_name})`,
          date: a.start_at.slice(0, 10),
          titles: [a.title, b.title],
        });
      }
    }
  }

  res.json({ schedules: rows, conflicts });
});

router.post('/schedules', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.title || !b.start_at) return res.status(400).json({ error: '일정 제목과 시작일은 필수입니다.' });
  const r = db.prepare(`
    INSERT INTO schedules (
      entity_id, site_id, category, title, description, start_at, end_at,
      all_day, assignee_user_id, subcontractor_partner_id, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    b.entity_id ? Number(b.entity_id) : null, b.site_id ? Number(b.site_id) : null,
    b.category || 'general', b.title, b.description || '',
    b.start_at, b.end_at || b.start_at, b.all_day !== undefined ? (b.all_day ? 1 : 0) : 1,
    b.assignee_user_id ? Number(b.assignee_user_id) : null,
    b.subcontractor_partner_id ? Number(b.subcontractor_partner_id) : null,
    b.status || 'planned'
  );
  res.status(201).json(db.prepare('SELECT * FROM schedules WHERE id = ?').get(r.lastInsertRowid));
});

router.patch('/schedules/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '일정을 찾을 수 없습니다.' });
  const b = req.body || {};
  const fields = ['entity_id', 'site_id', 'category', 'title', 'description', 'start_at', 'end_at', 'all_day', 'assignee_user_id', 'subcontractor_partner_id', 'status'];
  const sets = [];
  const vals = [];
  for (const f of fields) {
    if (b[f] !== undefined) { sets.push(`${f} = ?`); vals.push(b[f]); }
  }
  if (sets.length) {
    vals.push(id);
    db.prepare(`UPDATE schedules SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  res.json(db.prepare('SELECT * FROM schedules WHERE id = ?').get(id));
});

router.delete('/schedules/:id', (req, res) => {
  const db = getDb();
  db.prepare('DELETE FROM schedules WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ================= 6. 입력 자동완성·이전 입력 내역 통합 조회 =================
const PARTNER_TYPE_KOR = {
  client: '발주처',
  equipment_supplier: '장비총판',
  material_supplier: '자재상',
  subcontractor: '시공팀',
  rental: '장비대여',
  other: '기타거래처',
};

router.get('/suggestions', (req, res) => {
  const db = getDb();

  const partners = db.prepare(`
    SELECT id, partner_type, name, biz_no, ceo_name, contact_name, phone, address, handled_items
    FROM partners WHERE is_active = 1
    ORDER BY id DESC
  `).all();

  const sites = db.prepare(`
    SELECT id, entity_id, project_name, name, client_partner_id, client_name,
           contact_name, contact_phone, address, manager_name, subcontractor_name
    FROM sites
    ORDER BY id DESC
  `).all();

  const claims = db.prepare(`
    SELECT project_name, site_name, manager_name, subcontractor_name, client_name, client_phone, claim_content
    FROM claims
    ORDER BY id DESC
  `).all();

  const users = db.prepare('SELECT name, title FROM users WHERE is_active = 1 ORDER BY id').all();
  const entities = db.prepare('SELECT name, manager_name, manager_phone FROM business_entities WHERE is_active = 1 ORDER BY id').all();
  const costs = db.prepare('SELECT vendor_name, description, cost_category FROM project_costs ORDER BY id DESC LIMIT 300').all();
  const invoices = db.prepare('SELECT partner_name, partner_biz_no, item_name, direction FROM tax_invoices ORDER BY id DESC LIMIT 300').all();
  const receipts = db.prepare('SELECT vendor_name, expense_type FROM receipt_uploads ORDER BY id DESC LIMIT 200').all();
  const cashbook = db.prepare('SELECT partner_name, description, account_subject FROM cashbook_entries ORDER BY id DESC LIMIT 300').all();
  const withholdings = db.prepare('SELECT worker_name, worker_type FROM withholding_records ORDER BY id DESC LIMIT 200').all();

  const pushUnique = (arr, seen, item) => {
    const val = String(item?.value || '').trim();
    if (!val) return;
    const key = val.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    arr.push({ ...item, value: val, label: item.label || val });
  };

  // 1) 프로젝트명
  const project_names = [];
  const projSeen = new Set();
  for (const s of sites) {
    const pn = (s.project_name || '').trim();
    if (!pn) continue;
    pushUnique(project_names, projSeen, {
      value: pn,
      sub: [s.name && s.name !== pn ? `현장: ${s.name}` : '', s.client_name].filter(Boolean).join(' · '),
      badge: '기존현장',
      meta: {
        site_id: s.id, entity_id: s.entity_id, project_name: pn, site_name: s.name,
        client_name: s.client_name, contact_name: s.contact_name, contact_phone: s.contact_phone,
        address: s.address, manager_name: s.manager_name, subcontractor_name: s.subcontractor_name,
      },
    });
  }
  for (const c of claims) {
    pushUnique(project_names, projSeen, {
      value: c.project_name,
      sub: c.site_name ? `현장: ${c.site_name}` : '',
      badge: '크레임이력',
    });
  }

  // 2) 현장명
  const site_names = [];
  const siteSeen = new Set();
  for (const s of sites) {
    pushUnique(site_names, siteSeen, {
      value: s.name,
      sub: [s.client_name, s.address].filter(Boolean).join(' · '),
      badge: '기존현장',
      meta: {
        site_id: s.id, entity_id: s.entity_id, project_name: s.project_name || s.name, site_name: s.name,
        client_name: s.client_name, contact_name: s.contact_name, contact_phone: s.contact_phone,
        address: s.address, manager_name: s.manager_name, subcontractor_name: s.subcontractor_name,
      },
    });
  }
  for (const c of claims) {
    pushUnique(site_names, siteSeen, {
      value: c.site_name,
      sub: c.client_name || '',
      badge: '크레임이력',
    });
  }

  // 3) 발주처 / 소비자(거래처)명
  const client_names = [];
  const clientSeen = new Set();
  for (const p of partners) {
    pushUnique(client_names, clientSeen, {
      value: p.name,
      sub: [p.contact_name, p.phone, p.biz_no].filter(Boolean).join(' · '),
      badge: PARTNER_TYPE_KOR[p.partner_type] || '거래처',
      meta: {
        partner_id: p.id, contact_name: p.contact_name || '', phone: p.phone || '',
        address: p.address || '', biz_no: p.biz_no || '',
      },
    });
  }
  for (const s of sites) {
    pushUnique(client_names, clientSeen, {
      value: s.client_name,
      sub: [s.contact_name, s.contact_phone].filter(Boolean).join(' · '),
      badge: '기존현장',
      meta: { contact_name: s.contact_name || '', phone: s.contact_phone || '', address: s.address || '' },
    });
  }
  for (const c of claims) {
    pushUnique(client_names, clientSeen, {
      value: c.client_name,
      sub: c.client_phone || '',
      badge: '크레임이력',
      meta: { phone: c.client_phone || '' },
    });
  }

  // 4) 고객 담당자명
  const contact_names = [];
  const contactSeen = new Set();
  for (const p of partners) {
    pushUnique(contact_names, contactSeen, {
      value: p.contact_name,
      sub: [p.name, p.phone].filter(Boolean).join(' · '),
      badge: '거래처',
      meta: { phone: p.phone || '' },
    });
  }
  for (const s of sites) {
    pushUnique(contact_names, contactSeen, {
      value: s.contact_name,
      sub: [s.client_name || s.name, s.contact_phone].filter(Boolean).join(' · '),
      badge: '기존현장',
      meta: { phone: s.contact_phone || '' },
    });
  }

  // 5) 연락처
  const contact_phones = [];
  const phoneSeen = new Set();
  for (const p of partners) {
    pushUnique(contact_phones, phoneSeen, {
      value: p.phone,
      sub: [p.name, p.contact_name].filter(Boolean).join(' · '),
      badge: '거래처',
    });
  }
  for (const s of sites) {
    pushUnique(contact_phones, phoneSeen, {
      value: s.contact_phone,
      sub: [s.client_name || s.name, s.contact_name].filter(Boolean).join(' · '),
      badge: '기존현장',
    });
  }
  for (const c of claims) {
    pushUnique(contact_phones, phoneSeen, {
      value: c.client_phone,
      sub: c.client_name || c.site_name || '',
      badge: '크레임이력',
    });
  }

  // 6) 당사 담당자명
  const manager_names = [];
  const mgrSeen = new Set();
  for (const s of sites) {
    pushUnique(manager_names, mgrSeen, { value: s.manager_name, sub: s.name, badge: '기존현장' });
  }
  for (const e of entities) {
    pushUnique(manager_names, mgrSeen, { value: e.manager_name, sub: e.name, badge: '사업자담당' });
  }
  for (const u of users) {
    const full = u.title ? `${u.name} ${u.title}` : u.name;
    pushUnique(manager_names, mgrSeen, { value: full, sub: '등록 계정', badge: '직원' });
    pushUnique(manager_names, mgrSeen, { value: u.name, sub: u.title || '등록 계정', badge: '직원' });
  }
  for (const c of claims) {
    pushUnique(manager_names, mgrSeen, { value: c.manager_name, sub: c.site_name || '', badge: '크레임이력' });
  }

  // 7) 시공팀장명
  const subcontractor_names = [];
  const subSeen = new Set();
  for (const p of partners.filter((x) => x.partner_type === 'subcontractor')) {
    const label = p.contact_name ? `${p.name} (${p.contact_name})` : p.name;
    pushUnique(subcontractor_names, subSeen, {
      value: p.contact_name || p.name,
      label,
      sub: [p.name, p.phone, p.handled_items].filter(Boolean).join(' · '),
      badge: '외주시공팀',
      meta: { partner_id: p.id, phone: p.phone || '' },
    });
    if (p.contact_name && p.name !== p.contact_name) {
      pushUnique(subcontractor_names, subSeen, {
        value: p.name,
        sub: [p.contact_name, p.phone].filter(Boolean).join(' · '),
        badge: '외주시공팀',
        meta: { partner_id: p.id, phone: p.phone || '' },
      });
    }
  }
  for (const s of sites) {
    pushUnique(subcontractor_names, subSeen, { value: s.subcontractor_name, sub: s.name, badge: '기존현장' });
  }
  for (const c of claims) {
    pushUnique(subcontractor_names, subSeen, { value: c.subcontractor_name, sub: c.site_name || '', badge: '크레임이력' });
  }

  // 8) 현장 주소
  const addresses = [];
  const addrSeen = new Set();
  for (const s of sites) {
    pushUnique(addresses, addrSeen, { value: s.address, sub: s.name, badge: '기존현장' });
  }
  for (const p of partners) {
    pushUnique(addresses, addrSeen, { value: p.address, sub: p.name, badge: '거래처' });
  }

  // 9) 크레임 내용 이력
  const claim_contents = [];
  const claimSeen = new Set();
  for (const c of claims) {
    pushUnique(claim_contents, claimSeen, {
      value: c.claim_content,
      sub: c.site_name || c.project_name || '',
      badge: '이전크레임',
    });
  }

  // 10) 수금·실행가·세무 거래처 (거래처 마스터 + 한 번이라도 입력한 모든 거래처)
  const finance_vendors = [];
  const fvSeen = new Set();
  for (const p of partners) {
    pushUnique(finance_vendors, fvSeen, {
      value: p.name,
      sub: [p.handled_items, p.biz_no, p.phone].filter(Boolean).join(' · '),
      badge: PARTNER_TYPE_KOR[p.partner_type] || '거래처',
      meta: { partner_id: p.id, biz_no: p.biz_no || '' },
    });
  }
  for (const c of costs) {
    pushUnique(finance_vendors, fvSeen, {
      value: c.vendor_name,
      sub: c.description || '',
      badge: '실행가이력',
    });
  }
  for (const inv of invoices) {
    pushUnique(finance_vendors, fvSeen, {
      value: inv.partner_name,
      sub: [inv.partner_biz_no, inv.item_name].filter(Boolean).join(' · '),
      badge: '계산서이력',
      meta: { biz_no: inv.partner_biz_no || '' },
    });
  }
  for (const r of receipts) {
    pushUnique(finance_vendors, fvSeen, {
      value: r.vendor_name,
      sub: r.expense_type || '',
      badge: '영수증이력',
    });
  }
  for (const cb of cashbook) {
    pushUnique(finance_vendors, fvSeen, {
      value: cb.partner_name,
      sub: cb.description || '',
      badge: '출납이력',
    });
  }

  // 11) 수금·실행가·세무 내역 (실행가/세금계산서/출납부에서 한 번이라도 입력한 모든 내역)
  const finance_descriptions = [];
  const fdSeen = new Set();
  for (const c of costs) {
    pushUnique(finance_descriptions, fdSeen, {
      value: c.description,
      sub: c.vendor_name ? `거래처: ${c.vendor_name}` : '',
      badge: '실행가',
    });
  }
  for (const inv of invoices) {
    pushUnique(finance_descriptions, fdSeen, {
      value: inv.item_name,
      sub: inv.partner_name ? `거래처: ${inv.partner_name}` : '',
      badge: '세금계산서',
    });
  }
  for (const cb of cashbook) {
    pushUnique(finance_descriptions, fdSeen, {
      value: cb.description,
      sub: cb.partner_name ? `거래처: ${cb.partner_name}` : (cb.account_subject || ''),
      badge: '출납부',
    });
  }

  // 12) 원천징수 작업자 성명
  const worker_names = [];
  const wSeen = new Set();
  for (const w of withholdings) {
    pushUnique(worker_names, wSeen, {
      value: w.worker_name,
      sub: w.worker_type === 'daily_worker' ? '일용직' : '프리랜서 3.3%',
      badge: '원천세이력',
    });
  }
  for (const s of subcontractor_names) {
    pushUnique(worker_names, wSeen, { value: s.value, sub: s.sub, badge: s.badge });
  }

  res.json({
    project_names,
    site_names,
    client_names,
    contact_names,
    contact_phones,
    manager_names,
    subcontractor_names,
    addresses,
    claim_contents,
    finance_vendors,
    finance_descriptions,
    worker_names,
  });
});

export default router;
