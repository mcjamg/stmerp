import fs from 'node:fs';
import path from 'node:path';
import { getDb, DB_PATH, BACKUPS_DIR } from '../server/db.mjs';
import { syncExcelMasterData, DEFAULT_ADMIN_PERMS, DEFAULT_STAFF_PERMS } from './seed.mjs';

// 1. 안전 백업 먼저 생성
if (fs.existsSync(DB_PATH)) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupFile = path.join(BACKUPS_DIR, `erp_backup_before_v2_${stamp}.db`);
  fs.copyFileSync(DB_PATH, backupFile);
  console.log('Backup saved:', backupFile);
}

const db = getDb();

// 2. 기존 샘플 사업장 및 테스트 데이터 정리 (사용자가 직접 본인 사업자를 추가할 수 있도록)
db.exec('BEGIN');
try {
  db.prepare('DELETE FROM claims').run();
  db.prepare('DELETE FROM cashbook_entries').run();
  db.prepare('DELETE FROM withholding_records').run();
  db.prepare('DELETE FROM tax_invoices').run();
  db.prepare('DELETE FROM receipt_uploads').run();
  db.prepare('DELETE FROM project_costs').run();
  db.prepare('DELETE FROM billing_payments').run();
  db.prepare('DELETE FROM billing_schedules').run();
  db.prepare('DELETE FROM extra_works').run();
  db.prepare('DELETE FROM contract_amount_logs').run();
  db.prepare('DELETE FROM contracts').run();
  db.prepare('DELETE FROM estimates').run();
  db.prepare('DELETE FROM schedules').run();
  db.prepare('DELETE FROM sites').run();
  db.prepare('DELETE FROM bank_accounts').run();
  db.prepare('DELETE FROM business_entities').run();
  db.exec('COMMIT');
  console.log('Cleared existing sample business entities.');
} catch (err) {
  db.exec('ROLLBACK');
  throw err;
}

// 3. 사용자 세부 권한 초기화
const users = db.prepare('SELECT id, role, permissions_json FROM users').all();
for (const u of users) {
  if (!u.permissions_json || u.permissions_json === '{}') {
    const p = u.role === 'admin' ? DEFAULT_ADMIN_PERMS : DEFAULT_STAFF_PERMS;
    db.prepare('UPDATE users SET permissions_json = ? WHERE id = ?').run(JSON.stringify(p), u.id);
  }
}

// 4. 자재/노무비를 엑셀 견적서 단가로 교체 + 엑셀 기준 장비 단가 버전 활성화
syncExcelMasterData(db, { replaceMaterials: true });
db.prepare("UPDATE equipment_price_versions SET is_current = CASE WHEN version_name = '견적서 기준 (LG 엑셀 원본)' THEN 1 ELSE 0 END").run();

console.log('Migration complete:', {
  entities: db.prepare('SELECT COUNT(*) c FROM business_entities').get().c,
  equipment_versions: db.prepare('SELECT version_name, is_current FROM equipment_price_versions').all(),
  materials: db.prepare('SELECT COUNT(*) c FROM material_items').get().c,
  labor: db.prepare('SELECT COUNT(*) c FROM labor_rates').get().c,
});
