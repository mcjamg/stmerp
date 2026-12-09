import express from 'express';
import path from 'node:path';
import multer from 'multer';
import { getDb, UPLOADS_DIR } from '../db.mjs';
import { calcWithholding } from '../calcEngine.mjs';

const router = express.Router();

const receiptUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(UPLOADS_DIR, 'receipts')),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '.jpg');
      cb(null, `rcpt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`);
    },
  }),
});

// ================= 1. 수금 관리 (30/60/10 · 추가공사 · 입금 처리 -> 금전출납부 자동 기표) =================
router.get('/billings', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    conds.push('b.entity_id = ?');
    params.push(Number(req.query.entity_id));
  }
  if (req.query.site_id) {
    conds.push('b.site_id = ?');
    params.push(Number(req.query.site_id));
  }
  if (req.query.status && req.query.status !== 'all') {
    conds.push('b.status = ?');
    params.push(req.query.status);
  }
  const rows = db.prepare(`
    SELECT b.*, s.name as site_name, s.project_name, s.manager_name as site_manager_name, s.subcontractor_name as site_subcontractor_name,
           s.client_name, c.contract_no, e.name as entity_name, e.color_badge,
           (b.total_amount - b.paid_amount) as balance_due,
           (SELECT COUNT(*) FROM tax_invoices t WHERE t.billing_schedule_id = b.id AND t.direction = 'sales') as invoice_issued
    FROM billing_schedules b
    JOIN sites s ON s.id = b.site_id
    JOIN contracts c ON c.id = b.contract_id
    JOIN business_entities e ON e.id = b.entity_id
    WHERE ${conds.join(' AND ')}
    ORDER BY b.status = 'paid' ASC, b.id DESC
  `).all(...params);
  res.json(rows);
});

router.post('/billings/:id/pay', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const bill = db.prepare('SELECT b.*, s.name as site_name, s.client_name FROM billing_schedules b JOIN sites s ON s.id = b.site_id WHERE b.id = ?').get(id);
  if (!bill) return res.status(404).json({ error: '수금 회차를 찾을 수 없습니다.' });

  const b = req.body || {};
  const amount = Math.round(Number(b.amount) || (bill.total_amount - bill.paid_amount));
  if (amount <= 0) return res.status(400).json({ error: '입금액은 0보다 커야 합니다.' });
  const paidDate = b.paid_date || new Date().toISOString().slice(0, 10);

  let accountId = b.bank_account_id ? Number(b.bank_account_id) : null;
  if (!accountId) {
    const defAcc = db.prepare("SELECT id FROM bank_accounts WHERE entity_id = ? AND account_type = 'bank' LIMIT 1").get(bill.entity_id);
    accountId = defAcc?.id || null;
  }

  // 금전출납부 입금 자동 기표
  const supPart = Math.round(amount / 1.1);
  const vatPart = amount - supPart;
  const cb = db.prepare(`
    INSERT INTO cashbook_entries (
      entity_id, bank_account_id, site_id, tx_date, tx_type, account_subject,
      partner_name, description, supply_amount, vat_amount, amount,
      evidence_type, linked_ref_type, linked_ref_id
    ) VALUES (?, ?, ?, ?, 'in', '공사수금', ?, ?, ?, ?, ?, 'tax_invoice', 'billing_payment', ?)
  `).run(
    bill.entity_id, accountId, bill.site_id, paidDate, bill.client_name || '',
    `[수금] ${bill.site_name} - ${bill.round_label}`, supPart, vatPart, amount, id
  );

  db.prepare(`
    INSERT INTO billing_payments (entity_id, billing_schedule_id, paid_date, amount, bank_account_id, payment_method, cashbook_entry_id, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(bill.entity_id, id, paidDate, amount, accountId, b.payment_method || '계좌이체', cb.lastInsertRowid, b.notes || '');

  const newPaid = bill.paid_amount + amount;
  const newStatus = newPaid >= bill.total_amount ? 'paid' : 'partial';
  db.prepare('UPDATE billing_schedules SET paid_amount = ?, status = ? WHERE id = ?').run(newPaid, newStatus, id);

  // 전액 수금 완료 시 현장 상태 확인
  const rem = db.prepare('SELECT COALESCE(SUM(total_amount - paid_amount),0) as r FROM billing_schedules WHERE site_id = ?').get(bill.site_id).r;
  if (rem <= 0) {
    db.prepare("UPDATE sites SET stage = 'completed', updated_at = datetime('now','localtime') WHERE id = ?").run(bill.site_id);
  }

  res.status(201).json(db.prepare('SELECT * FROM billing_schedules WHERE id = ?').get(id));
});

// 수금 회차 금액 수정 / 삭제
router.patch('/billings/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM billing_schedules WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '수금 회차를 찾을 수 없습니다.' });
  const b = req.body || {};
  const totalAmt = b.total_amount !== undefined ? Math.max(0, Math.round(Number(b.total_amount) || 0)) : ex.total_amount;
  const supplyAmt = b.supply_amount !== undefined ? Math.round(Number(b.supply_amount)) : Math.round(totalAmt / 1.1);
  const vatAmt = b.vat_amount !== undefined ? Math.round(Number(b.vat_amount)) : (totalAmt - supplyAmt);
  const paidAmt = b.paid_amount !== undefined ? Math.max(0, Math.round(Number(b.paid_amount) || 0)) : ex.paid_amount;
  const status = paidAmt <= 0 ? 'unpaid' : (paidAmt >= totalAmt ? 'paid' : 'partial');

  db.prepare(`
    UPDATE billing_schedules
    SET round_label = ?, due_condition = ?, supply_amount = ?, vat_amount = ?, total_amount = ?, paid_amount = ?, status = ?, notes = ?
    WHERE id = ?
  `).run(
    b.round_label ?? ex.round_label,
    b.due_condition ?? ex.due_condition,
    supplyAmt, vatAmt, totalAmt, paidAmt, status,
    b.notes ?? ex.notes,
    id
  );
  if (b.paid_amount !== undefined && paidAmt === 0) {
    const pays = db.prepare('SELECT cashbook_entry_id FROM billing_payments WHERE billing_schedule_id = ?').all(id);
    for (const p of pays) {
      if (p.cashbook_entry_id) db.prepare('DELETE FROM cashbook_entries WHERE id = ?').run(p.cashbook_entry_id);
    }
    db.prepare('DELETE FROM billing_payments WHERE billing_schedule_id = ?').run(id);
  }
  res.json(db.prepare('SELECT * FROM billing_schedules WHERE id = ?').get(id));
});

router.delete('/billings/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const pays = db.prepare('SELECT cashbook_entry_id FROM billing_payments WHERE billing_schedule_id = ?').all(id);
  for (const p of pays) {
    if (p.cashbook_entry_id) db.prepare('DELETE FROM cashbook_entries WHERE id = ?').run(p.cashbook_entry_id);
  }
  db.prepare('DELETE FROM billing_payments WHERE billing_schedule_id = ?').run(id);
  db.prepare('DELETE FROM billing_schedules WHERE id = ?').run(id);
  res.json({ ok: true });
});

// ================= 2. 프로젝트별 실행가(시행가) · 수금 · 손익 정산표 =================
router.get('/project-execution', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    conds.push('s.entity_id = ?');
    params.push(Number(req.query.entity_id));
  }
  if (req.query.site_id) {
    conds.push('s.id = ?');
    params.push(Number(req.query.site_id));
  }

  const sites = db.prepare(`
    SELECT s.id, s.entity_id, s.site_code, s.project_name, s.name, s.client_name, s.manager_name as site_manager_name,
           s.subcontractor_name as site_subcontractor_name, s.stage, e.name as entity_name, e.color_badge
    FROM sites s JOIN business_entities e ON e.id = s.entity_id
    WHERE ${conds.join(' AND ')}
    ORDER BY s.id DESC
  `).all(...params);

  const result = sites.map((s) => {
    const con = db.prepare("SELECT COALESCE(SUM(total_supply_amount),0) as supply, COALESCE(SUM(total_contract_amount),0) as total, COALESCE(SUM(extra_supply_amount),0) as extra_supply FROM contracts WHERE site_id = ? AND status != 'cancelled'").get(s.id);
    const bill = db.prepare('SELECT COALESCE(SUM(total_amount),0) as billed, COALESCE(SUM(paid_amount),0) as paid FROM billing_schedules WHERE site_id = ?').get(s.id);
    const costs = db.prepare(`
      SELECT cost_category, COALESCE(SUM(supply_amount),0) as supply, COALESCE(SUM(total_amount),0) as total,
             COALESCE(SUM(CASE WHEN payment_status='paid' THEN total_amount ELSE 0 END),0) as paid_out
      FROM project_costs WHERE site_id = ? GROUP BY cost_category
    `).all(s.id);

    const byCat = { equipment: 0, material: 0, aircon_labor: 0, duct_labor: 0, installation: 0, expense: 0 };
    let totalCostSupply = 0;
    let totalCostTotal = 0;
    let totalPaidOut = 0;
    for (const c of costs) {
      if (byCat[c.cost_category] !== undefined) byCat[c.cost_category] = c.supply;
      totalCostSupply += c.supply;
      totalCostTotal += c.total;
      totalPaidOut += c.paid_out;
    }

    const profitSupply = con.supply - totalCostSupply;
    const profitRate = con.supply > 0 ? Math.round((profitSupply / con.supply) * 1000) / 10 : 0;
    const cashFlowNet = bill.paid - totalPaidOut;
    const receiptCount = db.prepare('SELECT COUNT(*) as c FROM receipt_uploads WHERE site_id = ?').get(s.id).c;

    return {
      ...s,
      contract_supply: con.supply,
      contract_total: con.total,
      extra_supply: con.extra_supply,
      cost_equipment: byCat.equipment,
      cost_installation: byCat.material + byCat.aircon_labor + byCat.duct_labor + byCat.installation,
      cost_material: byCat.material,
      cost_aircon_labor: byCat.aircon_labor,
      cost_duct_labor: byCat.duct_labor,
      cost_installation_other: byCat.installation,
      cost_labor_sub: byCat.aircon_labor + byCat.duct_labor + byCat.installation,
      cost_expense: byCat.expense,
      total_execution_supply: totalCostSupply,
      total_execution_total: totalCostTotal,
      profit_supply: profitSupply,
      profit_rate: profitRate,
      paid_in: bill.paid,
      receivable: bill.billed - bill.paid,
      paid_out: totalPaidOut,
      cash_flow_net: cashFlowNet,
      receipt_count: receiptCount,
    };
  });

  res.json(result);
});

// 실행가 개별 비용 등록 & 목록
router.get('/costs', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    conds.push('pc.entity_id = ?');
    params.push(Number(req.query.entity_id));
  }
  if (req.query.site_id) {
    conds.push('pc.site_id = ?');
    params.push(Number(req.query.site_id));
  }
  const rows = db.prepare(`
    SELECT pc.*, s.name as site_name, s.manager_name as site_manager_name, p.name as partner_name, e.name as entity_name,
           (SELECT file_path FROM receipt_uploads r WHERE r.project_cost_id = pc.id LIMIT 1) as receipt_path
    FROM project_costs pc
    LEFT JOIN sites s ON s.id = pc.site_id
    LEFT JOIN partners p ON p.id = pc.partner_id
    JOIN business_entities e ON e.id = pc.entity_id
    WHERE ${conds.join(' AND ')}
    ORDER BY pc.cost_date DESC, pc.id DESC
  `).all(...params);
  res.json(rows);
});

function splitAmountByVatMode(rawAmount, vatMode = 'excluded', explicitVat, explicitTotal) {
  const amt = Math.round(Number(rawAmount) || 0);
  if (vatMode === 'included') {
    const total = amt;
    const supply = Math.round(total / 1.1);
    const vat = total - supply;
    return { supply, vat, total };
  }
  if (vatMode === 'exempt') {
    return { supply: amt, vat: 0, total: amt };
  }
  const supply = amt;
  const vat = explicitVat !== undefined ? Math.round(Number(explicitVat) || 0) : Math.round(supply * 0.1);
  const total = explicitTotal !== undefined ? Math.round(Number(explicitTotal) || 0) : (supply + vat);
  return { supply, vat, total };
}

router.post('/costs', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.entity_id || !b.description) return res.status(400).json({ error: '사업자와 지출 내역은 필수입니다.' });
  const rawAmt = b.input_amount !== undefined ? b.input_amount : b.supply_amount;
  const { supply, vat, total } = splitAmountByVatMode(rawAmt, b.vat_mode || 'excluded', b.vat_amount, b.total_amount);
  const costDate = b.cost_date || new Date().toISOString().slice(0, 10);
  const payStatus = b.payment_status || 'paid';

  const r = db.prepare(`
    INSERT INTO project_costs (
      entity_id, site_id, cost_category, cost_date, partner_id, vendor_name, description,
      supply_amount, vat_amount, total_amount, evidence_type, vat_deductible,
      payment_status, paid_date, bank_account_id, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    Number(b.entity_id), b.site_id ? Number(b.site_id) : null, b.cost_category || 'expense',
    costDate, b.partner_id ? Number(b.partner_id) : null, b.vendor_name || '', b.description,
    supply, vat, total, b.evidence_type || 'none', b.vat_deductible !== undefined ? (b.vat_deductible ? 1 : 0) : 1,
    payStatus, payStatus === 'paid' ? (b.paid_date || costDate) : '',
    b.bank_account_id ? Number(b.bank_account_id) : null, b.notes || ''
  );
  const costId = Number(r.lastInsertRowid);

  // 지급 완료 시 금전출납부 출금 자동 기표
  if (payStatus === 'paid' && b.sync_cashbook !== false) {
    const subjMap = {
      equipment: '장비매입',
      material: '자재매입',
      aircon_labor: '에어컨 인건비',
      duct_labor: '덕트 인건비',
      installation: '설치외주',
      expense: '현장경비',
      overhead: '본사경비',
    };
    const cb = db.prepare(`
      INSERT INTO cashbook_entries (
        entity_id, bank_account_id, site_id, tx_date, tx_type, account_subject,
        partner_name, description, supply_amount, vat_amount, amount,
        evidence_type, linked_ref_type, linked_ref_id
      ) VALUES (?, ?, ?, ?, 'out', ?, ?, ?, ?, ?, ?, ?, 'project_cost', ?)
    `).run(
      Number(b.entity_id), b.bank_account_id ? Number(b.bank_account_id) : null,
      b.site_id ? Number(b.site_id) : null, b.paid_date || costDate,
      subjMap[b.cost_category] || '현장경비', b.vendor_name || '', b.description,
      supply, vat, total, b.evidence_type || 'none', costId
    );
    db.prepare('UPDATE project_costs SET cashbook_entry_id = ? WHERE id = ?').run(cb.lastInsertRowid, costId);
  }

  res.status(201).json(db.prepare('SELECT * FROM project_costs WHERE id = ?').get(costId));
});

// 실행가(원가) 개별 수정 / 삭제 (연동된 출납부·세금계산서 자동 동기화)
router.patch('/costs/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM project_costs WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '실행가 내역을 찾을 수 없습니다.' });
  const b = req.body || {};
  let supply = ex.supply_amount;
  let vat = ex.vat_amount;
  let total = ex.total_amount;
  if (b.vat_mode && (b.input_amount !== undefined || b.supply_amount !== undefined)) {
    const resAmt = splitAmountByVatMode(b.input_amount !== undefined ? b.input_amount : b.supply_amount, b.vat_mode, b.vat_amount, b.total_amount);
    supply = resAmt.supply;
    vat = resAmt.vat;
    total = resAmt.total;
  } else {
    supply = b.supply_amount !== undefined ? Math.round(Number(b.supply_amount) || 0) : ex.supply_amount;
    vat = b.vat_amount !== undefined
      ? Math.round(Number(b.vat_amount) || 0)
      : (b.supply_amount !== undefined ? (ex.evidence_type === 'withholding' ? 0 : Math.round(supply * 0.1)) : ex.vat_amount);
    total = b.total_amount !== undefined ? Math.round(Number(b.total_amount) || 0) : (supply + vat);
  }
  const nextSiteId = b.site_id !== undefined ? (b.site_id ? Number(b.site_id) : null) : ex.site_id;
  const nextDate = b.cost_date ?? ex.cost_date;
  const nextCat = b.cost_category ?? ex.cost_category;
  const nextVendor = b.vendor_name ?? ex.vendor_name;
  let nextDesc = b.description ?? ex.description;
  if (b.description === undefined && (nextCat === 'aircon_labor' || nextCat === 'duct_labor') && nextCat !== ex.cost_category) {
    const nextLbl = nextCat === 'duct_labor' ? '덕트 인건비' : '에어컨 인건비';
    nextDesc = String(nextDesc || '').replace(/^\[(에어컨 인건비|덕트 인건비)\//, `[${nextLbl}/`);
  }
  const nextEv = b.evidence_type ?? ex.evidence_type;
  const nextStatus = b.payment_status ?? ex.payment_status;

  db.prepare(`
    UPDATE project_costs
    SET site_id = ?, cost_category = ?, cost_date = ?, vendor_name = ?, description = ?,
        supply_amount = ?, vat_amount = ?, total_amount = ?, evidence_type = ?,
        payment_status = ?, paid_date = ?, notes = ?
    WHERE id = ?
  `).run(
    nextSiteId, nextCat, nextDate, nextVendor, nextDesc,
    supply, vat, total, nextEv,
    nextStatus, nextStatus === 'paid' ? (b.paid_date || ex.paid_date || nextDate) : '',
    b.notes ?? ex.notes, id
  );

  if (nextCat === 'aircon_labor' || nextCat === 'duct_labor') {
    db.prepare('UPDATE withholding_records SET labor_category = ? WHERE project_cost_id = ?').run(nextCat, id);
  }

  if (ex.cashbook_entry_id) {
    db.prepare(`
      UPDATE cashbook_entries
      SET site_id = ?, tx_date = ?, partner_name = ?, description = ?, supply_amount = ?, vat_amount = ?, amount = ?, evidence_type = ?
      WHERE id = ?
    `).run(nextSiteId, nextDate, nextVendor, nextDesc, supply, vat, total, nextEv, ex.cashbook_entry_id);
  }
  if (ex.tax_invoice_id) {
    db.prepare(`
      UPDATE tax_invoices
      SET site_id = ?, partner_name = ?, item_name = ?, supply_amount = ?, vat_amount = ?, total_amount = ?, issue_date = ?
      WHERE id = ?
    `).run(nextSiteId, nextVendor || ex.vendor_name, nextDesc, supply, vat, total, nextDate, ex.tax_invoice_id);
  }
  res.json(db.prepare('SELECT * FROM project_costs WHERE id = ?').get(id));
});

router.delete('/costs/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM project_costs WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '실행가 내역을 찾을 수 없습니다.' });
  if (ex.cashbook_entry_id) db.prepare('DELETE FROM cashbook_entries WHERE id = ?').run(ex.cashbook_entry_id);
  if (ex.tax_invoice_id) db.prepare('DELETE FROM tax_invoices WHERE id = ?').run(ex.tax_invoice_id);
  db.prepare('DELETE FROM withholding_records WHERE project_cost_id = ?').run(id);
  db.prepare('DELETE FROM project_costs WHERE id = ?').run(id);
  res.json({ ok: true });
});

// ================= 3. 현장별 영수증 사진 업로드 (-> 실행가 경비 & 출납부 자동 연동) =================
router.get('/receipts', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    conds.push('r.entity_id = ?');
    params.push(Number(req.query.entity_id));
  }
  if (req.query.site_id) {
    conds.push('r.site_id = ?');
    params.push(Number(req.query.site_id));
  }
  const rows = db.prepare(`
    SELECT r.*, s.name as site_name, s.manager_name as site_manager_name, e.name as entity_name, e.color_badge
    FROM receipt_uploads r
    LEFT JOIN sites s ON s.id = r.site_id
    JOIN business_entities e ON e.id = r.entity_id
    WHERE ${conds.join(' AND ')}
    ORDER BY r.receipt_date DESC, r.id DESC
  `).all(...params);
  res.json(rows);
});

router.post('/receipts', receiptUpload.single('file'), (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.entity_id) return res.status(400).json({ error: '사업자(entity_id)를 선택하세요.' });
  if (!req.file) return res.status(400).json({ error: '영수증 사진 파일이 필요합니다.' });

  const amount = Math.round(Number(b.amount) || 0);
  const rDate = b.receipt_date || new Date().toISOString().slice(0, 10);
  const expType = b.expense_type || '기타';
  const vendor = b.vendor_name || '';
  const payMethod = b.payment_method || '법인카드';
  const origName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  const relPath = `/uploads/receipts/${req.file.filename}`;

  const supply = Math.round(amount / 1.1);
  const vat = amount - supply;
  const evType = payMethod.includes('카드') ? 'card' : payMethod.includes('현금영수증') ? 'cash_receipt' : 'simple_receipt';

  // 자동으로 현장 실행가(경비) + 금전출납부 출금 생성
  let costId = null;
  if (amount > 0) {
    const pc = db.prepare(`
      INSERT INTO project_costs (
        entity_id, site_id, cost_category, cost_date, vendor_name, description,
        supply_amount, vat_amount, total_amount, evidence_type, vat_deductible,
        payment_status, paid_date, notes
      ) VALUES (?, ?, 'expense', ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?)
    `).run(
      Number(b.entity_id), b.site_id ? Number(b.site_id) : null, rDate, vendor,
      `[영수증/${expType}] ${vendor || expType}`, supply, vat, amount,
      evType, expType === '식대' ? 1 : 1, rDate, b.notes || ''
    );
    costId = Number(pc.lastInsertRowid);

    const cb = db.prepare(`
      INSERT INTO cashbook_entries (
        entity_id, site_id, tx_date, tx_type, account_subject, partner_name,
        description, supply_amount, vat_amount, amount, evidence_type, linked_ref_type, linked_ref_id
      ) VALUES (?, ?, ?, 'out', '현장경비', ?, ?, ?, ?, ?, 'receipt_photo', 'project_cost', ?)
    `).run(
      Number(b.entity_id), b.site_id ? Number(b.site_id) : null, rDate, vendor,
      `[영수증/${expType}] ${vendor || expType} (${payMethod})`, supply, vat, amount, costId
    );
    db.prepare('UPDATE project_costs SET cashbook_entry_id = ? WHERE id = ?').run(cb.lastInsertRowid, costId);
  }

  const r = db.prepare(`
    INSERT INTO receipt_uploads (
      entity_id, site_id, project_cost_id, receipt_date, expense_type,
      vendor_name, amount, payment_method, file_name, file_path, notes, uploaded_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    Number(b.entity_id), b.site_id ? Number(b.site_id) : null, costId, rDate,
    expType, vendor, amount, payMethod, origName, relPath, b.notes || '', req.user?.name || '관리자'
  );
  res.status(201).json(db.prepare('SELECT * FROM receipt_uploads WHERE id = ?').get(r.lastInsertRowid));
});

// 영수증 금액·내역 수정 / 삭제 (연동 실행가·출납부 동기화)
router.patch('/receipts/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM receipt_uploads WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '영수증을 찾을 수 없습니다.' });
  const b = req.body || {};
  const nextSiteId = b.site_id !== undefined ? (b.site_id ? Number(b.site_id) : null) : ex.site_id;
  const nextDate = b.receipt_date ?? ex.receipt_date;
  const nextType = b.expense_type ?? ex.expense_type;
  const nextVendor = b.vendor_name ?? ex.vendor_name;
  const nextAmount = b.amount !== undefined ? Math.round(Number(b.amount) || 0) : ex.amount;
  const nextMethod = b.payment_method ?? ex.payment_method;
  const nextNotes = b.notes ?? ex.notes;

  db.prepare(`
    UPDATE receipt_uploads
    SET site_id = ?, receipt_date = ?, expense_type = ?, vendor_name = ?, amount = ?, payment_method = ?, notes = ?
    WHERE id = ?
  `).run(nextSiteId, nextDate, nextType, nextVendor, nextAmount, nextMethod, nextNotes, id);

  if (ex.project_cost_id) {
    const supply = Math.round(nextAmount / 1.1);
    const vat = nextAmount - supply;
    const desc = `[영수증/${nextType}] ${nextVendor || nextType}`;
    db.prepare(`
      UPDATE project_costs SET site_id = ?, cost_date = ?, vendor_name = ?, description = ?, supply_amount = ?, vat_amount = ?, total_amount = ?, paid_date = ?
      WHERE id = ?
    `).run(nextSiteId, nextDate, nextVendor, desc, supply, vat, nextAmount, nextDate, ex.project_cost_id);
    const pc = db.prepare('SELECT cashbook_entry_id FROM project_costs WHERE id = ?').get(ex.project_cost_id);
    if (pc?.cashbook_entry_id) {
      db.prepare(`
        UPDATE cashbook_entries SET site_id = ?, tx_date = ?, partner_name = ?, description = ?, supply_amount = ?, vat_amount = ?, amount = ?
        WHERE id = ?
      `).run(nextSiteId, nextDate, nextVendor, `${desc} (${nextMethod})`, supply, vat, nextAmount, pc.cashbook_entry_id);
    }
  }
  res.json(db.prepare('SELECT * FROM receipt_uploads WHERE id = ?').get(id));
});

router.delete('/receipts/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM receipt_uploads WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '영수증을 찾을 수 없습니다.' });
  if (ex.project_cost_id) {
    const pc = db.prepare('SELECT cashbook_entry_id FROM project_costs WHERE id = ?').get(ex.project_cost_id);
    if (pc?.cashbook_entry_id) db.prepare('DELETE FROM cashbook_entries WHERE id = ?').run(pc.cashbook_entry_id);
    db.prepare('DELETE FROM project_costs WHERE id = ?').run(ex.project_cost_id);
  }
  db.prepare('DELETE FROM receipt_uploads WHERE id = ?').run(id);
  res.json({ ok: true });
});

// ================= 4. 세금계산서 매입·매출 관리 =================
router.get('/tax-invoices', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    conds.push('t.entity_id = ?');
    params.push(Number(req.query.entity_id));
  }
  if (req.query.direction && req.query.direction !== 'all') {
    conds.push('t.direction = ?');
    params.push(req.query.direction);
  }
  const rows = db.prepare(`
    SELECT t.*, s.name as site_name, s.manager_name as site_manager_name, e.name as entity_name, e.color_badge
    FROM tax_invoices t
    LEFT JOIN sites s ON s.id = t.site_id
    JOIN business_entities e ON e.id = t.entity_id
    WHERE ${conds.join(' AND ')}
    ORDER BY t.issue_date DESC, t.id DESC
  `).all(...params);
  res.json(rows);
});

// ★ 세금계산서 수취/발행 확인 토글 및 삭제
router.patch('/tax-invoices/:id/confirm', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM tax_invoices WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '세금계산서를 찾을 수 없습니다.' });
  const nextVal = req.body?.is_confirmed !== undefined ? (req.body.is_confirmed ? 1 : 0) : (ex.is_confirmed ? 0 : 1);
  const nowStr = nextVal ? new Date().toISOString().slice(0, 10) : '';
  const byStr = nextVal ? (req.user?.name || '관리자') : '';
  db.prepare('UPDATE tax_invoices SET is_confirmed = ?, confirmed_at = ?, confirmed_by = ? WHERE id = ?').run(nextVal, nowStr, byStr, id);
  if (ex.project_cost_id) {
    db.prepare('UPDATE project_costs SET tax_invoice_confirmed = ?, tax_invoice_confirmed_at = ? WHERE id = ?').run(nextVal, nowStr, ex.project_cost_id);
  }
  res.json(db.prepare('SELECT * FROM tax_invoices WHERE id = ?').get(id));
});

// ★ 세금계산서 금액·내역 수정 (연동 실행가·출납부 자동 동기화)
router.patch('/tax-invoices/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM tax_invoices WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '세금계산서를 찾을 수 없습니다.' });
  const b = req.body || {};

  const nextDir = b.direction ?? ex.direction;
  const nextSiteId = b.site_id !== undefined ? (b.site_id ? Number(b.site_id) : null) : ex.site_id;
  const nextPartner = b.partner_name ?? ex.partner_name;
  const nextBizNo = b.partner_biz_no ?? ex.partner_biz_no;
  const nextDate = b.issue_date ?? ex.issue_date;
  const nextItem = b.item_name ?? ex.item_name;
  const supply = b.supply_amount !== undefined ? Math.round(Number(b.supply_amount) || 0) : ex.supply_amount;
  const vat = b.vat_amount !== undefined
    ? Math.round(Number(b.vat_amount) || 0)
    : (b.supply_amount !== undefined ? Math.round(supply * 0.1) : ex.vat_amount);
  const total = supply + vat;
  const nextCat = b.cost_category ?? ex.cost_category;
  const nextNotes = b.notes ?? ex.notes;

  db.prepare(`
    UPDATE tax_invoices
    SET direction = ?, site_id = ?, partner_name = ?, partner_biz_no = ?, issue_date = ?,
        item_name = ?, supply_amount = ?, vat_amount = ?, total_amount = ?, cost_category = ?, notes = ?
    WHERE id = ?
  `).run(nextDir, nextSiteId, nextPartner, nextBizNo, nextDate, nextItem, supply, vat, total, nextCat, nextNotes, id);

  if (ex.project_cost_id) {
    db.prepare(`
      UPDATE project_costs
      SET site_id = ?, cost_date = ?, vendor_name = ?, description = ?, supply_amount = ?, vat_amount = ?, total_amount = ?, cost_category = COALESCE(NULLIF(?, ''), cost_category)
      WHERE id = ?
    `).run(nextSiteId, nextDate, nextPartner, nextItem || `[매입계산서] ${nextPartner}`, supply, vat, total, nextCat, ex.project_cost_id);
    const pc = db.prepare('SELECT cashbook_entry_id FROM project_costs WHERE id = ?').get(ex.project_cost_id);
    if (pc?.cashbook_entry_id) {
      db.prepare(`
        UPDATE cashbook_entries SET site_id = ?, tx_date = ?, partner_name = ?, description = ?, supply_amount = ?, vat_amount = ?, amount = ?
        WHERE id = ?
      `).run(nextSiteId, nextDate, nextPartner, nextItem || `[매입계산서] ${nextPartner}`, supply, vat, total, pc.cashbook_entry_id);
    }
  }
  res.json(db.prepare('SELECT * FROM tax_invoices WHERE id = ?').get(id));
});

router.delete('/tax-invoices/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM tax_invoices WHERE id = ?').get(id);
  if (ex?.project_cost_id) {
    const pc = db.prepare('SELECT cashbook_entry_id FROM project_costs WHERE id = ?').get(ex.project_cost_id);
    if (pc?.cashbook_entry_id) db.prepare('DELETE FROM cashbook_entries WHERE id = ?').run(pc.cashbook_entry_id);
    db.prepare('DELETE FROM project_costs WHERE id = ?').run(ex.project_cost_id);
  }
  db.prepare('DELETE FROM tax_invoices WHERE id = ?').run(id);
  res.json({ ok: true });
});

router.patch('/costs/:id/tax-confirm', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM project_costs WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '지출 내역을 찾을 수 없습니다.' });
  const nextVal = req.body?.tax_invoice_confirmed !== undefined ? (req.body.tax_invoice_confirmed ? 1 : 0) : (ex.tax_invoice_confirmed ? 0 : 1);
  const nowStr = nextVal ? new Date().toISOString().slice(0, 10) : '';
  db.prepare('UPDATE project_costs SET tax_invoice_confirmed = ?, tax_invoice_confirmed_at = ? WHERE id = ?').run(nextVal, nowStr, id);
  if (ex.tax_invoice_id) {
    db.prepare('UPDATE tax_invoices SET is_confirmed = ?, confirmed_at = ?, confirmed_by = ? WHERE id = ?').run(nextVal, nowStr, nextVal ? (req.user?.name || '관리자') : '', ex.tax_invoice_id);
  }
  res.json(db.prepare('SELECT * FROM project_costs WHERE id = ?').get(id));
});

// ★ 현장별 입출금(수금·지출) 통합 원장 API
router.get('/site-ledger', (req, res) => {
  const db = getDb();
  const condSite = [];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    condSite.push('s.entity_id = ?');
    params.push(Number(req.query.entity_id));
  }
  if (req.query.site_id && req.query.site_id !== 'all') {
    condSite.push('s.id = ?');
    params.push(Number(req.query.site_id));
  }
  const whereSql = condSite.length ? `WHERE ${condSite.join(' AND ')}` : '';
  const sites = db.prepare(`
    SELECT s.id, s.entity_id, s.name, s.project_name, s.manager_name, s.client_name, e.name as entity_name
    FROM sites s JOIN business_entities e ON e.id = s.entity_id
    ${whereSql}
    ORDER BY s.id DESC
  `).all(...params);

  const siteIds = sites.map((s) => s.id);
  if (siteIds.length === 0) {
    return res.json({ entries: [], summary: { total_in: 0, total_out: 0, net: 0 } });
  }
  const ph = siteIds.map(() => '?').join(',');

  // 1) 수금 입금 내역
  const inRows = db.prepare(`
    SELECT bp.id as ref_id, bp.paid_date as tx_date, 'in' as tx_type, '공사수금' as category,
           s.id as site_id, s.name as site_name, s.manager_name as site_manager_name,
           s.client_name as partner_name, bs.round_label as description,
           bp.amount, bp.payment_method as method, 1 as tax_confirmed, bp.notes
    FROM billing_payments bp
    JOIN billing_schedules bs ON bs.id = bp.billing_schedule_id
    JOIN sites s ON s.id = bs.site_id
    WHERE bs.site_id IN (${ph})
  `).all(...siteIds);

  // 2) 현장 실행가/지출 내역
  const outCostRows = db.prepare(`
    SELECT pc.id as ref_id, COALESCE(NULLIF(pc.paid_date,''), pc.cost_date) as tx_date, 'out' as tx_type,
           pc.cost_category as category, s.id as site_id, s.name as site_name, s.manager_name as site_manager_name,
           pc.vendor_name as partner_name, pc.description,
           pc.total_amount as amount, pc.evidence_type as method,
           pc.tax_invoice_confirmed as tax_confirmed, pc.notes, pc.id as cost_id
    FROM project_costs pc
    JOIN sites s ON s.id = pc.site_id
    WHERE pc.site_id IN (${ph})
  `).all(...siteIds);

  // 3) 금전출납부 수동 입력(현장 귀속, linked_ref_type='manual')
  const manualCb = db.prepare(`
    SELECT c.id as ref_id, c.id as cashbook_id, c.tx_date, c.tx_type, c.account_subject as category,
           s.id as site_id, s.name as site_name, s.manager_name as site_manager_name,
           c.partner_name, c.description, c.amount, c.evidence_type as method,
           CASE WHEN c.evidence_type='tax_invoice' THEN 1 ELSE 0 END as tax_confirmed, c.notes
    FROM cashbook_entries c
    JOIN sites s ON s.id = c.site_id
    WHERE c.site_id IN (${ph}) AND c.linked_ref_type = 'manual'
  `).all(...siteIds);

  const merged = [...inRows, ...outCostRows, ...manualCb].sort((a, b) => (a.tx_date || '').localeCompare(b.tx_date || ''));
  let running = 0;
  let totalIn = 0;
  let totalOut = 0;
  const entries = merged.map((r, idx) => {
    if (r.tx_type === 'in') { running += r.amount; totalIn += r.amount; }
    else { running -= r.amount; totalOut += r.amount; }
    return { ...r, row_key: `${r.tx_type}_${r.ref_id}_${idx}`, running_balance: running };
  });

  res.json({
    entries: entries.reverse(),
    summary: { total_in: totalIn, total_out: totalOut, net: totalIn - totalOut },
  });
});

router.post('/tax-invoices', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.entity_id || !b.direction || !b.partner_name) {
    return res.status(400).json({ error: '사업자, 구분(매출/매입), 거래처명은 필수입니다.' });
  }
  const rawInvAmt = b.input_amount !== undefined ? b.input_amount : b.supply_amount;
  const { supply, vat, total } = splitAmountByVatMode(rawInvAmt, b.vat_mode || 'excluded', b.vat_amount);
  const issueDate = b.issue_date || new Date().toISOString().slice(0, 10);

  let projectCostId = b.project_cost_id || null;
  // 매입 세금계산서가 현장 귀속이면 실행가 원장에 자동 등록!
  if (b.direction === 'purchase' && !projectCostId && b.auto_add_cost !== false) {
    const pc = db.prepare(`
      INSERT INTO project_costs (
        entity_id, site_id, cost_category, cost_date, partner_id, vendor_name, description,
        supply_amount, vat_amount, total_amount, evidence_type, vat_deductible, payment_status, paid_date
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'tax_invoice', 1, ?, ?)
    `).run(
      Number(b.entity_id), b.site_id ? Number(b.site_id) : null, b.cost_category || 'equipment',
      issueDate, b.partner_id ? Number(b.partner_id) : null, b.partner_name,
      b.item_name || `[매입계산서] ${b.partner_name}`, supply, vat, total,
      b.status === 'settled' ? 'paid' : 'unpaid', b.status === 'settled' ? issueDate : ''
    );
    projectCostId = Number(pc.lastInsertRowid);
  }

  const r = db.prepare(`
    INSERT INTO tax_invoices (
      entity_id, direction, site_id, billing_schedule_id, project_cost_id,
      partner_id, partner_name, partner_biz_no, issue_date, item_name,
      supply_amount, vat_amount, total_amount, purpose_type, cost_category,
      status, nts_approval_no, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    Number(b.entity_id), b.direction, b.site_id ? Number(b.site_id) : null,
    b.billing_schedule_id ? Number(b.billing_schedule_id) : null, projectCostId,
    b.partner_id ? Number(b.partner_id) : null, b.partner_name, b.partner_biz_no || '',
    issueDate, b.item_name || '', supply, vat, total, b.purpose_type || '청구',
    b.cost_category || '', b.status || 'issued', b.nts_approval_no || '', b.notes || ''
  );
  if (projectCostId) {
    db.prepare('UPDATE project_costs SET tax_invoice_id = ? WHERE id = ?').run(r.lastInsertRowid, projectCostId);
  }
  res.status(201).json(db.prepare('SELECT * FROM tax_invoices WHERE id = ?').get(r.lastInsertRowid));
});

// ================= 5. 원천징수 (3.3% 사업소득 / 일용근로소득 일 15만원 공제) =================
router.get('/withholdings', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    conds.push('w.entity_id = ?');
    params.push(Number(req.query.entity_id));
  }
  res.json(db.prepare(`
    SELECT w.*, s.name as site_name, e.name as entity_name
    FROM withholding_records w
    LEFT JOIN sites s ON s.id = w.site_id
    JOIN business_entities e ON e.id = w.entity_id
    WHERE ${conds.join(' AND ')}
    ORDER BY w.pay_date DESC, w.id DESC
  `).all(...params));
});

router.post('/withholdings', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.entity_id || !b.worker_name || !b.gross_amount) {
    return res.status(400).json({ error: '사업자, 성명, 지급 총액은 필수입니다.' });
  }
  const calc = calcWithholding(b.worker_type || 'freelancer_33', b.gross_amount);
  const workDate = b.work_date || new Date().toISOString().slice(0, 10);
  const payDate = b.pay_date || workDate;
  const laborCat = b.labor_category === 'duct_labor' || b.labor_category === '덕트 인건비' ? 'duct_labor' : 'aircon_labor';
  const laborLabel = laborCat === 'duct_labor' ? '덕트 인건비' : '에어컨 인건비';

  // 현장 실행가(에어컨/덕트 인건비) 자동 등록
  const pc = db.prepare(`
    INSERT INTO project_costs (
      entity_id, site_id, cost_category, cost_date, vendor_name, description,
      supply_amount, vat_amount, total_amount, evidence_type, vat_deductible, payment_status, paid_date
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'withholding', 0, ?, ?)
  `).run(
    Number(b.entity_id), b.site_id ? Number(b.site_id) : null, laborCat, workDate, b.worker_name,
    `[${laborLabel}/${b.worker_type === 'daily_worker' ? '일용노무' : '프리랜서 3.3%'}] ${b.worker_name}`,
    calc.gross_amount, calc.gross_amount, b.is_paid ? 'paid' : 'unpaid', b.is_paid ? payDate : ''
  );

  const r = db.prepare(`
    INSERT INTO withholding_records (
      entity_id, site_id, project_cost_id, labor_category, worker_type, worker_name, id_masked,
      work_date, pay_date, gross_amount, income_tax, local_tax, total_tax, net_pay, is_paid, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    Number(b.entity_id), b.site_id ? Number(b.site_id) : null, pc.lastInsertRowid,
    laborCat, b.worker_type || 'freelancer_33', b.worker_name, b.id_masked || '',
    workDate, payDate, calc.gross_amount, calc.income_tax, calc.local_tax, calc.total_tax, calc.net_pay,
    b.is_paid ? 1 : 0, b.notes || ''
  );
  res.status(201).json(db.prepare('SELECT * FROM withholding_records WHERE id = ?').get(r.lastInsertRowid));
});

// 원천징수 금액·유형 수정 / 삭제 (원천세 자동 재계산 + 연동 실행가 동기화)
router.patch('/withholdings/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM withholding_records WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '원천징수 내역을 찾을 수 없습니다.' });
  const b = req.body || {};

  const nextLabCat = b.labor_category !== undefined
    ? (b.labor_category === 'duct_labor' || b.labor_category === '덕트 인건비' ? 'duct_labor' : 'aircon_labor')
    : (ex.labor_category || 'aircon_labor');
  const nextLabLabel = nextLabCat === 'duct_labor' ? '덕트 인건비' : '에어컨 인건비';
  const nextType = b.worker_type ?? ex.worker_type;
  const nextName = b.worker_name ?? ex.worker_name;
  const nextSiteId = b.site_id !== undefined ? (b.site_id ? Number(b.site_id) : null) : ex.site_id;
  const nextWorkDate = b.work_date ?? ex.work_date;
  const nextPayDate = b.pay_date ?? (b.work_date ?? ex.pay_date);
  const nextGross = b.gross_amount !== undefined ? Math.round(Number(b.gross_amount) || 0) : ex.gross_amount;
  const calc = calcWithholding(nextType, nextGross);

  db.prepare(`
    UPDATE withholding_records
    SET site_id = ?, labor_category = ?, worker_type = ?, worker_name = ?, work_date = ?, pay_date = ?,
        gross_amount = ?, income_tax = ?, local_tax = ?, total_tax = ?, net_pay = ?, notes = ?
    WHERE id = ?
  `).run(
    nextSiteId, nextLabCat, nextType, nextName, nextWorkDate, nextPayDate,
    calc.gross_amount, calc.income_tax, calc.local_tax, calc.total_tax, calc.net_pay,
    b.notes ?? ex.notes, id
  );

  if (ex.project_cost_id) {
    db.prepare(`
      UPDATE project_costs
      SET site_id = ?, cost_category = ?, cost_date = ?, vendor_name = ?, description = ?, supply_amount = ?, total_amount = ?
      WHERE id = ?
    `).run(
      nextSiteId, nextLabCat, nextWorkDate, nextName,
      `[${nextLabLabel}/${nextType === 'daily_worker' ? '일용노무' : '프리랜서 3.3%'}] ${nextName}`,
      calc.gross_amount, calc.gross_amount, ex.project_cost_id
    );
  }
  res.json(db.prepare('SELECT * FROM withholding_records WHERE id = ?').get(id));
});

router.delete('/withholdings/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM withholding_records WHERE id = ?').get(id);
  if (ex?.project_cost_id) {
    const pc = db.prepare('SELECT cashbook_entry_id FROM project_costs WHERE id = ?').get(ex.project_cost_id);
    if (pc?.cashbook_entry_id) db.prepare('DELETE FROM cashbook_entries WHERE id = ?').run(pc.cashbook_entry_id);
    db.prepare('DELETE FROM project_costs WHERE id = ?').run(ex.project_cost_id);
  }
  db.prepare('DELETE FROM withholding_records WHERE id = ?').run(id);
  res.json({ ok: true });
});

// ================= 6. 예상 부가가치세(VAT) 요약 (사업자별 법인 분기 / 개인 반기) =================
router.get('/vat-summary', (req, res) => {
  const db = getDb();
  const entityId = req.query.entity_id && req.query.entity_id !== 'all' ? Number(req.query.entity_id) : null;
  const year = req.query.year || String(new Date().getFullYear());
  const entities = entityId
    ? db.prepare('SELECT * FROM business_entities WHERE id = ?').all(entityId)
    : db.prepare('SELECT * FROM business_entities WHERE is_active = 1 ORDER BY id').all();

  const summaries = entities.map((ent) => {
    const periods = ent.vat_cycle === 'quarterly'
      ? [
          { label: `${year}년 1기 예정 (1~3월 · 신고 4월)`, from: `${year}-01-01`, to: `${year}-03-31` },
          { label: `${year}년 1기 확정 (4~6월 · 신고 7월)`, from: `${year}-04-01`, to: `${year}-06-30` },
          { label: `${year}년 2기 예정 (7~9월 · 신고 10월)`, from: `${year}-07-01`, to: `${year}-09-30` },
          { label: `${year}년 2기 확정 (10~12월 · 신고 익년1월)`, from: `${year}-10-01`, to: `${year}-12-31` },
        ]
      : [
          { label: `${year}년 1기 확정 (1~6월 · 신고 7월)`, from: `${year}-01-01`, to: `${year}-06-30` },
          { label: `${year}년 2기 확정 (7~12월 · 신고 익년1월)`, from: `${year}-07-01`, to: `${year}-12-31` },
        ];

    const breakdown = periods.map((p) => {
      const sales = db.prepare(`
        SELECT COALESCE(SUM(supply_amount),0) as supply, COALESCE(SUM(vat_amount),0) as vat
        FROM tax_invoices WHERE entity_id = ? AND direction = 'sales' AND issue_date BETWEEN ? AND ?
      `).get(ent.id, p.from, p.to);
      const purchInv = db.prepare(`
        SELECT COALESCE(SUM(supply_amount),0) as supply, COALESCE(SUM(vat_amount),0) as vat
        FROM tax_invoices WHERE entity_id = ? AND direction = 'purchase' AND issue_date BETWEEN ? AND ?
      `).get(ent.id, p.from, p.to);
      const purchCard = db.prepare(`
        SELECT COALESCE(SUM(supply_amount),0) as supply, COALESCE(SUM(vat_amount),0) as vat
        FROM project_costs
        WHERE entity_id = ? AND evidence_type IN ('card','cash_receipt') AND vat_deductible = 1
          AND tax_invoice_id IS NULL AND cost_date BETWEEN ? AND ?
      `).get(ent.id, p.from, p.to);
      const totalPurchVat = purchInv.vat + purchCard.vat;
      return {
        ...p,
        sales_supply: sales.supply,
        sales_vat: sales.vat,
        purchase_supply: purchInv.supply + purchCard.supply,
        purchase_vat: totalPurchVat,
        estimated_vat_due: sales.vat - totalPurchVat,
      };
    });

    const missingEvidence = db.prepare("SELECT COUNT(*) as cnt, COALESCE(SUM(amount),0) as total FROM cashbook_entries WHERE entity_id = ? AND tx_type='out' AND evidence_type='none'").get(ent.id);
    const whTotal = db.prepare('SELECT COALESCE(SUM(total_tax),0) as tax FROM withholding_records WHERE entity_id = ? AND substr(pay_date,1,4) = ?').get(ent.id, year).tax;

    return {
      entity_id: ent.id,
      entity_name: ent.name,
      entity_type: ent.entity_type,
      vat_cycle: ent.vat_cycle,
      color_badge: ent.color_badge,
      periods: breakdown,
      missing_evidence: missingEvidence,
      withholding_tax_year: whTotal,
    };
  });

  res.json(summaries);
});

// ================= 7. 계좌 & 금전출납부 (+ 세무사 전달용 엑셀 내보내기) =================
router.get('/accounts', (req, res) => {
  const db = getDb();
  const cond = req.query.entity_id && req.query.entity_id !== 'all' ? 'WHERE a.entity_id = ?' : '';
  const params = cond ? [Number(req.query.entity_id)] : [];
  const rows = db.prepare(`
    SELECT a.*, e.name as entity_name,
      (a.initial_balance + COALESCE((SELECT SUM(CASE WHEN c.tx_type='in' THEN c.amount ELSE -c.amount END) FROM cashbook_entries c WHERE c.bank_account_id = a.id), 0)) as current_balance
    FROM bank_accounts a
    JOIN business_entities e ON e.id = a.entity_id
    ${cond}
    ORDER BY a.entity_id, a.id
  `).all(...params);
  res.json(rows);
});

router.post('/accounts', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.entity_id || !b.name) return res.status(400).json({ error: '사업자와 계좌/카드명은 필수입니다.' });
  const r = db.prepare('INSERT INTO bank_accounts (entity_id, account_type, name, bank_name, account_no, initial_balance) VALUES (?, ?, ?, ?, ?, ?)')
    .run(Number(b.entity_id), b.account_type || 'bank', b.name, b.bank_name || '', b.account_no || '', Math.round(Number(b.initial_balance) || 0));
  res.status(201).json(db.prepare('SELECT * FROM bank_accounts WHERE id = ?').get(r.lastInsertRowid));
});

router.get('/cashbook', (req, res) => {
  const db = getDb();
  const conds = ['1=1'];
  const params = [];
  if (req.query.entity_id && req.query.entity_id !== 'all') {
    conds.push('c.entity_id = ?');
    params.push(Number(req.query.entity_id));
  }
  if (req.query.bank_account_id && req.query.bank_account_id !== 'all') {
    conds.push('c.bank_account_id = ?');
    params.push(Number(req.query.bank_account_id));
  }
  if (req.query.month) {
    conds.push('substr(c.tx_date,1,7) = ?');
    params.push(req.query.month);
  }
  if (req.query.missing_only === '1') {
    conds.push("c.tx_type = 'out' AND c.evidence_type = 'none'");
  }

  const rows = db.prepare(`
    SELECT c.*, s.name as site_name, s.manager_name as site_manager_name, a.name as account_name, e.name as entity_name, e.color_badge
    FROM cashbook_entries c
    LEFT JOIN sites s ON s.id = c.site_id
    LEFT JOIN bank_accounts a ON a.id = c.bank_account_id
    JOIN business_entities e ON e.id = c.entity_id
    WHERE ${conds.join(' AND ')}
    ORDER BY c.tx_date ASC, c.id ASC
  `).all(...params);

  let running = 0;
  let totalIn = 0;
  let totalOut = 0;
  const enriched = rows.map((r) => {
    if (r.tx_type === 'in') { running += r.amount; totalIn += r.amount; }
    else { running -= r.amount; totalOut += r.amount; }
    return { ...r, running_balance: running };
  });

  res.json({ entries: enriched.reverse(), summary: { total_in: totalIn, total_out: totalOut, net: totalIn - totalOut } });
});

router.post('/cashbook', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (!b.entity_id || !b.description || !b.amount) return res.status(400).json({ error: '사업자, 적요, 금액은 필수입니다.' });
  const amount = Math.round(Number(b.amount));
  const supply = b.supply_amount !== undefined ? Math.round(Number(b.supply_amount)) : Math.round(amount / 1.1);
  const vat = b.vat_amount !== undefined ? Math.round(Number(b.vat_amount)) : (amount - supply);

  const r = db.prepare(`
    INSERT INTO cashbook_entries (
      entity_id, bank_account_id, site_id, tx_date, tx_type, account_subject,
      partner_name, description, supply_amount, vat_amount, amount, evidence_type, linked_ref_type, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?)
  `).run(
    Number(b.entity_id), b.bank_account_id ? Number(b.bank_account_id) : null,
    b.site_id ? Number(b.site_id) : null, b.tx_date || new Date().toISOString().slice(0, 10),
    b.tx_type === 'in' ? 'in' : 'out', b.account_subject || '기타', b.partner_name || '',
    b.description, supply, vat, amount, b.evidence_type || 'none', b.notes || ''
  );
  res.status(201).json(db.prepare('SELECT * FROM cashbook_entries WHERE id = ?').get(r.lastInsertRowid));
});

// 금전출납부 금액·내역 수정 / 삭제
router.patch('/cashbook/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const ex = db.prepare('SELECT * FROM cashbook_entries WHERE id = ?').get(id);
  if (!ex) return res.status(404).json({ error: '출납 내역을 찾을 수 없습니다.' });
  const b = req.body || {};

  const amount = b.amount !== undefined ? Math.round(Number(b.amount) || 0) : ex.amount;
  const supply = b.supply_amount !== undefined ? Math.round(Number(b.supply_amount)) : (b.amount !== undefined ? Math.round(amount / 1.1) : ex.supply_amount);
  const vat = b.vat_amount !== undefined ? Math.round(Number(b.vat_amount)) : (b.amount !== undefined ? (amount - supply) : ex.vat_amount);

  db.prepare(`
    UPDATE cashbook_entries
    SET bank_account_id = ?, site_id = ?, tx_date = ?, tx_type = ?, account_subject = ?,
        partner_name = ?, description = ?, supply_amount = ?, vat_amount = ?, amount = ?, evidence_type = ?, notes = ?
    WHERE id = ?
  `).run(
    b.bank_account_id !== undefined ? (b.bank_account_id ? Number(b.bank_account_id) : null) : ex.bank_account_id,
    b.site_id !== undefined ? (b.site_id ? Number(b.site_id) : null) : ex.site_id,
    b.tx_date ?? ex.tx_date,
    b.tx_type ? (b.tx_type === 'in' ? 'in' : 'out') : ex.tx_type,
    b.account_subject ?? ex.account_subject,
    b.partner_name ?? ex.partner_name,
    b.description ?? ex.description,
    supply, vat, amount,
    b.evidence_type ?? ex.evidence_type,
    b.notes ?? ex.notes,
    id
  );
  res.json(db.prepare('SELECT * FROM cashbook_entries WHERE id = ?').get(id));
});

router.delete('/cashbook/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  db.prepare('UPDATE project_costs SET cashbook_entry_id = NULL WHERE cashbook_entry_id = ?').run(id);
  db.prepare('DELETE FROM cashbook_entries WHERE id = ?').run(id);
  res.json({ ok: true });
});

// 세무사 전달용 엑셀 내보내기 (사업자별 분리 출력: 금전출납부 + 매입/매출 세금계산서 + 원천징수)
router.get('/export/tax-accountant.xlsx', async (req, res) => {
  const db = getDb();
  const entityId = req.query.entity_id && req.query.entity_id !== 'all' ? Number(req.query.entity_id) : null;
  const ent = entityId ? db.prepare('SELECT * FROM business_entities WHERE id = ?').get(entityId) : { name: '전체사업자' };
  const where = entityId ? 'WHERE entity_id = ?' : '';
  const p = entityId ? [entityId] : [];

  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws1 = wb.addWorksheet('금전출납부');
  ws1.addRow(['일자', '구분', '계정과목', '거래처', '적요', '공급가액', '부가세', '금액', '증빙유형']);
  for (const r of db.prepare(`SELECT * FROM cashbook_entries ${where} ORDER BY tx_date, id`).all(...p)) {
    ws1.addRow([r.tx_date, r.tx_type === 'in' ? '입금' : '출금', r.account_subject, r.partner_name, r.description, r.supply_amount, r.vat_amount, r.amount, r.evidence_type]);
  }

  const ws2 = wb.addWorksheet('세금계산서_매입매출');
  ws2.addRow(['일자', '구분', '거래처', '사업자번호', '품목', '공급가액', '부가세', '합계', '청구/영수', '상태']);
  for (const r of db.prepare(`SELECT * FROM tax_invoices ${where} ORDER BY issue_date, id`).all(...p)) {
    ws2.addRow([r.issue_date, r.direction === 'sales' ? '매출' : '매입', r.partner_name, r.partner_biz_no, r.item_name, r.supply_amount, r.vat_amount, r.total_amount, r.purpose_type, r.status]);
  }

  const ws3 = wb.addWorksheet('원천징수_3.3_일용직');
  ws3.addRow(['지급일', '인건비구분', '유형', '성명', '지급총액', '소득세', '지방소득세', '공제합계', '실지급액']);
  for (const r of db.prepare(`SELECT * FROM withholding_records ${where} ORDER BY pay_date, id`).all(...p)) {
    ws3.addRow([
      r.pay_date,
      r.labor_category === 'duct_labor' ? '덕트 인건비' : '에어컨 인건비',
      r.worker_type === 'daily_worker' ? '일용직' : '프리랜서 3.3%',
      r.worker_name, r.gross_amount, r.income_tax, r.local_tax, r.total_tax, r.net_pay,
    ]);
  }

  const fname = encodeURIComponent(`세무사전달_${ent.name}_${new Date().toISOString().slice(0, 10)}.xlsx`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${fname}`);
  await wb.xlsx.write(res);
  res.end();
});

export default router;
