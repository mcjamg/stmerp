import express from 'express';
import multer from 'multer';
import { getDb } from '../db.mjs';
import { calcMaterialUnitPrice } from '../calcEngine.mjs';

const router = express.Router();
const memUpload = multer({ storage: multer.memoryStorage() });

// ================= 0. 세부분류 관리 (장비/자재 구분 + 전체 품목 선정·내역서 자동 연동) =================
router.get('/categories', (req, res) => {
  const db = getDb();
  const targetType = req.query.target_type; // equipment | material | undefined
  const groupKey = req.query.group_key;

  const conds = ['1=1'];
  const params = [];
  if (targetType && targetType !== 'all') { conds.push('target_type = ?'); params.push(targetType); }
  if (groupKey && groupKey !== 'all') { conds.push('group_key = ?'); params.push(groupKey); }
  const customRows = db.prepare(`SELECT * FROM master_categories WHERE ${conds.join(' AND ')} ORDER BY sort_order, id`).all(...params);

  const map = new Map();
  for (const r of customRows) {
    map.set(`${r.target_type}:${r.group_key}:${r.name}`, r);
  }

  // 기존 equipment_items / material_items에 존재하는 세부분류도 자동 병합
  if (!targetType || targetType === 'all' || targetType === 'equipment') {
    const cur = db.prepare('SELECT id FROM equipment_price_versions WHERE is_current = 1 ORDER BY id DESC LIMIT 1').get();
    const eqWhere = cur ? 'WHERE version_id = ?' : 'WHERE 1=1';
    const eqParams = cur ? [cur.id] : [];
    const eqSubs = db.prepare(`
      SELECT DISTINCT dc_group as group_key, sub_category as name, estimate_section
      FROM equipment_items ${eqWhere} AND sub_category != ''
      ORDER BY sort_order, id
    `).all(...eqParams);
    for (const s of eqSubs) {
      if (groupKey && groupKey !== 'all' && s.group_key !== groupKey) continue;
      const k = `equipment:${s.group_key}:${s.name}`;
      if (!map.has(k)) {
        map.set(k, { id: null, target_type: 'equipment', group_key: s.group_key, name: s.name, estimate_section: s.estimate_section || 'equipment', builtin: true });
      }
    }
  }

  if (!targetType || targetType === 'all' || targetType === 'material') {
    const matSubs = db.prepare(`
      SELECT DISTINCT category as name, estimate_section
      FROM material_items WHERE is_active = 1 AND category != ''
      ORDER BY sort_order, id
    `).all();
    for (const s of matSubs) {
      const k = `material:material:${s.name}`;
      if (!map.has(k)) {
        map.set(k, { id: null, target_type: 'material', group_key: 'material', name: s.name, estimate_section: s.estimate_section || 'material', builtin: true });
      }
    }
  }

  res.json([...map.values()]);
});

router.post('/categories', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  const targetType = b.target_type === 'material' ? 'material' : 'equipment';
  const groupKey = targetType === 'material' ? 'material' : (b.group_key || 'outdoor');
  const name = String(b.name || '').trim();
  const estSection = b.estimate_section === 'material' ? 'material' : (b.estimate_section === 'equipment' ? 'equipment' : (targetType === 'material' ? 'material' : 'equipment'));
  if (!name) return res.status(400).json({ error: '세부분류 이름을 입력하세요.' });
  try {
    const r = db.prepare(`
      INSERT INTO master_categories (target_type, group_key, name, estimate_section, sort_order)
      VALUES (?, ?, ?, ?, ?)
    `).run(targetType, groupKey, name, estSection, Number(b.sort_order) || 100);
    res.status(201).json(db.prepare('SELECT * FROM master_categories WHERE id = ?').get(r.lastInsertRowid));
  } catch (err) {
    if (err.message.includes('UNIQUE')) return res.status(409).json({ error: '이미 존재하는 세부분류입니다.' });
    res.status(400).json({ error: err.message });
  }
});

router.patch('/categories/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM master_categories WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '세부분류를 찾을 수 없습니다.' });
  const b = req.body || {};
  const nextName = b.name !== undefined ? String(b.name).trim() : ex.name;
  const nextSec = b.estimate_section ?? ex.estimate_section;
  db.prepare('UPDATE master_categories SET name = ?, estimate_section = ? WHERE id = ?').run(nextName, nextSec, id);
  // 연관 품목의 세부분류명/장비·자재 구분도 함께 동기화
  if (ex.target_type === 'equipment') {
    db.prepare('UPDATE equipment_items SET sub_category = ?, estimate_section = ? WHERE dc_group = ? AND sub_category = ?')
      .run(nextName, nextSec, ex.group_key, ex.name);
  } else {
    db.prepare('UPDATE material_items SET category = ?, estimate_section = ? WHERE category = ?')
      .run(nextName, nextSec, ex.name);
  }
  res.json(db.prepare('SELECT * FROM master_categories WHERE id = ?').get(id));
});

router.delete('/categories/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM master_categories WHERE id = ?').get(id);
  if (ex && req.query.clear_items !== '0') {
    if (ex.target_type === 'equipment') {
      db.prepare("UPDATE equipment_items SET sub_category = '' WHERE dc_group = ? AND sub_category = ?").run(ex.group_key, ex.name);
    } else {
      db.prepare("UPDATE material_items SET category = '기타' WHERE category = ?").run(ex.name);
    }
  }
  db.prepare('DELETE FROM master_categories WHERE id = ?').run(id);
  res.json({ ok: true });
});

router.post('/categories/remove', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  const targetType = b.target_type === 'material' ? 'material' : 'equipment';
  const groupKey = targetType === 'material' ? 'material' : (b.group_key || 'outdoor');
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ error: '삭제할 세부분류명이 필요합니다.' });
  db.prepare('DELETE FROM master_categories WHERE target_type = ? AND group_key = ? AND name = ?').run(targetType, groupKey, name);
  if (targetType === 'equipment') {
    db.prepare("UPDATE equipment_items SET sub_category = '' WHERE dc_group = ? AND sub_category = ?").run(groupKey, name);
  } else {
    db.prepare("UPDATE material_items SET category = '기타' WHERE category = ?").run(name);
  }
  res.json({ ok: true });
});

// ================= 1. 장비 단가 버전 관리 (연도별) =================
router.get('/equipment-versions', (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT v.*, (SELECT COUNT(*) FROM equipment_items e WHERE e.version_id = v.id) as item_count
    FROM equipment_price_versions v ORDER BY v.is_current DESC, v.id DESC
  `).all();
  res.json(rows);
});

router.post('/equipment-versions', (req, res) => {
  const db = getDb();
  const { version_name, effective_date, notes, clone_from_version_id, set_current } = req.body || {};
  if (!version_name) return res.status(400).json({ error: '버전명(예: 2027년 기준)을 입력하세요.' });

  if (set_current) db.prepare('UPDATE equipment_price_versions SET is_current = 0').run();
  const r = db.prepare(`
    INSERT INTO equipment_price_versions (version_name, effective_date, notes, is_current)
    VALUES (?, ?, ?, ?)
  `).run(version_name, effective_date || new Date().toISOString().slice(0, 10), notes || '', set_current ? 1 : 0);
  const newVerId = Number(r.lastInsertRowid);

  if (clone_from_version_id) {
    db.prepare(`
      INSERT INTO equipment_items (
        version_id, manufacturer, work_type, dc_group, sub_category, item_name,
        model_code, capacity_spec, unit, list_price, vat_included, cost_dc_rate,
        linked_panel_code, linked_panel_price, pipe_spec, status, notes, sort_order
      )
      SELECT ?, manufacturer, work_type, dc_group, sub_category, item_name,
             model_code, capacity_spec, unit, list_price, vat_included, cost_dc_rate,
             linked_panel_code, linked_panel_price, pipe_spec, status, notes, sort_order
      FROM equipment_items WHERE version_id = ?
    `).run(newVerId, Number(clone_from_version_id));
  }
  res.status(201).json(db.prepare('SELECT * FROM equipment_price_versions WHERE id = ?').get(newVerId));
});

router.patch('/equipment-versions/:id/activate', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  db.prepare('UPDATE equipment_price_versions SET is_current = 0').run();
  db.prepare('UPDATE equipment_price_versions SET is_current = 1 WHERE id = ?').run(id);
  res.json({ ok: true });
});

// ================= 2. 장비 품목 관리 (실외기 / 실내기 / 판넬 / 싱글 / 전열교환기 / 옵션 분리) =================
router.get('/equipment', (req, res) => {
  const db = getDb();
  let versionId = req.query.version_id ? Number(req.query.version_id) : null;
  if (!versionId) {
    const cur = db.prepare('SELECT id FROM equipment_price_versions WHERE is_current = 1 ORDER BY id DESC LIMIT 1').get()
      || db.prepare('SELECT id FROM equipment_price_versions ORDER BY id DESC LIMIT 1').get();
    versionId = cur?.id;
  }
  if (!versionId) return res.json([]);

  const conds = ['version_id = ?'];
  const params = [versionId];
  if (req.query.dc_group && req.query.dc_group !== 'all') {
    const groups = String(req.query.dc_group).split(',');
    conds.push(`dc_group IN (${groups.map(() => '?').join(',')})`);
    params.push(...groups);
  }
  if (req.query.work_type && req.query.work_type !== 'all') {
    conds.push('work_type = ?');
    params.push(req.query.work_type);
  }
  if (req.query.status && req.query.status !== 'all') {
    conds.push('status = ?');
    params.push(req.query.status);
  }
  if (req.query.sub_category && req.query.sub_category !== 'all') {
    conds.push('sub_category = ?');
    params.push(req.query.sub_category);
  }
  if (req.query.estimate_section && req.query.estimate_section !== 'all') {
    conds.push('estimate_section = ?');
    params.push(req.query.estimate_section);
  }
  if (req.query.q) {
    conds.push('(model_code LIKE ? OR item_name LIKE ? OR sub_category LIKE ? OR capacity_spec LIKE ?)');
    const like = `%${req.query.q}%`;
    params.push(like, like, like, like);
  }

  const rows = db.prepare(`SELECT * FROM equipment_items WHERE ${conds.join(' AND ')} ORDER BY sort_order, id`).all(...params);
  res.json(rows);
});

router.post('/equipment', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  let versionId = b.version_id ? Number(b.version_id) : null;
  if (!versionId) {
    const cur = db.prepare('SELECT id FROM equipment_price_versions WHERE is_current = 1 LIMIT 1').get();
    versionId = cur?.id;
  }
  if (!b.model_code || !b.item_name) return res.status(400).json({ error: '품명과 모델명은 필수입니다.' });
  const r = db.prepare(`
    INSERT INTO equipment_items (
      version_id, manufacturer, work_type, dc_group, sub_category, item_name,
      model_code, capacity_spec, unit, list_price, vat_included, cost_dc_rate,
      linked_panel_code, linked_panel_price, pipe_spec, estimate_section, status, notes, sort_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    versionId, b.manufacturer || 'LG', b.work_type || (b.dc_group === 'erv' ? 'erv' : 'hvac'),
    b.dc_group || 'outdoor', b.sub_category || '', b.item_name, b.model_code,
    b.capacity_spec || '', b.unit || '대', Math.round(Number(b.list_price) || 0),
    b.vat_included !== undefined ? (b.vat_included ? 1 : 0) : 1,
    Number(b.cost_dc_rate ?? 0.54), b.linked_panel_code || '', Math.round(Number(b.linked_panel_price) || 0),
    b.pipe_spec || '', b.estimate_section === 'material' ? 'material' : 'equipment',
    b.status || 'active', b.notes || '', Number(b.sort_order) || 999
  );
  if (b.sub_category) {
    db.prepare('INSERT OR IGNORE INTO master_categories (target_type, group_key, name, estimate_section) VALUES (?, ?, ?, ?)')
      .run('equipment', b.dc_group || 'outdoor', String(b.sub_category).trim(), b.estimate_section === 'material' ? 'material' : 'equipment');
  }
  res.status(201).json(db.prepare('SELECT * FROM equipment_items WHERE id = ?').get(r.lastInsertRowid));
});

router.patch('/equipment/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM equipment_items WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: '장비 품목을 찾을 수 없습니다.' });
  const b = req.body || {};
  const fields = [
    'manufacturer', 'work_type', 'dc_group', 'sub_category', 'item_name',
    'model_code', 'capacity_spec', 'unit', 'list_price', 'vat_included',
    'cost_dc_rate', 'linked_panel_code', 'linked_panel_price', 'pipe_spec', 'estimate_section', 'status', 'notes',
  ];
  const sets = [];
  const vals = [];
  for (const f of fields) {
    if (b[f] !== undefined) {
      sets.push(`${f} = ?`);
      vals.push(f === 'list_price' || f === 'linked_panel_price' ? Math.round(Number(b[f]) || 0) : b[f]);
    }
  }
  sets.push("updated_at = datetime('now','localtime')");
  vals.push(id);
  db.prepare(`UPDATE equipment_items SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  const updatedRow = db.prepare('SELECT * FROM equipment_items WHERE id = ?').get(id);
  if (updatedRow?.sub_category) {
    db.prepare('INSERT OR IGNORE INTO master_categories (target_type, group_key, name, estimate_section) VALUES (?, ?, ?, ?)')
      .run('equipment', updatedRow.dc_group || 'outdoor', String(updatedRow.sub_category).trim(), updatedRow.estimate_section || 'equipment');
  }
  res.json(updatedRow);
});

router.delete('/equipment/:id', (req, res) => {
  const db = getDb();
  db.prepare('DELETE FROM equipment_items WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// 장비 단가표 일괄 인상/인하 (%)
router.post('/equipment/bulk-adjust', (req, res) => {
  const db = getDb();
  const { version_id, dc_group, percent } = req.body || {};
  const pct = Number(percent);
  if (!pct || Number.isNaN(pct)) return res.status(400).json({ error: '조정률(%)을 입력하세요.' });
  const cur = version_id
    ? { id: Number(version_id) }
    : db.prepare('SELECT id FROM equipment_price_versions WHERE is_current = 1 LIMIT 1').get();
  const factor = 1 + pct / 100;
  const cond = dc_group && dc_group !== 'all' ? 'AND dc_group = ?' : '';
  const params = dc_group && dc_group !== 'all' ? [factor, cur.id, dc_group] : [factor, cur.id];
  const r = db.prepare(`
    UPDATE equipment_items
    SET list_price = CAST(ROUND((list_price * ?) / 100.0) * 100 AS INTEGER),
        updated_at = datetime('now','localtime')
    WHERE version_id = ? ${cond}
  `).run(...params);
  res.json({ ok: true, updated: r.changes });
});

// 장비 엑셀 업로드 (model_code 매칭 업데이트 또는 신규 등록)
router.post('/equipment/import-excel', memUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '엑셀 파일(.xlsx)이 필요합니다.' });
  const db = getDb();
  const cur = db.prepare('SELECT id FROM equipment_price_versions WHERE is_current = 1 LIMIT 1').get();
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(req.file.buffer);
  const ws = wb.worksheets[0];
  let updated = 0;
  let inserted = 0;

  ws.eachRow((row, rowIdx) => {
    if (rowIdx === 1) return;
    const dcGroup = String(row.getCell(1).value || 'outdoor').trim();
    const subCat = String(row.getCell(2).value || '').trim();
    const itemName = String(row.getCell(3).value || '').trim();
    const modelCode = String(row.getCell(4).value || '').trim();
    const cap = String(row.getCell(5).value || '').trim();
    const listPrice = Math.round(Number(row.getCell(6).value) || 0);
    if (!modelCode || listPrice <= 0) return;

    const ex = db.prepare('SELECT id FROM equipment_items WHERE version_id = ? AND model_code = ?').get(cur.id, modelCode);
    if (ex) {
      db.prepare("UPDATE equipment_items SET list_price = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(listPrice, ex.id);
      updated++;
    } else {
      db.prepare(`
        INSERT INTO equipment_items (version_id, manufacturer, work_type, dc_group, sub_category, item_name, model_code, capacity_spec, unit, list_price)
        VALUES (?, 'LG', ?, ?, ?, ?, ?, ?, '대', ?)
      `).run(cur.id, dcGroup === 'erv' ? 'erv' : 'hvac', dcGroup, subCat, itemName || modelCode, modelCode, cap, listPrice);
      inserted++;
    }
  });
  res.json({ ok: true, updated, inserted });
});

// ================= 3. 설치 자재 단가 전용 관리 (구매단위 -> 견적단위 자동 환산 + 변동이력) =================
router.get('/materials', (req, res) => {
  const db = getDb();
  const conds = ['m.is_active = 1'];
  const params = [];
  if (req.query.category && req.query.category !== 'all') {
    conds.push('m.category = ?');
    params.push(req.query.category);
  }
  if (req.query.work_type && req.query.work_type !== 'all') {
    conds.push('m.work_type = ?');
    params.push(req.query.work_type);
  }
  if (req.query.estimate_section && req.query.estimate_section !== 'all') {
    conds.push('m.estimate_section = ?');
    params.push(req.query.estimate_section);
  }
  if (req.query.q) {
    conds.push('(m.name LIKE ? OR m.spec LIKE ? OR m.category LIKE ?)');
    const like = `%${req.query.q}%`;
    params.push(like, like, like);
  }
  const rows = db.prepare(`
    SELECT m.*, p.name as supplier_name
    FROM material_items m
    LEFT JOIN partners p ON p.id = m.primary_supplier_id
    WHERE ${conds.join(' AND ')}
    ORDER BY m.sort_order, m.id
  `).all(...params);
  res.json(rows);
});

router.post('/materials', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.name || !b.category) return res.status(400).json({ error: '자재 분류와 품명은 필수입니다.' });
  const purchasePrice = Number(b.purchase_price) || 0;
  const conv = Number(b.conversion_qty) > 0 ? Number(b.conversion_qty) : 1;
  const factor = Number(b.adjust_factor) > 0 ? Number(b.adjust_factor) : 1.0;
  const roundDigits = b.round_digits !== undefined ? Number(b.round_digits) : -2;
  const quotePrice = calcMaterialUnitPrice(purchasePrice, conv, factor, roundDigits);

  const estSec = b.estimate_section === 'equipment' ? 'equipment' : 'material';
  const r = db.prepare(`
    INSERT INTO material_items (
      work_type, category, name, spec, purchase_unit, purchase_price,
      conversion_qty, quote_unit, adjust_factor, round_digits, quote_unit_price,
      primary_supplier_id, auto_pipe_key, estimate_section, notes, sort_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    b.work_type || 'hvac', b.category, b.name, b.spec || '',
    b.purchase_unit || '개', purchasePrice, conv, b.quote_unit || 'EA',
    factor, roundDigits, quotePrice, b.primary_supplier_id || null,
    b.auto_pipe_key || '', estSec, b.notes || '', Number(b.sort_order) || 999
  );
  db.prepare('INSERT OR IGNORE INTO master_categories (target_type, group_key, name, estimate_section) VALUES (?, ?, ?, ?)')
    .run('material', 'material', String(b.category).trim(), estSec);
  res.status(201).json(db.prepare('SELECT * FROM material_items WHERE id = ?').get(r.lastInsertRowid));
});

router.patch('/materials/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM material_items WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '자재를 찾을 수 없습니다.' });
  const b = req.body || {};

  const purchasePrice = b.purchase_price !== undefined ? Number(b.purchase_price) : ex.purchase_price;
  const conv = b.conversion_qty !== undefined && Number(b.conversion_qty) > 0 ? Number(b.conversion_qty) : ex.conversion_qty;
  const factor = b.adjust_factor !== undefined && Number(b.adjust_factor) > 0 ? Number(b.adjust_factor) : ex.adjust_factor;
  const roundDigits = b.round_digits !== undefined ? Number(b.round_digits) : ex.round_digits;
  const newQuotePrice = calcMaterialUnitPrice(purchasePrice, conv, factor, roundDigits);
  const nextSec = b.estimate_section ?? ex.estimate_section ?? 'material';

  db.prepare(`
    UPDATE material_items SET
      work_type = ?, category = ?, name = ?, spec = ?,
      purchase_unit = ?, purchase_price = ?, conversion_qty = ?,
      quote_unit = ?, adjust_factor = ?, round_digits = ?, quote_unit_price = ?,
      primary_supplier_id = ?, estimate_section = ?, notes = ?, updated_at = datetime('now','localtime')
    WHERE id = ?
  `).run(
    b.work_type ?? ex.work_type, b.category ?? ex.category, b.name ?? ex.name, b.spec ?? ex.spec,
    b.purchase_unit ?? ex.purchase_unit, purchasePrice, conv,
    b.quote_unit ?? ex.quote_unit, factor, roundDigits, newQuotePrice,
    b.primary_supplier_id !== undefined ? b.primary_supplier_id : ex.primary_supplier_id,
    nextSec, b.notes ?? ex.notes, id
  );

  if (purchasePrice !== ex.purchase_price || newQuotePrice !== ex.quote_unit_price) {
    db.prepare(`
      INSERT INTO material_price_logs (material_id, old_purchase_price, new_purchase_price, old_quote_price, new_quote_price, reason, changed_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, ex.purchase_price, purchasePrice, ex.quote_unit_price, newQuotePrice, b.reason || '개별 단가 수정', req.user?.name || '관리자');
  }

  const updatedMat = db.prepare('SELECT * FROM material_items WHERE id = ?').get(id);
  if (updatedMat?.category) {
    db.prepare('INSERT OR IGNORE INTO master_categories (target_type, group_key, name, estimate_section) VALUES (?, ?, ?, ?)')
      .run('material', 'material', String(updatedMat.category).trim(), updatedMat.estimate_section || 'material');
  }
  res.json(updatedMat);
});

router.delete('/materials/:id', (req, res) => {
  const db = getDb();
  db.prepare('UPDATE material_items SET is_active = 0 WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// 자재 카테고리별 % 일괄 조정 + 변동 이력 자동 기록
router.post('/materials/bulk-adjust', (req, res) => {
  const db = getDb();
  const { category, percent, reason } = req.body || {};
  const pct = Number(percent);
  if (!pct || Number.isNaN(pct)) return res.status(400).json({ error: '조정률(%)을 입력하세요.' });
  const factor = 1 + pct / 100;
  const rows = category && category !== 'all'
    ? db.prepare('SELECT * FROM material_items WHERE is_active = 1 AND category = ?').all(category)
    : db.prepare('SELECT * FROM material_items WHERE is_active = 1').all();

  const upd = db.prepare("UPDATE material_items SET purchase_price = ?, quote_unit_price = ?, updated_at = datetime('now','localtime') WHERE id = ?");
  const log = db.prepare('INSERT INTO material_price_logs (material_id, old_purchase_price, new_purchase_price, old_quote_price, new_quote_price, reason, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?)');

  for (const m of rows) {
    const newPurchase = Math.round(m.purchase_price * factor);
    const newQuote = calcMaterialUnitPrice(newPurchase, m.conversion_qty, m.adjust_factor, m.round_digits);
    upd.run(newPurchase, newQuote, m.id);
    log.run(m.id, m.purchase_price, newPurchase, m.quote_unit_price, newQuote, reason || `일괄 조정 (${pct > 0 ? '+' : ''}${pct}%)`, req.user?.name || '관리자');
  }
  res.json({ ok: true, updated: rows.length });
});

router.get('/materials/logs', (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT l.*, m.category, m.name, m.spec, m.quote_unit
    FROM material_price_logs l
    JOIN material_items m ON m.id = l.material_id
    ORDER BY l.id DESC LIMIT 100
  `).all();
  res.json(rows);
});

// 자재 거래처 엑셀 업로드 (품명+규격 매칭 업데이트)
router.post('/materials/import-excel', memUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '엑셀 파일(.xlsx)이 필요합니다.' });
  const db = getDb();
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(req.file.buffer);
  const ws = wb.worksheets[0];
  let updated = 0;

  ws.eachRow((row, rowIdx) => {
    if (rowIdx === 1) return;
    const name = String(row.getCell(1).value || '').trim();
    const spec = String(row.getCell(2).value || '').trim();
    const newPurchase = Number(row.getCell(3).value);
    if (!name || !newPurchase || Number.isNaN(newPurchase)) return;

    const ex = db.prepare('SELECT * FROM material_items WHERE is_active = 1 AND name = ? AND spec = ?').get(name, spec);
    if (ex) {
      const newQuote = calcMaterialUnitPrice(newPurchase, ex.conversion_qty, ex.adjust_factor, ex.round_digits);
      db.prepare("UPDATE material_items SET purchase_price = ?, quote_unit_price = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(newPurchase, newQuote, ex.id);
      db.prepare('INSERT INTO material_price_logs (material_id, old_purchase_price, new_purchase_price, old_quote_price, new_quote_price, reason, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(ex.id, ex.purchase_price, newPurchase, ex.quote_unit_price, newQuote, '거래처 엑셀 일괄 반영', req.user?.name || '관리자');
      updated++;
    }
  });
  res.json({ ok: true, updated });
});

// ================= 4. 노무비 마스터 =================
router.get('/labor', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  if (req.query.work_type && req.query.work_type !== 'all') {
    conds.push('work_type = ?');
    params.push(req.query.work_type);
  }
  if (req.query.labor_category && req.query.labor_category !== 'all') {
    conds.push('labor_category = ?');
    params.push(req.query.labor_category);
  }
  if (req.query.q) {
    conds.push('(role_name LIKE ? OR labor_category LIKE ? OR notes LIKE ?)');
    const like = `%${req.query.q}%`;
    params.push(like, like, like);
  }
  res.json(db.prepare(`SELECT * FROM labor_rates WHERE ${conds.join(' AND ')} ORDER BY sort_order, id`).all(...params));
});

router.post('/labor', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.role_name) return res.status(400).json({ error: '직종명은 필수입니다.' });
  const workType = b.work_type || 'hvac';
  const defaultLabCat = (workType === 'erv' || String(b.role_name).includes('덕트')) ? '덕트 인건비' : '에어컨 인건비';
  const labCat = String(b.labor_category || defaultLabCat).trim() || defaultLabCat;
  const r = db.prepare('INSERT INTO labor_rates (work_type, labor_category, role_name, unit, daily_rate, cost_rate, notes) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(workType, labCat, b.role_name, b.unit || '인', Math.round(Number(b.daily_rate) || 0), Math.round(Number(b.cost_rate) || 0), b.notes || '');
  res.status(201).json(db.prepare('SELECT * FROM labor_rates WHERE id = ?').get(r.lastInsertRowid));
});

router.patch('/labor/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM labor_rates WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '노무비 항목을 찾을 수 없습니다.' });
  const b = req.body || {};
  const nextLabCat = b.labor_category !== undefined ? (String(b.labor_category).trim() || ex.labor_category || '에어컨 인건비') : (ex.labor_category || '에어컨 인건비');
  db.prepare("UPDATE labor_rates SET work_type = ?, labor_category = ?, role_name = ?, unit = ?, daily_rate = ?, cost_rate = ?, notes = ?, updated_at = datetime('now','localtime') WHERE id = ?")
    .run(b.work_type ?? ex.work_type, nextLabCat, b.role_name ?? ex.role_name, b.unit ?? ex.unit, Math.round(Number(b.daily_rate ?? ex.daily_rate)), Math.round(Number(b.cost_rate ?? ex.cost_rate)), b.notes ?? ex.notes, id);
  res.json(db.prepare('SELECT * FROM labor_rates WHERE id = ?').get(id));
});

router.delete('/labor/:id', (req, res) => {
  const db = getDb();
  db.prepare('DELETE FROM labor_rates WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

export default router;
