import express from 'express';
import { getDb } from '../db.mjs';
import {
  DEFAULT_DC_RULES,
  DEFAULT_REMARKS,
  PIPE_PAIRS,
  computePipeAutoQuantities,
  calculateEstimate,
  formatPhoneNumber,
} from '../calcEngine.mjs';
import { canUserViewCost } from './core.mjs';
import { buildGapjiWorksheet, linkGapjiDetailFormulas } from '../gapjiExcel.mjs';
import { getTemplate, normalizeHexToArgb } from '../docTemplates.mjs';

const router = express.Router();

export function loadEstimateFull(db, estimateId, includeCost = true) {
  const est = db.prepare(`
    SELECT e.*, s.name as site_name, s.client_name, s.contact_name, s.contact_phone, s.address as site_address,
           s.manager_name as site_manager_name,
           ent.name as entity_name, ent.ceo_name as entity_ceo, ent.biz_no as entity_biz_no,
           ent.address as entity_address, ent.phone as entity_phone, ent.fax as entity_fax,
           ent.email as entity_email, ent.manager_name as entity_manager, ent.manager_phone as entity_manager_phone,
           ent.slogan as entity_slogan, ent.stamp_path as entity_stamp_path, ent.color_badge as entity_color
    FROM estimates e
    JOIN sites s ON s.id = e.site_id
    JOIN business_entities ent ON ent.id = e.entity_id
    WHERE e.id = ?
  `).get(estimateId);
  if (!est) return null;

  const dcRows = db.prepare('SELECT dc_group, dc_rate FROM estimate_dc_rules WHERE estimate_id = ?').all(estimateId);
  const dcRules = { ...DEFAULT_DC_RULES };
  for (const r of dcRows) dcRules[r.dc_group] = r.dc_rate;

  const items = db.prepare('SELECT * FROM estimate_items WHERE estimate_id = ? ORDER BY sort_order, id').all(estimateId);
  const pipeInputs = db.prepare('SELECT * FROM estimate_pipe_inputs WHERE estimate_id = ? ORDER BY id').all(estimateId);

  const calc = calculateEstimate(est, dcRules, items);

  // 캐시 요약 갱신
  db.prepare('UPDATE estimates SET totals_json = ? WHERE id = ?').run(JSON.stringify(calc.summary), estimateId);

  return {
    ...est,
    remarks: JSON.parse(est.remarks_json || '[]'),
    dc_rules: dcRules,
    items,
    selected_items: calc.selectedItems,
    detail_sections: calc.detailSections,
    pipe_inputs: pipeInputs,
    summary: calc.summary,
    analysis: includeCost ? calc.analysis : null,
  };
}

function syncPipeAutoItems(db, estimateId) {
  const items = db.prepare('SELECT * FROM estimate_items WHERE estimate_id = ?').all(estimateId);
  const pipeInputs = db.prepare('SELECT * FROM estimate_pipe_inputs WHERE estimate_id = ?').all(estimateId);

  let outdoorQty = 0;
  let pureIndoorQty = 0;
  let wiredRemoteQty = 0;
  for (const it of items) {
    const q = Number(it.qty) || 0;
    if (q <= 0) continue;
    if (it.section === 'equipment') {
      if (it.dc_group === 'outdoor') outdoorQty += q;
      if (it.dc_group === 'indoor' || it.dc_group === 'single' || it.dc_group === 'allinone') pureIndoorQty += q;
      if (it.item_name.includes('유선리모컨')) wiredRemoteQty += q;
    }
  }

  const autoQtys = computePipeAutoQuantities(pipeInputs, { outdoorQty, pureIndoorQty, wiredRemoteQty });
  const matMasters = db.prepare("SELECT * FROM material_items WHERE is_active = 1 AND auto_pipe_key != ''").all();

  const existingByKey = new Map();
  for (const it of items) {
    if (it.auto_pipe_key) existingByKey.set(it.auto_pipe_key, it);
  }

  const insItem = db.prepare(`
    INSERT INTO estimate_items (
      estimate_id, work_type, section, dc_group, sub_category, source_type, source_id, auto_pipe_key,
      is_auto_overridden, item_name, spec, unit, qty, list_price, vat_included,
      cost_unit_price, material_unit_price, labor_unit_price, expense_unit_price, sort_order
    ) VALUES (?, ?, ?, '', ?, 'pipe_auto', ?, ?, 0, ?, ?, ?, ?, 0, 0, ?, ?, 0, 0, ?)
  `);
  const updQty = db.prepare('UPDATE estimate_items SET qty = ?, material_unit_price = ?, section = ?, sub_category = ? WHERE id = ?');

  for (const m of matMasters) {
    const qty = Number(autoQtys[m.auto_pipe_key]) || 0;
    const ex = existingByKey.get(m.auto_pipe_key);
    const sec = m.estimate_section || 'material';
    if (ex) {
      if (!ex.is_auto_overridden) {
        updQty.run(qty, m.quote_unit_price, sec, m.category || '', ex.id);
      }
    } else if (qty > 0) {
      insItem.run(
        estimateId, m.work_type, sec, m.category || '', m.id, m.auto_pipe_key,
        m.name, m.spec, m.quote_unit, qty,
        Math.round(m.quote_unit_price * 0.8), m.quote_unit_price, 500 + (m.sort_order || 0)
      );
    }
  }
}

// 목록 조회 (사업자별 / 현장별)
router.get('/', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    conds.push('e.entity_id = ?');
    params.push(Number(req.query.entity_id));
  }
  if (req.query.site_id) {
    conds.push('e.site_id = ?');
    params.push(Number(req.query.site_id));
  }
  if (req.query.status && req.query.status !== 'all') {
    conds.push('e.status = ?');
    params.push(req.query.status);
  }
  const rows = db.prepare(`
    SELECT e.*, s.name as site_name, s.client_name, ent.name as entity_name, ent.color_badge
    FROM estimates e
    JOIN sites s ON s.id = e.site_id
    JOIN business_entities ent ON ent.id = e.entity_id
    WHERE ${conds.join(' AND ')}
    ORDER BY e.site_id DESC, e.estimate_type ASC, e.revision_no DESC, e.id DESC
  `).all(...params);

  res.json(rows.map((r) => ({
    ...r,
    summary: JSON.parse(r.totals_json || '{}'),
  })));
});

// 상세 조회
router.get('/:id', (req, res) => {
  const db = getDb();
  const est = db.prepare('SELECT entity_id FROM estimates WHERE id = ?').get(Number(req.params.id));
  if (!est) return res.status(404).json({ error: '견적서를 찾을 수 없습니다.' });
  const full = loadEstimateFull(db, Number(req.params.id), canUserViewCost(req.user, est.entity_id));
  res.json(full);
});

// 신규 견적서 생성 (1차 견적 또는 별도 추가 견적)
router.post('/', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.site_id) return res.status(400).json({ error: '현장(site_id)을 선택하세요.' });
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(Number(b.site_id));
  if (!site) return res.status(404).json({ error: '현장을 찾을 수 없습니다.' });
  const entity = db.prepare('SELECT * FROM business_entities WHERE id = ?').get(site.entity_id);

  const estType = b.estimate_type === 'additional' ? 'additional' : 'initial';
  const existingCount = db.prepare('SELECT COUNT(*) as c FROM estimates WHERE site_id = ? AND estimate_type = ?').get(site.id, estType).c;
  const revNo = estType === 'additional' ? existingCount + 1 : 1;
  const versionLabel = b.version_label || (estType === 'additional' ? `추가 견적 ${revNo}` : `${existingCount + 1}차 견적`);
  const year = new Date().getFullYear();
  const seq = db.prepare('SELECT COUNT(*) + 1 as n FROM estimates WHERE entity_id = ?').get(site.entity_id).n;
  const estimateNo = `${entity.doc_prefix || 'EST'}-${year}-${String(seq).padStart(3, '0')}`;
  const issueDate = b.issue_date || new Date().toISOString().slice(0, 10);
  const estTpl = getTemplate(db, 'estimate').config;
  const initDelivery = b.delivery_term || estTpl.default_delivery_term || '별도협의';
  const initPayment = b.payment_term || estTpl.default_payment_term || '계약금 30% / 중도금(장비납품 전) 60% / 잔금(시운전 후) 10%';
  const initRemarks = Array.isArray(b.remarks)
    ? b.remarks
    : (Array.isArray(estTpl.default_remarks) && estTpl.default_remarks.length > 0 ? estTpl.default_remarks : DEFAULT_REMARKS);

  const r = db.prepare(`
    INSERT INTO estimates (
      entity_id, site_id, estimate_no, revision_no, version_label, estimate_type,
      issue_date, valid_days, vat_mode, round_down_10k, delivery_term, payment_term,
      destination, remarks_json, created_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    site.entity_id, site.id, estimateNo, revNo, versionLabel, estType,
    issueDate, b.valid_days || 90, b.vat_mode || 'excluded', b.round_down_10k !== undefined ? (b.round_down_10k ? 1 : 0) : 1,
    initDelivery, initPayment,
    b.destination || site.address || '', JSON.stringify(initRemarks), req.user?.name || '관리자'
  );
  const estId = Number(r.lastInsertRowid);

  // 사업자 기본 DC율 세팅 (실외기/실내기 분리!)
  const dcDefaults = {
    outdoor: entity.default_dc_outdoor ?? 0.62,
    indoor: entity.default_dc_indoor ?? 0.65,
    panel: entity.default_dc_panel ?? 0.65,
    single: entity.default_dc_single ?? 0.65,
    allinone: entity.default_dc_indoor ?? 0.65,
    erv: entity.default_dc_erv ?? 0.70,
    option: entity.default_dc_option ?? 1.0,
    accessory: entity.default_dc_option ?? 1.0,
    material_factor: 1.0,
    ...(b.dc_rules || {}),
  };
  const insDc = db.prepare('INSERT INTO estimate_dc_rules (estimate_id, dc_group, dc_rate) VALUES (?, ?, ?)');
  for (const [k, v] of Object.entries(dcDefaults)) insDc.run(estId, k, Number(v));

  // 기본 배관 물량 입력표 8개 구경 쌍 초기화
  const insPipe = db.prepare('INSERT INTO estimate_pipe_inputs (estimate_id, pair_key) VALUES (?, ?)');
  for (const p of PIPE_PAIRS) insPipe.run(estId, p.key);

  // 초기 품목이 함께 전달된 경우 저장
  if (Array.isArray(b.items) && b.items.length > 0) {
    saveEstimateItems(db, estId, b.items);
  }
  if (Array.isArray(b.pipe_inputs) && b.pipe_inputs.length > 0) {
    savePipeInputs(db, estId, b.pipe_inputs);
    syncPipeAutoItems(db, estId);
  }

  // 현장 단계 자동 업데이트
  if (site.stage === 'meeting' || site.stage === 'drawing') {
    db.prepare("UPDATE sites SET stage = 'estimated', updated_at = datetime('now','localtime') WHERE id = ?").run(site.id);
  }

  res.status(201).json(loadEstimateFull(db, estId, canUserViewCost(req.user, site.entity_id)));
});

function saveEstimateItems(db, estimateId, items) {
  db.prepare('DELETE FROM estimate_items WHERE estimate_id = ?').run(estimateId);
  const ins = db.prepare(`
    INSERT INTO estimate_items (
      estimate_id, work_type, section, dc_group, sub_category, source_type, source_id, auto_pipe_key,
      is_auto_overridden, item_name, spec, unit, qty, list_price, vat_included,
      dc_rate_override, cost_unit_price, material_unit_price, labor_unit_price,
      expense_unit_price, remarks, sort_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  items.forEach((it, idx) => {
    ins.run(
      estimateId, it.work_type || 'hvac', it.section || 'equipment', it.dc_group || '', it.sub_category || '',
      it.source_type || 'manual', it.source_id || null, it.auto_pipe_key || '',
      it.is_auto_overridden ? 1 : 0, it.item_name || '', it.spec || '', it.unit || '대',
      Number(it.qty) || 0, Number(it.list_price) || 0, it.vat_included !== undefined ? (it.vat_included ? 1 : 0) : 1,
      it.dc_rate_override !== undefined && it.dc_rate_override !== null && it.dc_rate_override !== '' ? Number(it.dc_rate_override) : null,
      Number(it.cost_unit_price) || 0, Math.round(Number(it.material_unit_price) || 0),
      Math.round(Number(it.labor_unit_price) || 0), Math.round(Number(it.expense_unit_price) || 0),
      it.remarks || '', it.sort_order ?? (idx + 1)
    );
  });
}

function savePipeInputs(db, estimateId, pipeInputs) {
  const up = db.prepare(`
    INSERT INTO estimate_pipe_inputs (estimate_id, pair_key, sys1, sys2, sys3, sys4, sys5, sys6)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(estimate_id, pair_key) DO UPDATE SET
      sys1 = excluded.sys1, sys2 = excluded.sys2, sys3 = excluded.sys3,
      sys4 = excluded.sys4, sys5 = excluded.sys5, sys6 = excluded.sys6
  `);
  for (const p of pipeInputs) {
    up.run(
      estimateId, p.pair_key,
      Number(p.sys1) || 0, Number(p.sys2) || 0, Number(p.sys3) || 0,
      Number(p.sys4) || 0, Number(p.sys5) || 0, Number(p.sys6) || 0
    );
  }
}

// 견적서 수정 (잠긴 견적서는 직접 덮어쓰기 차단 → 수정견적 복사 생성 유도!)
router.put('/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM estimates WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '견적서를 찾을 수 없습니다.' });
  if (ex.is_locked) {
    return res.status(409).json({
      error: '제출 또는 최종확정되어 잠긴 견적서입니다. 기존 1차 견적서를 보존하려면 [수정견적 생성(복사)]을 사용하세요.',
    });
  }

  const b = req.body || {};

  // 목표 금액(target_amount) 입력 시 소비자 DC(네고) 할인액 자동 역산 지원
  let negoDiscount = b.nego_discount_amount !== undefined ? Math.max(0, Math.round(Number(b.nego_discount_amount) || 0)) : ex.nego_discount_amount;

  db.prepare(`
    UPDATE estimates SET
      version_label = ?, issue_date = ?, valid_days = ?, vat_mode = ?, round_down_10k = ?,
      delivery_term = ?, payment_term = ?, destination = ?,
      nego_discount_amount = ?, nego_reason = ?, nego_display_mode = ?, min_margin_pct = ?,
      remarks_json = ?, updated_at = datetime('now','localtime')
    WHERE id = ?
  `).run(
    b.version_label ?? ex.version_label,
    b.issue_date ?? ex.issue_date,
    b.valid_days ?? ex.valid_days,
    b.vat_mode ?? ex.vat_mode,
    b.round_down_10k !== undefined ? (b.round_down_10k ? 1 : 0) : ex.round_down_10k,
    b.delivery_term ?? ex.delivery_term,
    b.payment_term ?? ex.payment_term,
    b.destination ?? ex.destination,
    negoDiscount,
    b.nego_reason ?? ex.nego_reason,
    b.nego_display_mode ?? ex.nego_display_mode,
    b.min_margin_pct ?? ex.min_margin_pct,
    Array.isArray(b.remarks) ? JSON.stringify(b.remarks) : ex.remarks_json,
    id
  );

  if (b.dc_rules && typeof b.dc_rules === 'object') {
    const upDc = db.prepare(`
      INSERT INTO estimate_dc_rules (estimate_id, dc_group, dc_rate) VALUES (?, ?, ?)
      ON CONFLICT(estimate_id, dc_group) DO UPDATE SET dc_rate = excluded.dc_rate
    `);
    for (const [k, v] of Object.entries(b.dc_rules)) upDc.run(id, k, Number(v));
  }

  if (Array.isArray(b.items)) saveEstimateItems(db, id, b.items);
  if (Array.isArray(b.pipe_inputs)) {
    savePipeInputs(db, id, b.pipe_inputs);
    syncPipeAutoItems(db, id);
  } else if (b.sync_pipe_auto) {
    syncPipeAutoItems(db, id);
  }

  // 목표 금액 역산 요청 시 계산 후 nego_discount_amount 자동 갱신
  if (b.target_amount !== undefined && b.target_amount !== null && Number(b.target_amount) > 0) {
    const temp = loadEstimateFull(db, id, true);
    const desired = Math.round(Number(b.target_amount));
    const neededDiscount = Math.max(0, temp.summary.rawSubtotal - desired);
    db.prepare('UPDATE estimates SET nego_discount_amount = ?, nego_reason = ? WHERE id = ?')
      .run(neededDiscount, b.nego_reason || `소비자 DC 요구 반영 (목표가 ${desired.toLocaleString()}원)`, id);
  }

  res.json(loadEstimateFull(db, id, canUserViewCost(req.user, ex.entity_id)));
});

// 제출 처리 (자동 잠금 -> 원본 보존)
router.post('/:id/send', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM estimates WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '견적서를 찾을 수 없습니다.' });
  db.prepare("UPDATE estimates SET status = CASE WHEN status='final_confirmed' THEN 'final_confirmed' ELSE 'sent' END, is_locked = 1, updated_at = datetime('now','localtime') WHERE id = ?").run(id);
  res.json(loadEstimateFull(db, id, canUserViewCost(req.user, ex.entity_id)));
});

// ★ 비파괴 수정/변경견적 생성 (기존 1차 견적서를 절대 없애지 않고 복사 파생!)
router.post('/:id/revise', (req, res) => {
  const db = getDb();
  const parentId = Number(req.params.id);
  const parent = db.prepare('SELECT * FROM estimates WHERE id = ?').get(parentId);
  if (!parent) return res.status(404).json({ error: '원본 견적서를 찾을 수 없습니다.' });

  // 원본 견적서 잠금 보장 (보존!)
  db.prepare('UPDATE estimates SET is_locked = 1 WHERE id = ?').run(parentId);

  const maxRev = db.prepare('SELECT COALESCE(MAX(revision_no), 1) as m FROM estimates WHERE site_id = ? AND estimate_type != \'additional\'').get(parent.site_id).m;
  const nextRev = maxRev + 1;
  const { version_label, revision_reason, issue_date } = req.body || {};
  const label = version_label || `${nextRev - 1}차 수정견적 (Rev.${nextRev})`;

  const r = db.prepare(`
    INSERT INTO estimates (
      entity_id, site_id, estimate_no, revision_no, version_label, estimate_type,
      parent_estimate_id, revision_reason, is_locked, status,
      issue_date, valid_days, vat_mode, round_down_10k, delivery_term, payment_term,
      destination, nego_discount_amount, nego_reason, nego_display_mode, min_margin_pct,
      remarks_json, created_by
    ) VALUES (?, ?, ?, ?, ?, 'revision', ?, ?, 0, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    parent.entity_id, parent.site_id, parent.estimate_no, nextRev, label,
    parentId, revision_reason || '변경/소비자 협의 반영',
    issue_date || new Date().toISOString().slice(0, 10), parent.valid_days, parent.vat_mode, parent.round_down_10k,
    parent.delivery_term, parent.payment_term, parent.destination,
    parent.nego_discount_amount, parent.nego_reason, parent.nego_display_mode, parent.min_margin_pct,
    parent.remarks_json, req.user?.name || '관리자'
  );
  const newId = Number(r.lastInsertRowid);

  db.prepare('INSERT INTO estimate_dc_rules (estimate_id, dc_group, dc_rate) SELECT ?, dc_group, dc_rate FROM estimate_dc_rules WHERE estimate_id = ?').run(newId, parentId);
  db.prepare(`
    INSERT INTO estimate_items (
      estimate_id, work_type, section, dc_group, sub_category, source_type, source_id, auto_pipe_key,
      is_auto_overridden, item_name, spec, unit, qty, list_price, vat_included,
      dc_rate_override, cost_unit_price, material_unit_price, labor_unit_price,
      expense_unit_price, remarks, sort_order
    )
    SELECT ?, work_type, section, dc_group, sub_category, source_type, source_id, auto_pipe_key,
           is_auto_overridden, item_name, spec, unit, qty, list_price, vat_included,
           dc_rate_override, cost_unit_price, material_unit_price, labor_unit_price,
           expense_unit_price, remarks, sort_order
    FROM estimate_items WHERE estimate_id = ?
  `).run(newId, parentId);
  db.prepare(`
    INSERT INTO estimate_pipe_inputs (estimate_id, pair_key, sys1, sys2, sys3, sys4, sys5, sys6)
    SELECT ?, pair_key, sys1, sys2, sys3, sys4, sys5, sys6 FROM estimate_pipe_inputs WHERE estimate_id = ?
  `).run(newId, parentId);

  res.status(201).json(loadEstimateFull(db, newId, canUserViewCost(req.user, parent.entity_id)));
});

// ★ 최종확정 지정 (현장당 본견적 1건 유일 확정 -> 계약서 금액 자동 반영 기준)
router.post('/:id/final-confirm', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const est = db.prepare('SELECT * FROM estimates WHERE id = ?').get(id);
  if (!est) return res.status(404).json({ error: '견적서를 찾을 수 없습니다.' });

  if (est.estimate_type !== 'additional') {
    // 동일 현장의 기존 본견적 최종확정 해제 (이력은 sent+잠금으로 보존)
    db.prepare(`
      UPDATE estimates SET status = 'sent'
      WHERE site_id = ? AND estimate_type != 'additional' AND status = 'final_confirmed' AND id != ?
    `).run(est.site_id, id);
  }
  db.prepare("UPDATE estimates SET status = 'final_confirmed', is_locked = 1, updated_at = datetime('now','localtime') WHERE id = ?").run(id);
  res.json(loadEstimateFull(db, id, canUserViewCost(req.user, est.entity_id)));
});

// ★ 원본보존 잠금 해제 (수정 가능 상태로 전환)
router.post('/:id/unlock', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const est = db.prepare('SELECT * FROM estimates WHERE id = ?').get(id);
  if (!est) return res.status(404).json({ error: '견적서를 찾을 수 없습니다.' });
  const nextStatus = est.status === 'final_confirmed' && req.body?.keep_confirmed ? 'final_confirmed' : 'draft';
  db.prepare("UPDATE estimates SET is_locked = 0, status = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(nextStatus, id);
  res.json(loadEstimateFull(db, id, canUserViewCost(req.user, est.entity_id)));
});

// ★ 최종확정 취소 (작성중 + 잠금해제)
router.post('/:id/unconfirm', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const est = db.prepare('SELECT * FROM estimates WHERE id = ?').get(id);
  if (!est) return res.status(404).json({ error: '견적서를 찾을 수 없습니다.' });
  db.prepare("UPDATE estimates SET status = 'draft', is_locked = 0, updated_at = datetime('now','localtime') WHERE id = ?").run(id);
  res.json(loadEstimateFull(db, id, canUserViewCost(req.user, est.entity_id)));
});

// ★ 견적서 삭제
router.delete('/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const est = db.prepare('SELECT * FROM estimates WHERE id = ?').get(id);
  if (!est) return res.status(404).json({ error: '견적서를 찾을 수 없습니다.' });
  const linkedCon = db.prepare('SELECT id, contract_no FROM contracts WHERE final_estimate_id = ?').all(id);
  if (linkedCon.length > 0 && req.query.force !== '1') {
    return res.status(409).json({
      error: `이 견적서에 연결된 계약서(${linkedCon.map((c) => c.contract_no).join(', ')})가 있습니다. 먼저 계약서를 삭제하거나 강제 삭제를 선택하세요.`,
      linked_contracts: linkedCon,
    });
  }
  db.exec('BEGIN');
  try {
    for (const c of linkedCon) {
      db.prepare('DELETE FROM contracts WHERE id = ?').run(c.id);
    }
    db.prepare('UPDATE estimates SET parent_estimate_id = NULL WHERE parent_estimate_id = ?').run(id);
    db.prepare('DELETE FROM estimates WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: err.message });
  }
  res.json({ ok: true });
});

// 차수 간 비교 (Diff: 1차 견적 vs 수정견적)
router.get('/:id/diff/:otherId', (req, res) => {
  const db = getDb();
  const a = loadEstimateFull(db, Number(req.params.id), true);
  const b = loadEstimateFull(db, Number(req.params.otherId), true);
  if (!a || !b) return res.status(404).json({ error: '비교 대상 견적서를 찾을 수 없습니다.' });

  const mapA = new Map(a.selected_items.map((it) => [`${it.work_type}:${it.item_name}:${it.spec}`, it]));
  const mapB = new Map(b.selected_items.map((it) => [`${it.work_type}:${it.item_name}:${it.spec}`, it]));
  const allKeys = new Set([...mapA.keys(), ...mapB.keys()]);

  const itemDiffs = [];
  for (const k of allKeys) {
    const ia = mapA.get(k);
    const ib = mapB.get(k);
    const qtyA = ia?.qty || 0;
    const qtyB = ib?.qty || 0;
    const totA = ia?.line_total || 0;
    const totB = ib?.line_total || 0;
    if (qtyA !== qtyB || totA !== totB) {
      itemDiffs.push({
        item_name: ib?.item_name || ia?.item_name,
        spec: ib?.spec || ia?.spec,
        unit: ib?.unit || ia?.unit,
        change_type: !ia ? 'added' : !ib ? 'removed' : 'modified',
        before_qty: qtyA,
        after_qty: qtyB,
        before_total: totA,
        after_total: totB,
        delta: totB - totA,
      });
    }
  }

  const dcDiffs = [];
  for (const grp of Object.keys({ ...a.dc_rules, ...b.dc_rules })) {
    if (a.dc_rules[grp] !== b.dc_rules[grp]) {
      dcDiffs.push({ dc_group: grp, before: a.dc_rules[grp], after: b.dc_rules[grp] });
    }
  }

  res.json({
    before: { id: a.id, version_label: a.version_label, issue_date: a.issue_date, finalBaseAmount: a.summary.finalBaseAmount, negoDiscount: a.summary.negoDiscount },
    after: { id: b.id, version_label: b.version_label, issue_date: b.issue_date, finalBaseAmount: b.summary.finalBaseAmount, negoDiscount: b.summary.negoDiscount },
    amount_delta: b.summary.finalBaseAmount - a.summary.finalBaseAmount,
    dc_diffs: dcDiffs,
    item_diffs: itemDiffs,
  });
});

// ★ 고객 제출용 Excel(.xlsx) 출력 (표지 + 갑지 + 선정 품목만 포함된 내역서, 깨진 링크 0개!)
router.get('/:id/export/xlsx', async (req, res) => {
  const db = getDb();
  const full = loadEstimateFull(db, Number(req.params.id), false);
  if (!full) return res.status(404).json({ error: '견적서를 찾을 수 없습니다.' });

  const { default: ExcelJS } = await import('exceljs');
  const estTpl = getTemplate(db, 'estimate').config;
  const detailTpl = getTemplate(db, 'detail').config;
  const wb = new ExcelJS.Workbook();
  wb.creator = full.entity_name;
  wb.created = new Date();

  const baseFont = { name: '돋움체', size: 10, color: { argb: 'FF000000' } };

  // 1. 표지 (사용자 견적서 양식 설정 반영)
  if (estTpl.show_cover !== false) {
    const wsCover = wb.addWorksheet('표지', {
      views: [{ state: 'normal', showGridLines: true, zoomScale: 100 }],
      properties: { defaultRowHeight: 24 },
      pageSetup: {
        paperSize: 9,
        orientation: 'landscape',
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 1,
        horizontalCentered: true,
        verticalCentered: true,
        showGridLines: false,
        margins: { left: 0.2, right: 0.2, top: 0.39, bottom: 0.39, header: 0, footer: 0 },
        printArea: 'A1:C19',
      },
    });
    wsCover.columns = [{ width: 38 }, { width: 48 }, { width: 38 }];
    for (let r = 1; r <= 19; r++) wsCover.getRow(r).height = 24;
    wsCover.getRow(4).height = 48;
    wsCover.getRow(7).height = 34;
    wsCover.getRow(9).height = 24;
    wsCover.getRow(14).height = 32;
    wsCover.getRow(16).height = 24;
    wsCover.getRow(18).height = 24;

    wsCover.getCell('A4').value = estTpl.cover_title || '견    적    서';
    wsCover.getCell('A4').font = { name: '돋움체', size: 28, bold: true, color: { argb: 'FF000000' } };
    wsCover.mergeCells('A4:C4');
    wsCover.getCell('A4').alignment = { horizontal: 'center', vertical: 'middle' };

    wsCover.getCell('A7').value = `${estTpl.cover_project_prefix || '◎ 공사명 : '}${full.site_name || ''}`;
    wsCover.getCell('A7').font = { name: '돋움체', size: 16, bold: true, color: { argb: 'FF000000' } };
    wsCover.mergeCells('A7:C7');
    wsCover.getCell('A7').alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };

    wsCover.getCell('A9').value = `문서번호 : ${full.estimate_no} / 작성일 : ${full.issue_date}`;
    wsCover.getCell('A9').font = baseFont;
    wsCover.mergeCells('A9:C9');
    wsCover.getCell('A9').alignment = { horizontal: 'center', vertical: 'middle' };

    wsCover.getCell('A14').value = full.entity_name || '';
    wsCover.getCell('A14').font = { name: '돋움체', size: 15, bold: true, color: { argb: 'FF000000' } };
    wsCover.mergeCells('A14:C14');
    wsCover.getCell('A14').alignment = { horizontal: 'center', vertical: 'middle' };

    const coverMgrName = full.entity_manager || full.site_manager_name || '';
    const coverMgrPhone = formatPhoneNumber(full.entity_manager_phone || '');
    const coverMgrParts = [`담당자 : ${[coverMgrName, coverMgrPhone].filter(Boolean).join(' ')}`];
    if (full.entity_email) coverMgrParts.push(`E-MAIL : ${full.entity_email}`);
    wsCover.getCell('A16').value = coverMgrParts.join('  |  ');
    wsCover.getCell('A16').font = baseFont;
    wsCover.mergeCells('A16:C16');
    wsCover.getCell('A16').alignment = { horizontal: 'center', vertical: 'middle' };

    wsCover.getCell('A18').value = full.entity_slogan ? `"${full.entity_slogan}"` : '';
    wsCover.getCell('A18').font = baseFont;
    wsCover.mergeCells('A18:C18');
    wsCover.getCell('A18').alignment = { horizontal: 'center', vertical: 'middle' };
  }

  // 2. 갑지 (사용자 견적서 양식 설정 반영)
  const wsGapji = buildGapjiWorksheet(wb, full, {}, estTpl);

  // 3 & 4. 냉난방 내역서 & 전열교환기 내역서 (사용자 내역서 양식 설정 반영)
  const detailHeaderFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: normalizeHexToArgb(detailTpl.header_bg_color, 'FF1E3A8A') } };
  const detailHeaderTextArgb = normalizeHexToArgb(detailTpl.header_text_color, 'FFFFFFFF');
  const detailSectionFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: normalizeHexToArgb(detailTpl.section_bg_color, 'FFDBEAFE') } };
  const detailSubFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: normalizeHexToArgb(detailTpl.subtotal_bg_color, 'FFEFF6FF') } };
  const detailGroupSubFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  const detailBorder = {
    top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
  };
  const detailColWidths = [26, 30, 8, 8, 13, 14, 13, 14, 13, 14, 15, 16];

  const sanitizeSheetTitle = (name, fallback) => {
    const clean = String(name || fallback).replace(/[\\/*?:[\]]/g, '').trim().slice(0, 31);
    return clean || fallback;
  };

  const addDetailSheet = (sheetName, workType) => {
    const ds = full.detail_sections?.[workType];
    if (!ds || ds.grandTotal.total <= 0) return null;
    const safeSheetName = sanitizeSheetTitle(sheetName, workType === 'erv' ? '전열교환기 내역서' : '냉난방 내역서');
    const ws = wb.addWorksheet(safeSheetName);
    ws.columns = detailColWidths.map((width) => ({ width }));

    // 1행: 내역서 제목
    ws.mergeCells('A1:L1');
    ws.getCell('A1').value = `${sheetName}${full.version_label ? ` (${full.version_label})` : ''}`;
    ws.getCell('A1').font = { name: '맑은 고딕', size: 12, bold: true };
    ws.getRow(1).height = 22;

    // 2행: 공사명 표기 + 단위
    ws.mergeCells('A2:J2');
    ws.getCell('A2').value = `${detailTpl.project_prefix || '◎공사명 : '}${full.site_name || ''}`;
    ws.getCell('A2').font = { name: '맑은 고딕', size: 10, bold: true };
    ws.mergeCells('K2:L2');
    ws.getCell('K2').value = detailTpl.unit_label || '(단위 : 원)';
    ws.getCell('K2').font = { name: '맑은 고딕', size: 10, bold: true };
    ws.getCell('K2').alignment = { horizontal: 'right' };

    // 3~4행: 2단 헤더 (사용자 내역서 양식 반영)
    ws.mergeCells('A3:A4'); ws.getCell('A3').value = detailTpl.col_item_name || '품   명';
    ws.mergeCells('B3:B4'); ws.getCell('B3').value = detailTpl.col_spec || '규격';
    ws.mergeCells('C3:C4'); ws.getCell('C3').value = detailTpl.col_unit || '단위';
    ws.mergeCells('D3:D4'); ws.getCell('D3').value = detailTpl.col_qty || '수량';
    ws.mergeCells('E3:F3'); ws.getCell('E3').value = detailTpl.col_material || '재료비';
    ws.getCell('E4').value = detailTpl.col_unit_price || '단  가';
    ws.getCell('F4').value = detailTpl.col_amount || '금  액';
    ws.mergeCells('G3:H3'); ws.getCell('G3').value = detailTpl.col_labor || '노무비';
    ws.getCell('G4').value = detailTpl.col_unit_price || '단  가';
    ws.getCell('H4').value = detailTpl.col_amount || '금  액';
    ws.mergeCells('I3:J3'); ws.getCell('I3').value = detailTpl.col_expense || '경  비';
    ws.getCell('I4').value = detailTpl.col_unit_price || '단  가';
    ws.getCell('J4').value = detailTpl.col_amount || '금  액';
    ws.getCell('K3').value = detailTpl.col_total || '합  계';
    ws.getCell('K4').value = detailTpl.col_amount || '금  액';
    ws.mergeCells('L3:L4'); ws.getCell('L3').value = detailTpl.col_remarks || '비고';

    for (const r of [3, 4]) {
      for (let col = 1; col <= 12; col++) {
        const c = ws.getCell(r, col);
        c.fill = detailHeaderFill;
        c.font = { name: '맑은 고딕', size: 10, bold: true, color: { argb: detailHeaderTextArgb } };
        c.alignment = { horizontal: 'center', vertical: 'middle' };
        c.border = detailBorder;
      }
    }

    const pushRow = (values, { bold = false, fill = null } = {}) => {
      const row = ws.addRow(values);
      for (let col = 1; col <= 12; col++) {
        const c = ws.getCell(row.number, col);
        c.border = detailBorder;
        if (fill) c.fill = fill;
        c.font = { name: '맑은 고딕', size: 10, bold };
        if (col === 3 || col === 12) {
          c.alignment = { horizontal: 'center' };
        }
        if (col >= 5 && col <= 11 && typeof c.value === 'number') {
          c.numFmt = '#,##0';
        }
      }
      return row;
    };

    const pushItemRow = (it) =>
      pushRow([
        it.item_name || '', it.spec || '', it.unit || '', it.qty,
        it.material_unit_price, it.material_amount,
        it.labor_unit_price, it.labor_amount,
        it.expense_unit_price, it.expense_amount,
        it.line_total, it.remarks || '',
      ]);

    let equipSubRow = null;
    let installSubRow = null;

    // 1. 장비대
    if (ds.equipGroups.length > 0) {
      pushRow([detailTpl.section_equip_title || '1. 장비대', '', '', '', '', '', '', '', '', '', '', ''], { bold: true, fill: detailSectionFill });
      for (const g of ds.equipGroups) {
        pushRow([`▶ ${g.title}`, '', '', '', '', '', '', '', '', '', '', ''], { bold: true });
        for (const it of g.items) pushItemRow(it);
        pushRow([
          g.subtotalLabel, '', '', g.qtySum,
          '', g.materialSum, '', g.laborSum, '', g.expenseSum, g.totalSum, '',
        ], { bold: true, fill: detailGroupSubFill });
      }
      const eqTot = pushRow([
        detailTpl.section_equip_subtotal || '1. 장비대 소계 (합산)', '', '', '',
        '', ds.equipTotal.material, '', ds.equipTotal.labor, '', ds.equipTotal.expense, ds.equipTotal.total, '',
      ], { bold: true, fill: detailSubFill });
      equipSubRow = eqTot.number;
    }

    // 2. 시공비 (자재비 / 노무비 분리, 노무비 맨 마지막)
    if (ds.installMatGroups.length > 0 || ds.installLaborItems.length > 0) {
      pushRow([detailTpl.section_install_title || '2. 시공비 (설치비)', '', '', '', '', '', '', '', '', '', '', ''], { bold: true, fill: detailSectionFill });

      if (ds.installMatGroups.length > 0) {
        for (const g of ds.installMatGroups) {
          pushRow([`▶ ${g.title}`, '', '', '', '', '', '', '', '', '', '', ''], { bold: true });
          for (const it of g.items) pushItemRow(it);
          pushRow([
            g.subtotalLabel, '', '', '',
            '', g.materialSum, '', g.laborSum, '', g.expenseSum, g.totalSum, '',
          ], { bold: true, fill: detailGroupSubFill });
        }
        pushRow([
          detailTpl.section_material_subtotal || '시공 자재비 소계', '', '', '',
          '', ds.installMaterialTotal.material, '', ds.installMaterialTotal.labor, '', ds.installMaterialTotal.expense, ds.installMaterialTotal.total, '',
        ], { bold: true, fill: detailGroupSubFill });
      }

      if (ds.installLaborItems.length > 0) {
        pushRow([`▶ ${detailTpl.section_labor_title || '노무비 및 경비 (에어컨 인건비 · 덕트 인건비 구분)'}`, '', '', '', '', '', '', '', '', '', '', ''], { bold: true });
        const laborGroups = Array.isArray(ds.installLaborGroups) && ds.installLaborGroups.length > 0
          ? ds.installLaborGroups
          : [{ key: 'default', title: '노무비', subtotalLabel: '', items: ds.installLaborItems }];
        for (const g of laborGroups) {
          pushRow([`  ▸ ${g.title}`, '', '', '', '', '', '', '', '', '', '', ''], { bold: true });
          for (const it of g.items) pushItemRow(it);
          if (g.subtotalLabel) {
            pushRow([
              g.subtotalLabel, '', '', g.isDirectLabor ? g.qtySum : '',
              '', g.materialSum, '', g.laborSum, '', g.expenseSum, g.totalSum, '',
            ], { bold: true, fill: detailGroupSubFill });
          }
        }
        pushRow([
          detailTpl.section_labor_subtotal || '노무비 · 경비 소계', '', '', '',
          '', ds.installLaborTotal.material, '', ds.installLaborTotal.labor, '', ds.installLaborTotal.expense, ds.installLaborTotal.total, '',
        ], { bold: true, fill: detailGroupSubFill });
      }

      const instTot = pushRow([
        detailTpl.section_install_subtotal || '2. 시공비(설치비) 소계 (합산)', '', '', '',
        '', ds.installTotal.material, '', ds.installTotal.labor, '', ds.installTotal.expense, ds.installTotal.total, '',
      ], { bold: true, fill: detailSubFill });
      installSubRow = instTot.number;
    }

    pushRow([
      detailTpl.grand_total_label || '[ 총  합  계 ]', '', '', '',
      '', ds.grandTotal.material, '', ds.grandTotal.labor, '', ds.grandTotal.expense, ds.grandTotal.total,
      full.vat_mode === 'excluded' ? '(VAT별도)' : '(VAT포함)',
    ], { bold: true, fill: detailSectionFill });

    // 사용자 내역서 하단 안내문구 추가
    const footerNotes = Array.isArray(detailTpl.footer_notes) ? detailTpl.footer_notes.filter(Boolean) : [];
    if (footerNotes.length > 0) {
      ws.addRow([]);
      for (const note of footerNotes) {
        const nr = ws.addRow([note]);
        ws.mergeCells(nr.number, 1, nr.number, 12);
        ws.getCell(nr.number, 1).font = { name: '맑은 고딕', size: 9.5 };
      }
    }

    return { sheetName: safeSheetName, equipSubRow, installSubRow };
  };

  const hvacRef = addDetailSheet(detailTpl.hvac_sheet_title || '냉난방 내역서', 'hvac');
  const ervRef = addDetailSheet(detailTpl.erv_sheet_title || '전열교환기 내역서', 'erv');
  linkGapjiDetailFormulas(wsGapji, full, { hvac: hvacRef, erv: ervRef });

  const safeName = encodeURIComponent(`${full.estimate_no}_${full.site_name}_${full.version_label}.xlsx`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${safeName}`);
  await wb.xlsx.write(res);
  res.end();
});

export default router;
