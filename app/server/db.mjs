import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(APP_ROOT, 'data');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function resolveWritableDir(preferredDir, fallbackDir) {
  try {
    ensureDir(preferredDir);
    return preferredDir;
  } catch (err) {
    console.warn(`[HVAC ERP] 경로 생성 실패(${preferredDir}), 기본 경로로 전환: ${fallbackDir}`, err.message);
    ensureDir(fallbackDir);
    return fallbackDir;
  }
}

function resolveDbPath() {
  const fallback = path.join(DATA_DIR, 'erp.db');
  const preferred = process.env.ERP_DB_PATH || fallback;
  try {
    ensureDir(path.dirname(preferred));
    return preferred;
  } catch (err) {
    console.warn(`[HVAC ERP] DB 경로 생성 실패(${preferred}), 기본 경로로 전환: ${fallback}`, err.message);
    ensureDir(DATA_DIR);
    return fallback;
  }
}

ensureDir(DATA_DIR);
export const DB_PATH = resolveDbPath();
export const UPLOADS_DIR = resolveWritableDir(
  process.env.ERP_UPLOADS_DIR || path.join(DATA_DIR, 'uploads'),
  path.join(DATA_DIR, 'uploads')
);
export const BACKUPS_DIR = resolveWritableDir(
  process.env.ERP_BACKUPS_DIR || path.join(path.dirname(DB_PATH), 'backups'),
  path.join(DATA_DIR, 'backups')
);

ensureDir(path.join(UPLOADS_DIR, 'drawings'));
ensureDir(path.join(UPLOADS_DIR, 'receipts'));
ensureDir(path.join(UPLOADS_DIR, 'contracts'));
ensureDir(path.join(UPLOADS_DIR, 'partners'));
ensureDir(path.join(UPLOADS_DIR, 'stamps'));
ensureDir(path.join(UPLOADS_DIR, 'templates'));
ensureDir(BACKUPS_DIR);

let _db = null;

export function getDb() {
  if (_db) return _db;
  _db = new DatabaseSync(DB_PATH);
  _db.exec('PRAGMA busy_timeout = 5000;');
  _db.exec('PRAGMA journal_mode = WAL;');
  _db.exec('PRAGMA foreign_keys = ON;');
  initSchema(_db);
  return _db;
}

export function initSchema(db) {
  db.exec(`
    -- 1. 멀티 사업자 (N개 무제한)
    CREATE TABLE IF NOT EXISTS business_entities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      entity_type TEXT NOT NULL DEFAULT 'corporation', -- corporation | individual | simplified
      biz_no TEXT DEFAULT '',
      corp_no TEXT DEFAULT '',
      ceo_name TEXT DEFAULT '',
      biz_type TEXT DEFAULT '건설업, 도소매업',
      biz_item TEXT DEFAULT '시스템에어컨 설치 및 납품',
      address TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      fax TEXT DEFAULT '',
      email TEXT DEFAULT '',
      manager_name TEXT DEFAULT '',
      manager_phone TEXT DEFAULT '',
      slogan TEXT DEFAULT '인연을 소중하게 생각하는 기업입니다',
      doc_prefix TEXT DEFAULT 'EST',
      color_badge TEXT DEFAULT '#2563eb',
      stamp_path TEXT DEFAULT '',
      vat_cycle TEXT NOT NULL DEFAULT 'quarterly', -- quarterly(법인 4,7,10,1) | semiannual(개인 7,1) | annual(간이 1)
      default_dc_outdoor REAL DEFAULT 0.62,
      default_dc_indoor REAL DEFAULT 0.65,
      default_dc_panel REAL DEFAULT 0.65,
      default_dc_single REAL DEFAULT 0.65,
      default_dc_erv REAL DEFAULT 0.70,
      default_dc_option REAL DEFAULT 1.0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- 2. 사용자 및 사업자별 권한 (3명+)
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      title TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      role TEXT NOT NULL DEFAULT 'staff', -- admin | staff
      can_view_cost INTEGER NOT NULL DEFAULT 0,
      can_view_finance INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS user_entity_permissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE CASCADE,
      can_access INTEGER NOT NULL DEFAULT 1,
      can_view_cost INTEGER NOT NULL DEFAULT 0,
      can_view_finance INTEGER NOT NULL DEFAULT 0,
      UNIQUE(user_id, entity_id)
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS revoked_tokens (
      token TEXT PRIMARY KEY,
      revoked_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- 3. 거래처 & 자재/장비 매입처
    CREATE TABLE IF NOT EXISTS partners (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER REFERENCES business_entities(id) ON DELETE SET NULL, -- NULL=공통 거래처
      partner_type TEXT NOT NULL DEFAULT 'client', -- client | equipment_supplier | material_supplier | subcontractor | rental | other
      name TEXT NOT NULL,
      biz_no TEXT DEFAULT '',
      ceo_name TEXT DEFAULT '',
      contact_name TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      email TEXT DEFAULT '',
      address TEXT DEFAULT '',
      bank_name TEXT DEFAULT '',
      bank_account TEXT DEFAULT '',
      bank_holder TEXT DEFAULT '',
      handled_items TEXT DEFAULT '',
      payment_terms TEXT DEFAULT '',
      biz_license_path TEXT DEFAULT '',
      bank_copy_path TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- 4. 장비 단가 마스터 (연도별 버전, 공통 공유)
    CREATE TABLE IF NOT EXISTS equipment_price_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      version_name TEXT NOT NULL UNIQUE,
      effective_date TEXT NOT NULL,
      notes TEXT DEFAULT '',
      is_current INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS equipment_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      version_id INTEGER NOT NULL REFERENCES equipment_price_versions(id) ON DELETE CASCADE,
      manufacturer TEXT NOT NULL DEFAULT 'LG',
      work_type TEXT NOT NULL DEFAULT 'hvac', -- hvac | erv
      dc_group TEXT NOT NULL DEFAULT 'outdoor', -- outdoor | indoor | panel | single | allinone | erv | option | accessory
      sub_category TEXT NOT NULL DEFAULT '',
      item_name TEXT NOT NULL,
      model_code TEXT NOT NULL,
      capacity_spec TEXT DEFAULT '',
      unit TEXT NOT NULL DEFAULT '대',
      list_price INTEGER NOT NULL DEFAULT 0,
      vat_included INTEGER NOT NULL DEFAULT 1,
      cost_dc_rate REAL NOT NULL DEFAULT 0.55, -- 내부 매입 원가 산출용 기본 DC율
      linked_panel_code TEXT DEFAULT '',
      linked_panel_price INTEGER DEFAULT 0,
      pipe_spec TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active', -- active | discontinued
      notes TEXT DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- 5. 설치 자재 마스터 (구매단위 -> 견적단위 자동 환산)
    CREATE TABLE IF NOT EXISTS material_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_type TEXT NOT NULL DEFAULT 'hvac', -- hvac | erv
      category TEXT NOT NULL, -- 동관 | 동관보온재 | PVC | 전선 | 잡자재 | 덕트 | 덕트부속 | 기타
      name TEXT NOT NULL,
      spec TEXT DEFAULT '',
      purchase_unit TEXT NOT NULL DEFAULT '개',
      purchase_price REAL NOT NULL DEFAULT 0,
      conversion_qty REAL NOT NULL DEFAULT 1,
      quote_unit TEXT NOT NULL DEFAULT 'EA',
      adjust_factor REAL NOT NULL DEFAULT 1.0,
      round_digits INTEGER NOT NULL DEFAULT -2, -- -2=100원, -1=10원, 0=1원
      quote_unit_price INTEGER NOT NULL DEFAULT 0,
      primary_supplier_id INTEGER REFERENCES partners(id) ON DELETE SET NULL,
      auto_pipe_key TEXT DEFAULT '', -- 배관 자동 산출 매핑 키
      is_active INTEGER NOT NULL DEFAULT 1,
      notes TEXT DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS material_price_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      material_id INTEGER NOT NULL REFERENCES material_items(id) ON DELETE CASCADE,
      old_purchase_price REAL NOT NULL,
      new_purchase_price REAL NOT NULL,
      old_quote_price INTEGER NOT NULL,
      new_quote_price INTEGER NOT NULL,
      reason TEXT DEFAULT '',
      changed_by TEXT DEFAULT 'system',
      changed_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- 6. 직종별 노무비 마스터
    CREATE TABLE IF NOT EXISTS labor_rates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_type TEXT NOT NULL DEFAULT 'hvac', -- hvac | erv | common
      labor_category TEXT NOT NULL DEFAULT '에어컨 인건비', -- 에어컨 인건비 | 덕트 인건비
      role_name TEXT NOT NULL,
      unit TEXT NOT NULL DEFAULT '인',
      daily_rate INTEGER NOT NULL DEFAULT 0,
      cost_rate INTEGER NOT NULL DEFAULT 0,
      notes TEXT DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- 7. 현장(프로젝트) · 미팅 · 도면
    CREATE TABLE IF NOT EXISTS sites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE RESTRICT,
      site_code TEXT DEFAULT '',
      name TEXT NOT NULL,
      client_partner_id INTEGER REFERENCES partners(id) ON DELETE SET NULL,
      client_name TEXT DEFAULT '',
      contact_name TEXT DEFAULT '',
      contact_phone TEXT DEFAULT '',
      address TEXT DEFAULT '',
      building_type TEXT DEFAULT '',
      stage TEXT NOT NULL DEFAULT 'meeting', -- meeting | drawing | estimated | contracted | installing | billing | completed | cancelled
      manager_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS site_meetings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      meeting_date TEXT NOT NULL,
      attendees TEXT DEFAULT '',
      summary TEXT NOT NULL,
      next_action TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS site_drawings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      version_label TEXT NOT NULL DEFAULT 'v1',
      title TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      file_size INTEGER DEFAULT 0,
      notes TEXT DEFAULT '',
      uploaded_by TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- 8. 견적서 (비파괴 차수 관리 · DC 분리 · 소비자 DC · 최종확정 · 배관 자동산출)
    CREATE TABLE IF NOT EXISTS estimates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE RESTRICT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      estimate_no TEXT NOT NULL,
      revision_no INTEGER NOT NULL DEFAULT 1,
      version_label TEXT NOT NULL DEFAULT '1차 견적',
      estimate_type TEXT NOT NULL DEFAULT 'initial', -- initial | revision | additional
      parent_estimate_id INTEGER REFERENCES estimates(id) ON DELETE SET NULL,
      revision_reason TEXT DEFAULT '',
      is_locked INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'draft', -- draft | sent | final_confirmed
      issue_date TEXT NOT NULL,
      valid_days INTEGER NOT NULL DEFAULT 90,
      vat_mode TEXT NOT NULL DEFAULT 'excluded', -- excluded | included
      round_down_10k INTEGER NOT NULL DEFAULT 1,
      delivery_term TEXT DEFAULT '별도협의',
      payment_term TEXT DEFAULT '계약금 30% / 중도금(장비납품 전) 60% / 잔금(시운전 후) 10%',
      destination TEXT DEFAULT '',
      nego_discount_amount INTEGER NOT NULL DEFAULT 0,
      nego_reason TEXT DEFAULT '',
      nego_display_mode TEXT NOT NULL DEFAULT 'separate_row', -- separate_row | absorbed
      min_margin_pct REAL NOT NULL DEFAULT 10.0,
      remarks_json TEXT NOT NULL DEFAULT '[]',
      totals_json TEXT NOT NULL DEFAULT '{}',
      created_by TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS estimate_dc_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      estimate_id INTEGER NOT NULL REFERENCES estimates(id) ON DELETE CASCADE,
      dc_group TEXT NOT NULL, -- outdoor | indoor | panel | single | allinone | erv | option | accessory | material_factor
      dc_rate REAL NOT NULL DEFAULT 0.65,
      UNIQUE(estimate_id, dc_group)
    );

    CREATE TABLE IF NOT EXISTS estimate_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      estimate_id INTEGER NOT NULL REFERENCES estimates(id) ON DELETE CASCADE,
      work_type TEXT NOT NULL DEFAULT 'hvac', -- hvac | erv
      section TEXT NOT NULL DEFAULT 'equipment', -- equipment | material | labor | expense | custom
      dc_group TEXT DEFAULT '',
      source_type TEXT DEFAULT 'manual', -- equipment | material | labor | pipe_auto | custom
      source_id INTEGER,
      auto_pipe_key TEXT DEFAULT '',
      is_auto_overridden INTEGER NOT NULL DEFAULT 0,
      item_name TEXT NOT NULL,
      spec TEXT DEFAULT '',
      unit TEXT NOT NULL DEFAULT '대',
      qty REAL NOT NULL DEFAULT 0,
      list_price REAL NOT NULL DEFAULT 0,
      vat_included INTEGER NOT NULL DEFAULT 1,
      dc_rate_override REAL,
      cost_unit_price REAL NOT NULL DEFAULT 0,
      material_unit_price INTEGER NOT NULL DEFAULT 0,
      labor_unit_price INTEGER NOT NULL DEFAULT 0,
      expense_unit_price INTEGER NOT NULL DEFAULT 0,
      remarks TEXT DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS estimate_pipe_inputs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      estimate_id INTEGER NOT NULL REFERENCES estimates(id) ON DELETE CASCADE,
      pair_key TEXT NOT NULL, -- 19.05/41.28, 19.05/34.92, 15.88/28.58, 12.7/28.58, 9.52/22.22, 9.52/19.05, 9.52/15.88, 6.35/12.7
      sys1 REAL NOT NULL DEFAULT 0,
      sys2 REAL NOT NULL DEFAULT 0,
      sys3 REAL NOT NULL DEFAULT 0,
      sys4 REAL NOT NULL DEFAULT 0,
      sys5 REAL NOT NULL DEFAULT 0,
      sys6 REAL NOT NULL DEFAULT 0,
      UNIQUE(estimate_id, pair_key)
    );

    -- 9. 계약서 · 추가공사 · 수금(30/60/10)
    CREATE TABLE IF NOT EXISTS contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE RESTRICT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      final_estimate_id INTEGER NOT NULL REFERENCES estimates(id) ON DELETE RESTRICT,
      contract_no TEXT NOT NULL,
      contract_date TEXT NOT NULL,
      start_date TEXT DEFAULT '',
      end_date TEXT DEFAULT '',
      delivery_date TEXT DEFAULT '',
      vat_mode TEXT NOT NULL DEFAULT 'excluded',
      base_supply_amount INTEGER NOT NULL DEFAULT 0,
      base_vat_amount INTEGER NOT NULL DEFAULT 0,
      base_total_amount INTEGER NOT NULL DEFAULT 0,
      extra_supply_amount INTEGER NOT NULL DEFAULT 0,
      extra_vat_amount INTEGER NOT NULL DEFAULT 0,
      extra_total_amount INTEGER NOT NULL DEFAULT 0,
      total_supply_amount INTEGER NOT NULL DEFAULT 0,
      total_vat_amount INTEGER NOT NULL DEFAULT 0,
      total_contract_amount INTEGER NOT NULL DEFAULT 0,
      deposit_pct REAL NOT NULL DEFAULT 30,
      mid_pct REAL NOT NULL DEFAULT 60,
      balance_pct REAL NOT NULL DEFAULT 10,
      warranty_months INTEGER NOT NULL DEFAULT 12,
      special_terms_json TEXT NOT NULL DEFAULT '[]',
      signed_file_path TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active', -- draft | active | completed | cancelled
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS extra_works (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE RESTRICT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
      additional_estimate_id INTEGER REFERENCES estimates(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      work_date TEXT NOT NULL,
      supply_amount INTEGER NOT NULL DEFAULT 0,
      vat_amount INTEGER NOT NULL DEFAULT 0,
      total_amount INTEGER NOT NULL DEFAULT 0,
      billing_mode TEXT NOT NULL DEFAULT 'separate', -- separate | merge_balance
      status TEXT NOT NULL DEFAULT 'confirmed', -- draft | confirmed
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS billing_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE RESTRICT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
      extra_work_id INTEGER REFERENCES extra_works(id) ON DELETE CASCADE,
      round_type TEXT NOT NULL, -- deposit | mid | balance | extra
      round_label TEXT NOT NULL,
      ratio_pct REAL DEFAULT 0,
      due_condition TEXT DEFAULT '',
      due_date TEXT DEFAULT '',
      supply_amount INTEGER NOT NULL DEFAULT 0,
      vat_amount INTEGER NOT NULL DEFAULT 0,
      total_amount INTEGER NOT NULL DEFAULT 0,
      paid_amount INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'unpaid', -- unpaid | partial | paid
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS billing_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE RESTRICT,
      billing_schedule_id INTEGER NOT NULL REFERENCES billing_schedules(id) ON DELETE CASCADE,
      paid_date TEXT NOT NULL,
      amount INTEGER NOT NULL,
      bank_account_id INTEGER REFERENCES bank_accounts(id) ON DELETE SET NULL,
      payment_method TEXT DEFAULT '계좌이체',
      cashbook_entry_id INTEGER,
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- 10. 일정 관리 · 시공 공정
    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER REFERENCES business_entities(id) ON DELETE SET NULL,
      site_id INTEGER REFERENCES sites(id) ON DELETE CASCADE,
      category TEXT NOT NULL DEFAULT 'general', -- meeting | delivery | piping | install | commissioning | as | billing | tax | general
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      start_at TEXT NOT NULL,
      end_at TEXT NOT NULL,
      all_day INTEGER NOT NULL DEFAULT 1,
      assignee_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      subcontractor_partner_id INTEGER REFERENCES partners(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'planned', -- planned | in_progress | done | delayed | cancelled
      linked_billing_id INTEGER REFERENCES billing_schedules(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS construction_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      step_key TEXT NOT NULL, -- order | delivery | piping | install | commissioning | handover
      step_label TEXT NOT NULL,
      is_done INTEGER NOT NULL DEFAULT 0,
      done_date TEXT DEFAULT '',
      assignee TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      UNIQUE(site_id, step_key)
    );

    -- 11. 실행가(시행가) · 영수증 사진 · 세금계산서 · 원천징수 · 계좌 · 금전출납부
    CREATE TABLE IF NOT EXISTS bank_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE CASCADE,
      account_type TEXT NOT NULL DEFAULT 'bank', -- bank | cash | card
      name TEXT NOT NULL,
      bank_name TEXT DEFAULT '',
      account_no TEXT DEFAULT '',
      initial_balance INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS project_costs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE RESTRICT,
      site_id INTEGER REFERENCES sites(id) ON DELETE CASCADE, -- NULL=본사 공통
      cost_category TEXT NOT NULL DEFAULT 'expense', -- equipment | material | installation | expense | overhead
      cost_date TEXT NOT NULL,
      partner_id INTEGER REFERENCES partners(id) ON DELETE SET NULL,
      vendor_name TEXT DEFAULT '',
      description TEXT NOT NULL,
      supply_amount INTEGER NOT NULL DEFAULT 0,
      vat_amount INTEGER NOT NULL DEFAULT 0,
      total_amount INTEGER NOT NULL DEFAULT 0,
      evidence_type TEXT NOT NULL DEFAULT 'none', -- tax_invoice | card | cash_receipt | withholding | simple_receipt | none
      vat_deductible INTEGER NOT NULL DEFAULT 1,
      payment_status TEXT NOT NULL DEFAULT 'unpaid', -- unpaid | paid
      paid_date TEXT DEFAULT '',
      bank_account_id INTEGER REFERENCES bank_accounts(id) ON DELETE SET NULL,
      tax_invoice_id INTEGER,
      cashbook_entry_id INTEGER,
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS receipt_uploads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE RESTRICT,
      site_id INTEGER REFERENCES sites(id) ON DELETE CASCADE,
      project_cost_id INTEGER REFERENCES project_costs(id) ON DELETE SET NULL,
      receipt_date TEXT NOT NULL,
      expense_type TEXT NOT NULL DEFAULT '기타', -- 식대 | 유류·주차 | 철물·소모품 | 크레인·양중 | 화물·운반 | 자재현장구매 | 기타
      vendor_name TEXT DEFAULT '',
      amount INTEGER NOT NULL DEFAULT 0,
      payment_method TEXT NOT NULL DEFAULT '법인카드',
      file_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      notes TEXT DEFAULT '',
      uploaded_by TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS tax_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE RESTRICT,
      direction TEXT NOT NULL, -- sales | purchase
      site_id INTEGER REFERENCES sites(id) ON DELETE SET NULL,
      billing_schedule_id INTEGER REFERENCES billing_schedules(id) ON DELETE SET NULL,
      project_cost_id INTEGER REFERENCES project_costs(id) ON DELETE SET NULL,
      partner_id INTEGER REFERENCES partners(id) ON DELETE SET NULL,
      partner_name TEXT NOT NULL,
      partner_biz_no TEXT DEFAULT '',
      issue_date TEXT NOT NULL,
      item_name TEXT DEFAULT '',
      supply_amount INTEGER NOT NULL DEFAULT 0,
      vat_amount INTEGER NOT NULL DEFAULT 0,
      total_amount INTEGER NOT NULL DEFAULT 0,
      purpose_type TEXT NOT NULL DEFAULT '청구', -- 청구 | 영수
      cost_category TEXT DEFAULT '', -- purchase용: equipment | material | installation | expense | overhead
      status TEXT NOT NULL DEFAULT 'issued', -- planned | issued | settled
      nts_approval_no TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS withholding_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE RESTRICT,
      site_id INTEGER REFERENCES sites(id) ON DELETE SET NULL,
      project_cost_id INTEGER REFERENCES project_costs(id) ON DELETE SET NULL,
      labor_category TEXT NOT NULL DEFAULT 'aircon_labor', -- aircon_labor | duct_labor
      worker_type TEXT NOT NULL DEFAULT 'freelancer_33', -- freelancer_33 | daily_worker
      worker_name TEXT NOT NULL,
      id_masked TEXT DEFAULT '',
      work_date TEXT NOT NULL,
      pay_date TEXT NOT NULL,
      gross_amount INTEGER NOT NULL DEFAULT 0,
      income_tax INTEGER NOT NULL DEFAULT 0,
      local_tax INTEGER NOT NULL DEFAULT 0,
      total_tax INTEGER NOT NULL DEFAULT 0,
      net_pay INTEGER NOT NULL DEFAULT 0,
      is_paid INTEGER NOT NULL DEFAULT 0,
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS cashbook_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER NOT NULL REFERENCES business_entities(id) ON DELETE RESTRICT,
      bank_account_id INTEGER REFERENCES bank_accounts(id) ON DELETE SET NULL,
      site_id INTEGER REFERENCES sites(id) ON DELETE SET NULL,
      tx_date TEXT NOT NULL,
      tx_type TEXT NOT NULL, -- in | out
      account_subject TEXT NOT NULL DEFAULT '기타',
      partner_name TEXT DEFAULT '',
      description TEXT NOT NULL,
      supply_amount INTEGER NOT NULL DEFAULT 0,
      vat_amount INTEGER NOT NULL DEFAULT 0,
      amount INTEGER NOT NULL DEFAULT 0,
      evidence_type TEXT NOT NULL DEFAULT 'none', -- tax_invoice | card | cash_receipt | withholding | receipt_photo | none
      linked_ref_type TEXT DEFAULT '', -- billing_payment | project_cost | tax_invoice | manual
      linked_ref_id INTEGER,
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- 12. 계약 도급금액 수정 이력 (관리자 전용 변경 감사 로그)
    CREATE TABLE IF NOT EXISTS contract_amount_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
      old_supply INTEGER NOT NULL DEFAULT 0,
      old_vat INTEGER NOT NULL DEFAULT 0,
      old_total INTEGER NOT NULL DEFAULT 0,
      new_supply INTEGER NOT NULL DEFAULT 0,
      new_vat INTEGER NOT NULL DEFAULT 0,
      new_total INTEGER NOT NULL DEFAULT 0,
      delta_total INTEGER NOT NULL DEFAULT 0,
      reason TEXT DEFAULT '',
      changed_by TEXT DEFAULT '관리자',
      changed_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- 13. 소비자 크레임 (A/S) 관리
    CREATE TABLE IF NOT EXISTS claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id INTEGER REFERENCES business_entities(id) ON DELETE SET NULL,
      site_id INTEGER REFERENCES sites(id) ON DELETE SET NULL,
      project_name TEXT NOT NULL DEFAULT '',
      site_name TEXT NOT NULL DEFAULT '',
      manager_name TEXT DEFAULT '',
      subcontractor_name TEXT DEFAULT '',
      client_name TEXT DEFAULT '',
      client_phone TEXT DEFAULT '',
      received_date TEXT NOT NULL,
      claim_content TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'normal', -- urgent | normal | low
      scheduled_date TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'received', -- received | in_progress | resolved | closed
      result_notes TEXT DEFAULT '',
      resolved_date TEXT DEFAULT '',
      schedule_id INTEGER REFERENCES schedules(id) ON DELETE SET NULL,
      created_by TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- 14. 단가 마스터 세부분류 관리 (장비/자재 구분 및 전체 품목 선정·내역서 자동 연동)
    CREATE TABLE IF NOT EXISTS master_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_type TEXT NOT NULL DEFAULT 'equipment', -- equipment | material
      group_key TEXT NOT NULL DEFAULT 'outdoor', -- outdoor|indoor|panel|single|erv|option|accessory|material
      name TEXT NOT NULL,
      estimate_section TEXT NOT NULL DEFAULT 'equipment', -- equipment(1.장비대) | material(2.시공자재)
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      UNIQUE(target_type, group_key, name)
    );

    -- 사용자 커스텀 문서 양식 (견적서 / 내역서 / 계약서)
    CREATE TABLE IF NOT EXISTS document_templates (
      doc_type TEXT PRIMARY KEY, -- estimate | detail | contract
      template_name TEXT DEFAULT '',
      source_filename TEXT DEFAULT '',
      source_file_path TEXT DEFAULT '',
      source_ext TEXT DEFAULT '',
      config_json TEXT NOT NULL DEFAULT '{}',
      extracted_text TEXT DEFAULT '',
      updated_by TEXT DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
  `);

  // 기존 DB 안전한 컬럼 확장 마이그레이션
  const ensureColumn = (table, col, defSql) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql}`);
      return true;
    }
    return false;
  };

  ensureColumn('users', 'permissions_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn('users', 'password_changed_at', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('sites', 'project_name', "TEXT DEFAULT ''");
  ensureColumn('sites', 'manager_name', "TEXT DEFAULT ''");
  ensureColumn('sites', 'subcontractor_name', "TEXT DEFAULT ''");
  ensureColumn('tax_invoices', 'is_confirmed', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('tax_invoices', 'confirmed_at', "TEXT DEFAULT ''");
  ensureColumn('tax_invoices', 'confirmed_by', "TEXT DEFAULT ''");
  ensureColumn('project_costs', 'tax_invoice_confirmed', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('project_costs', 'tax_invoice_confirmed_at', "TEXT DEFAULT ''");
  ensureColumn('equipment_items', 'estimate_section', "TEXT NOT NULL DEFAULT 'equipment'");
  ensureColumn('material_items', 'estimate_section', "TEXT NOT NULL DEFAULT 'material'");
  ensureColumn('estimate_items', 'sub_category', "TEXT DEFAULT ''");
  ensureColumn('partners', 'biz_license_name', "TEXT DEFAULT ''");
  ensureColumn('partners', 'bank_copy_name', "TEXT DEFAULT ''");
  ensureColumn('partners', 'other_doc_path', "TEXT DEFAULT ''");
  ensureColumn('partners', 'other_doc_name', "TEXT DEFAULT ''");
  ensureColumn('contracts', 'client_name', "TEXT DEFAULT ''");
  ensureColumn('contracts', 'client_biz_no', "TEXT DEFAULT ''");
  ensureColumn('contracts', 'client_address', "TEXT DEFAULT ''");
  ensureColumn('contracts', 'client_ceo', "TEXT DEFAULT ''");

  // 노무비(에어컨 인건비 / 덕트 인건비) 구분 컬럼 확장 및 기존 데이터 자동 분류
  const addedLaborCat = ensureColumn('labor_rates', 'labor_category', "TEXT NOT NULL DEFAULT '에어컨 인건비'");
  if (addedLaborCat) {
    db.exec(`
      UPDATE labor_rates
      SET labor_category = '덕트 인건비'
      WHERE work_type = 'erv' OR role_name LIKE '%덕트%'
    `);
  }
  ensureColumn('withholding_records', 'labor_category', "TEXT NOT NULL DEFAULT 'aircon_labor'");
  db.exec(`
    UPDATE estimate_items
    SET sub_category = CASE
      WHEN work_type = 'erv' OR spec LIKE '%덕트%' OR item_name LIKE '%덕트%' THEN '덕트 인건비'
      ELSE '에어컨 인건비'
    END
    WHERE section = 'labor' AND (sub_category IS NULL OR sub_category = '')
  `);
}
