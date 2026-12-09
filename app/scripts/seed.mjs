import crypto from 'node:crypto';
import { getDb } from '../server/db.mjs';
import { calcMaterialUnitPrice } from '../server/calcEngine.mjs';
import { LG_2026_11_EQUIPMENT } from './seedData.mjs';
import { EXCEL_EQUIPMENT_ITEMS, EXCEL_MATERIALS, EXCEL_LABOR_RATES } from './excelMasterData.mjs';

export const DEFAULT_ADMIN_PERMS = {
  site_write: true,
  site_delete: true,
  master_edit: true,
  estimate_write: true,
  estimate_confirm: true,
  estimate_unlock: true,
  estimate_delete: true,
  cost_view: true,
  contract_write: true,
  contract_amount_edit: true,
  contract_delete: true,
  partner_write: true,
  partner_delete: true,
  schedule_write: true,
  finance_view: true,
  finance_write: true,
  claim_write: true,
  settings_manage: true,
};

export const DEFAULT_STAFF_PERMS = {
  site_write: true,
  site_delete: false,
  master_edit: false,
  estimate_write: true,
  estimate_confirm: false,
  estimate_unlock: false,
  estimate_delete: false,
  cost_view: false,
  contract_write: true,
  contract_amount_edit: false,
  contract_delete: false,
  partner_write: true,
  partner_delete: false,
  schedule_write: true,
  finance_view: false,
  finance_write: false,
  claim_write: true,
  settings_manage: false,
};

export function hashPassword(password, fixedSalt = null) {
  const salt = fixedSalt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, key] = stored.split(':');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(hash, 'hex'));
}

export function syncExcelMasterData(db = getDb(), { replaceMaterials = false } = {}) {
  // 1) 엑셀 견적서 기준 장비 단가표 버전 등록 (기본 활성)
  let excelVer = db.prepare("SELECT id FROM equipment_price_versions WHERE version_name = '견적서 기준 (LG 엑셀 원본)'").get();
  if (!excelVer) {
    db.prepare('UPDATE equipment_price_versions SET is_current = 0').run();
    const r = db.prepare(`
      INSERT INTO equipment_price_versions (version_name, effective_date, notes, is_current)
      VALUES ('견적서 기준 (LG 엑셀 원본)', '2026-11-01', '사용자 원본 견적서.xlsx 장비 단가·분류 기준', 1)
    `).run();
    excelVer = { id: Number(r.lastInsertRowid) };
    const insEq = db.prepare(`
      INSERT INTO equipment_items (
        version_id, manufacturer, work_type, dc_group, sub_category, item_name,
        model_code, capacity_spec, unit, list_price, vat_included, cost_dc_rate,
        linked_panel_code, linked_panel_price, pipe_spec, sort_order
      ) VALUES (?, 'LG', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
    `);
    EXCEL_EQUIPMENT_ITEMS.forEach((eq, idx) => {
      const costDc = eq.dc_group === 'option' || eq.dc_group === 'accessory' ? 0.85 : 0.54;
      insEq.run(
        excelVer.id, eq.work_type, eq.dc_group, eq.sub_category, eq.item_name,
        eq.model_code, eq.capacity_spec || '', eq.unit || '대', eq.list_price,
        costDc, eq.linked_panel_code || '', eq.linked_panel_price || 0, eq.pipe_spec || '', idx + 1
      );
    });
  }

  // 2) 2026-11 LG 출하가격표 버전도 보조 버전으로 보존
  let lgVer = db.prepare("SELECT id FROM equipment_price_versions WHERE version_name = '2026년 11월 기준 (LG)'").get();
  if (!lgVer) {
    const r = db.prepare(`
      INSERT INTO equipment_price_versions (version_name, effective_date, notes, is_current)
      VALUES ('2026년 11월 기준 (LG)', '2026-11-01', '디지털국제공조(주)&국제건일(주) 2026-11 출하가격표 기반 (부가세 포함 출하가)', 0)
    `).run();
    lgVer = { id: Number(r.lastInsertRowid) };
    const insEq = db.prepare(`
      INSERT INTO equipment_items (
        version_id, manufacturer, work_type, dc_group, sub_category, item_name,
        model_code, capacity_spec, unit, list_price, vat_included, cost_dc_rate,
        linked_panel_code, linked_panel_price, pipe_spec, sort_order
      ) VALUES (?, 'LG', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
    `);
    LG_2026_11_EQUIPMENT.forEach((eq, idx) => {
      const costDc = eq.dc_group === 'option' || eq.dc_group === 'accessory' ? 0.85 : 0.54;
      insEq.run(
        lgVer.id, eq.work_type, eq.dc_group, eq.sub_category, eq.item_name,
        eq.model_code, eq.capacity_spec || '', eq.unit || '대', eq.list_price,
        costDc, eq.linked_panel_code || '', eq.linked_panel_price || 0, eq.pipe_spec || '', idx + 1
      );
    });
  }

  // 3) 설치 자재 마스터 -> 엑셀 견적서 단가로 정리
  const matCount = db.prepare('SELECT COUNT(*) as cnt FROM material_items').get().cnt;
  if (matCount === 0 || replaceMaterials) {
    if (replaceMaterials) {
      db.prepare('DELETE FROM material_price_logs').run();
      db.prepare('DELETE FROM material_items').run();
    }
    const matSupplier = db.prepare("SELECT id FROM partners WHERE partner_type='material_supplier' LIMIT 1").get();
    const insMat = db.prepare(`
      INSERT INTO material_items (
        work_type, category, name, spec, purchase_unit, purchase_price,
        conversion_qty, quote_unit, adjust_factor, round_digits, quote_unit_price,
        primary_supplier_id, auto_pipe_key, notes, sort_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1.0, ?, ?, ?, ?, ?, ?)
    `);
    EXCEL_MATERIALS.forEach((m, idx) => {
      const rd = m.round_digits ?? -2;
      const qPrice = calcMaterialUnitPrice(m.purchase_price, m.conversion_qty, 1.0, rd);
      insMat.run(
        m.work_type, m.category, m.name, m.spec, m.purchase_unit, m.purchase_price,
        m.conversion_qty, m.quote_unit, rd, qPrice, matSupplier?.id || null,
        m.auto_pipe_key || '', m.notes || '', idx + 1
      );
    });
  }

  // 4) 노무비 마스터 -> 엑셀 견적서 기준
  const labCount = db.prepare('SELECT COUNT(*) as cnt FROM labor_rates').get().cnt;
  if (labCount === 0 || replaceMaterials) {
    if (replaceMaterials) db.prepare('DELETE FROM labor_rates').run();
    const insLab = db.prepare(`
      INSERT INTO labor_rates (work_type, labor_category, role_name, unit, daily_rate, cost_rate, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    EXCEL_LABOR_RATES.forEach((l, idx) => {
      const labCat = l.labor_category || (l.work_type === 'erv' ? '덕트 인건비' : '에어컨 인건비');
      insLab.run(l.work_type, labCat, l.role_name, l.unit, l.daily_rate, l.cost_rate, idx + 1);
    });
  }
}

export function seedDatabase(db = getDb(), { includeDefaultEntities = true } = {}) {
  const entityCount = db.prepare('SELECT COUNT(*) as cnt FROM business_entities').get().cnt;
  if (entityCount === 0 && includeDefaultEntities) {
    const insertEnt = db.prepare(`
      INSERT INTO business_entities (
        name, entity_type, biz_no, ceo_name, address, phone, email,
        manager_name, manager_phone, doc_prefix, color_badge, vat_cycle
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const e1 = insertEnt.run(
      '뉴에어월드(주) [법인]', 'corporation', '123-81-00001', '이경철',
      '경기도 화성시 동탄대로 637 제지1층 제비 103호 (영천동, 삼성어반타워)',
      '031-000-0001', 'us.01@daum.net', '장민철 전무', '010-2081-3424',
      'CORP', '#2563eb', 'quarterly'
    );
    const e2 = insertEnt.run(
      '뉴에어월드 공조 [개인]', 'individual', '123-12-00002', '이경철',
      '경기도 화성시 동탄대로 637 제비 103호',
      '031-000-0002', 'us.01@daum.net', '장민철 전무', '010-2081-3424',
      'IND', '#059669', 'semiannual'
    );

    const insertAcc = db.prepare(`
      INSERT INTO bank_accounts (entity_id, account_type, name, bank_name, account_no, initial_balance)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertAcc.run(e1.lastInsertRowid, 'bank', '법인 주거래 통장', '기업은행', '010-000000-01-011', 50000000);
    insertAcc.run(e1.lastInsertRowid, 'card', '법인카드 1호', '기업카드', '4567-****-****-1234', 0);
    insertAcc.run(e1.lastInsertRowid, 'cash', '법인 현금 시재', '현금', '', 1000000);
    insertAcc.run(e2.lastInsertRowid, 'bank', '개인사업자 통장', '국민은행', '110-000000-02-022', 20000000);
    insertAcc.run(e2.lastInsertRowid, 'card', '사업용 체크카드', '국민카드', '5123-****-****-5678', 0);
  }

  // 기본 3명 계정 (관리자 1 + 일반직원 2)
  const userCount = db.prepare('SELECT COUNT(*) as cnt FROM users').get().cnt;
  if (userCount === 0) {
    const insUser = db.prepare(`
      INSERT INTO users (username, password_hash, name, title, phone, role, can_view_cost, can_view_finance, permissions_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const uAdmin = insUser.run('admin', hashPassword('admin1234', 'hvac-seed-salt-admin-v1'), '대표 관리자', '대표', '010-0000-0000', 'admin', 1, 1, JSON.stringify(DEFAULT_ADMIN_PERMS));
    const uStaff1 = insUser.run('staff1', hashPassword('staff1234', 'hvac-seed-salt-staff1-v1'), '김대리', '대리', '010-1111-1111', 'staff', 0, 0, JSON.stringify(DEFAULT_STAFF_PERMS));
    const uStaff2 = insUser.run('staff2', hashPassword('staff1234', 'hvac-seed-salt-staff2-v1'), '이주임', '주임', '010-2222-2222', 'staff', 0, 0, JSON.stringify(DEFAULT_STAFF_PERMS));

    const entities = db.prepare('SELECT id FROM business_entities').all();
    const insPerm = db.prepare(`
      INSERT OR IGNORE INTO user_entity_permissions (user_id, entity_id, can_access, can_view_cost, can_view_finance)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const ent of entities) {
      insPerm.run(uAdmin.lastInsertRowid, ent.id, 1, 1, 1);
      insPerm.run(uStaff1.lastInsertRowid, ent.id, 1, 0, 0);
      insPerm.run(uStaff2.lastInsertRowid, ent.id, 1, 0, 0);
    }
  }

  // 기본 거래처 & 매입처 시드
  const partnerCount = db.prepare('SELECT COUNT(*) as cnt FROM partners').get().cnt;
  if (partnerCount === 0) {
    const insPartner = db.prepare(`
      INSERT INTO partners (entity_id, partner_type, name, biz_no, ceo_name, contact_name, phone, handled_items, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insPartner.run(null, 'equipment_supplier', '디지털국제공조(주)&국제건일(주)', '132-81-00000', '', 'B2B납품팀', '031-565-7777', 'LG 시스템에어컨·전열교환기·부자재', '2026-11 LG B2B 도매총판');
    insPartner.run(null, 'material_supplier', '한국냉동배관자재(샘플)', '214-81-00001', '', '자재담당', '031-000-1111', '동관·보온재·PVC·R410A 냉매·행거', '주 설치자재 매입처');
    insPartner.run(null, 'material_supplier', '대한덕트공조자재(샘플)', '214-81-00002', '', '덕트담당', '031-000-2222', '스파이럴 덕트·엘보·디퓨저·후렉시블', '전열교환기 덕트 매입처');
    insPartner.run(null, 'subcontractor', '김팀장 시공팀(샘플)', '312-10-00003', '김철수', '김철수 팀장', '010-3333-4444', '시스템에어컨 선배관·장비설치·시운전', '외주 시공팀');
  }

  syncExcelMasterData(db, { replaceMaterials: false });

  return {
    entities: db.prepare('SELECT COUNT(*) as c FROM business_entities').get().c,
    users: db.prepare('SELECT COUNT(*) as c FROM users').get().c,
    partners: db.prepare('SELECT COUNT(*) as c FROM partners').get().c,
    equipment: db.prepare('SELECT COUNT(*) as c FROM equipment_items').get().c,
    materials: db.prepare('SELECT COUNT(*) as c FROM material_items').get().c,
    labor: db.prepare('SELECT COUNT(*) as c FROM labor_rates').get().c,
  };
}

if (process.argv[1] && process.argv[1].endsWith('seed.mjs')) {
  const stats = seedDatabase();
  console.log('Seed completed:', JSON.stringify(stats, null, 2));
}
