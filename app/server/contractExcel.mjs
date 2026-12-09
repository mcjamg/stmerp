import fs from 'node:fs';
import path from 'node:path';
import { UPLOADS_DIR } from './db.mjs';
import { DEFAULT_TEMPLATES, renderContractPreamble } from './docTemplates.mjs';

const THIN_BLACK = { style: 'thin', color: { argb: 'FF000000' } };
const DOUBLE_BLACK = { style: 'double', color: { argb: 'FF000000' } };
const ALL_THIN = { top: THIN_BLACK, left: THIN_BLACK, bottom: THIN_BLACK, right: THIN_BLACK };
const FILL_GRAY = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
const FILL_LIGHT = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
const FILL_HIGHLIGHT = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF6FF' } };

function font(size = 10, bold = false, extra = {}) {
  return { name: '돋움체', size, bold, color: { argb: 'FF000000' }, ...extra };
}

function applyRangeBorder(ws, r1, c1, r2, c2, mode = 'all') {
  for (let r = r1; r <= r2; r++) {
    for (let c = c1; c <= c2; c++) {
      const cell = ws.getCell(r, c);
      if (mode === 'all') {
        cell.border = ALL_THIN;
      } else if (mode === 'outer') {
        const b = {};
        if (r === r1) b.top = THIN_BLACK;
        if (r === r2) b.bottom = THIN_BLACK;
        if (c === c1) b.left = THIN_BLACK;
        if (c === c2) b.right = THIN_BLACK;
        cell.border = b;
      }
    }
  }
}

function resolveStampAbsolutePath(stampPath) {
  if (!stampPath) return null;
  const rel = String(stampPath).replace(/^\/+/, '');
  if (rel.startsWith('uploads/')) {
    const abs = path.join(UPLOADS_DIR, rel.slice('uploads/'.length));
    if (fs.existsSync(abs)) return abs;
  }
  const direct = path.join(UPLOADS_DIR, path.basename(rel));
  if (fs.existsSync(direct)) return direct;
  return null;
}

function getImageExtension(filePath) {
  const ext = path.extname(filePath).toLowerCase().replace('.', '');
  if (ext === 'jpg' || ext === 'jpeg') return 'jpeg';
  if (ext === 'png') return 'png';
  if (ext === 'gif') return 'gif';
  return null;
}

const GENERAL_CLAUSES = [
  '제1조(목적) 본 계약은 도급인이 수급인에게 위 공사를 도급하고, 수급인이 최종확정 견적서 및 설계도서에 따라 공사를 완성하여 인도하며 도급인이 그 대가를 지급함에 관한 제반 사항을 정한다.',
  '제2조(공사범위 및 제외공사) 공사 범위는 첨부된 최종확정 견적 내역서에 의하며, 메인 전기 간선공사·천장 타공·점검구·건축 천공 등 별도 표기된 제외공사는 도급인 부담으로 한다.',
  '제3조(설계변경 및 추가공사) 도급인의 요청 또는 현장 여건 변경으로 장비·배관·덕트 물량이 증감하는 경우, 쌍방 합의된 추가견적 금액으로 도급금액을 조정한다.',
  '제4조(대금지급 및 소유권 유보) 도급인은 약정된 기일에 공사대금을 지급하여야 하며, 장비 납품 전 중도금 미지급 시 수급인은 장비 반입을 보류할 수 있다. 대금 완납 전까지 납품 장비의 소유권은 수급인에게 유보된다.',
  '제5조(시운전 및 준공) 수급인은 설치 완료 후 시운전을 실시하여 정상 가동을 확인한 뒤 도급인에게 인도하며, 도급인은 정당한 사유 없이 인수를 지체할 수 없다.',
  '제6조(하자보수) 수급인은 준공일로부터 약정된 하자담보기간 내에 시공상 하자로 발생한 고장을 무상 보수한다. 단, 사용자 과실·천재지변·정기 필터 미청소로 인한 고장은 제외한다.',
  '제7조(계약의 해제·해지 및 분쟁해결) 일방의 중대한 계약 위반 시 7일 이상의 최고 후 계약을 해제할 수 있으며, 본 계약과 관련한 분쟁은 수급인 소재지 관할 법원으로 한다.',
];

function estimateWrappedLines(text, colWidth, fontSize = 10) {
  if (!text) return 1;
  const scale = fontSize / 10;
  const effectiveW = Math.max(4, colWidth - 1.5);
  let total = 0;
  for (const line of String(text).split(/\r?\n/)) {
    let w = 0;
    for (const ch of line) {
      w += /[^\x00-\x7F]/.test(ch) ? 1.95 * scale : 1.02 * scale;
    }
    total += Math.max(1, Math.ceil(w / effectiveW));
  }
  return total;
}

/**
 * 표준공사도급계약서 Excel(.xlsx) 워크시트 생성 (A4 세로 1페이지 정밀 맞춤)
 */
export function buildContractWorksheet(wb, detail, templateConfig = {}) {
  const tpl = { ...DEFAULT_TEMPLATES.contract, ...(templateConfig || {}) };
  const clauses = Array.isArray(tpl.clauses) && tpl.clauses.length > 0 ? tpl.clauses : GENERAL_CLAUSES;
  const ws = wb.addWorksheet('표준공사도급계약서', {
    views: [{ state: 'normal', showGridLines: true, zoomScale: 100 }],
    properties: { defaultRowHeight: 20 },
    pageSetup: {
      paperSize: 9,
      orientation: 'portrait',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 1,
      horizontalCentered: true,
      verticalCentered: false,
      showGridLines: false,
      margins: { left: 0.35, right: 0.35, top: 0.4, bottom: 0.35, header: 0, footer: 0 },
    },
  });

  // A4 세로 정밀 8열 분할 (합계 86: 도급인 A:D 43 / 수급인 E:H 43 좌우 완전 대칭)
  const colWidths = [12, 11, 10.5, 9.5, 12, 11, 10, 10];
  ws.columns = colWidths.map((width) => ({ width }));
  const totalWidth = colWidths.reduce((a, b) => a + b, 0);

  let r = 1;

  // 1. 제목
  ws.mergeCells(r, 1, r, 8);
  ws.getCell(r, 1).value = tpl.doc_title || '표 준 공 사 도 급 계 약 서';
  ws.getCell(r, 1).font = font(18, true);
  ws.getCell(r, 1).alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(r).height = 34;
  for (let c = 1; c <= 8; c++) ws.getCell(r, c).border = { bottom: DOUBLE_BLACK };
  r++;

  // 2. 계약번호 / 기준 견적 / 계약일
  ws.mergeCells(r, 1, r, 8);
  ws.getCell(r, 1).value = `계약번호: ${detail.contract_no || ''}  ·  기준 견적: ${detail.estimate_no || ''} (${detail.estimate_version || ''})  ·  계약일: ${detail.contract_date || ''}`;
  ws.getCell(r, 1).font = font(9.5, false, { color: { argb: 'FF475569' } });
  ws.getCell(r, 1).alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(r).height = 20;
  r++;

  // 3. 전문
  ws.mergeCells(r, 1, r, 8);
  const preambleText = renderContractPreamble(tpl.preamble_template, detail);
  ws.getCell(r, 1).value = preambleText;
  ws.getCell(r, 1).font = font(10, false);
  ws.getCell(r, 1).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
  ws.getRow(r).height = Math.max(34, estimateWrappedLines(preambleText, totalWidth, 10) * 15 + 6);
  r++;

  // 4. 계약 기본정보 표 (1~5항)
  const workNameSuffix = tpl.work_name_suffix ? ` ${tpl.work_name_suffix}` : '';
  const infoRows = [
    [tpl.label_work_name || '1. 공 사 명', `${detail.site_name || ''}${workNameSuffix}`.trim(), true, null],
    [tpl.label_work_place || '2. 공사장소', detail.site_address || '-', false, null],
    [tpl.label_work_period || '3. 공사기간', `착공일: ${detail.start_date || '별도협의'} ~ 준공(시운전)예정일: ${detail.end_date || '별도협의'} (장비납품예정: ${detail.delivery_date || '별도협의'})`, false, null],
    [tpl.label_base_amount || '4. 기본 도급액', `${Number(detail.base_total_amount || 0).toLocaleString('ko-KR')}원 (공급가 ${Number(detail.base_supply_amount || 0).toLocaleString('ko-KR')} + VAT ${Number(detail.base_vat_amount || 0).toLocaleString('ko-KR')})`, false, null],
    [tpl.label_total_amount || '5. 총 도급금액', `일금 ${detail.korean_total || ''}원정 (₩ ${Number(detail.total_contract_amount || 0).toLocaleString('ko-KR')} / 부가가치세 포함)`, true, FILL_HIGHLIGHT],
  ];
  const infoValWidth = colWidths.slice(2).reduce((a, b) => a + b, 0);

  for (const [label, val, isBold, fill] of infoRows) {
    ws.mergeCells(r, 1, r, 2);
    ws.mergeCells(r, 3, r, 8);
    const lblCell = ws.getCell(r, 1);
    lblCell.value = label;
    lblCell.font = font(10, true);
    lblCell.alignment = { horizontal: 'left', vertical: 'middle' };
    lblCell.fill = fill || FILL_LIGHT;
    const valCell = ws.getCell(r, 3);
    valCell.value = val;
    valCell.font = font(10, isBold);
    valCell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
    if (fill) {
      for (let c = 1; c <= 8; c++) ws.getCell(r, c).fill = fill;
    } else {
      ws.getCell(r, 1).fill = FILL_LIGHT;
      ws.getCell(r, 2).fill = FILL_LIGHT;
    }
    applyRangeBorder(ws, r, 1, r, 8, 'all');
    const lines = estimateWrappedLines(val, infoValWidth, 10);
    ws.getRow(r).height = Math.max(23, lines * 15 + 8);
    r++;
  }

  ws.getRow(r).height = 10;
  r++; // 여백 1행

  // 5. 6. 대금 지급 조건
  ws.mergeCells(r, 1, r, 8);
  ws.getCell(r, 1).value = `${tpl.label_payment_terms || '6. 대금 지급 조건'} (계약금 ${detail.deposit_pct}% / 중도금 ${detail.mid_pct}% / 잔금 ${detail.balance_pct}%)`;
  ws.getCell(r, 1).font = font(10, true);
  ws.getCell(r, 1).alignment = { horizontal: 'left', vertical: 'middle' };
  ws.getRow(r).height = 22;
  r++;

  // 대금 지급 테이블 헤더: A:B 회차 | C:D 지급 시점 | E 지급 일자 | F:G 청구액(VAT포함) | H 비고
  ws.mergeCells(r, 1, r, 2); ws.getCell(r, 1).value = '회차';
  ws.mergeCells(r, 3, r, 4); ws.getCell(r, 3).value = '지급 시점';
  ws.getCell(r, 5).value = '지급 일자';
  ws.mergeCells(r, 6, r, 7); ws.getCell(r, 6).value = '청구액(VAT포함)';
  ws.getCell(r, 8).value = '비고';
  for (let c = 1; c <= 8; c++) {
    const cell = ws.getCell(r, c);
    cell.font = font(10, true);
    cell.fill = FILL_GRAY;
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = ALL_THIN;
  }
  ws.getRow(r).height = 22;
  r++;

  for (const b of (detail.billings || [])) {
    ws.mergeCells(r, 1, r, 2); ws.getCell(r, 1).value = b.round_label || '';
    ws.mergeCells(r, 3, r, 4); ws.getCell(r, 3).value = b.due_condition || '';
    ws.getCell(r, 5).value = b.due_date || '';
    ws.mergeCells(r, 6, r, 7); ws.getCell(r, 6).value = Number(b.total_amount || 0);
    ws.getCell(r, 8).value = b.notes || '';

    ws.getCell(r, 1).font = font(10, true);
    ws.getCell(r, 1).alignment = { horizontal: 'left', vertical: 'middle' };
    ws.getCell(r, 3).font = font(10, false);
    ws.getCell(r, 3).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
    ws.getCell(r, 5).font = font(10, false);
    ws.getCell(r, 5).alignment = { horizontal: 'center', vertical: 'middle' };
    ws.getCell(r, 6).font = font(10, true);
    ws.getCell(r, 6).alignment = { horizontal: 'right', vertical: 'middle' };
    ws.getCell(r, 6).numFmt = '#,##0"원"';
    ws.getCell(r, 8).font = font(10, false);
    ws.getCell(r, 8).alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };

    applyRangeBorder(ws, r, 1, r, 8, 'all');
    const condLines = estimateWrappedLines(b.due_condition || '', colWidths[2] + colWidths[3], 10);
    const noteLines = estimateWrappedLines(b.notes || '', colWidths[7], 10);
    ws.getRow(r).height = Math.max(22, Math.max(condLines, noteLines) * 14.5 + 7);
    r++;
  }

  ws.getRow(r).height = 10;
  r++; // 여백 1행

  // 6. 표준공사도급계약 일반조건
  const clauseStart = r;
  ws.mergeCells(r, 1, r, 8);
  ws.getCell(r, 1).value = tpl.clauses_title || '표준공사도급계약 일반조건';
  ws.getCell(r, 1).font = font(10, true);
  ws.getCell(r, 1).fill = FILL_LIGHT;
  ws.getCell(r, 1).alignment = { horizontal: 'left', vertical: 'middle' };
  ws.getRow(r).height = 22;
  r++;

  for (const clause of clauses) {
    ws.mergeCells(r, 1, r, 8);
    ws.getCell(r, 1).value = clause;
    ws.getCell(r, 1).font = font(9.5, false);
    ws.getCell(r, 1).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
    const lines = estimateWrappedLines(clause, totalWidth, 9.5);
    ws.getRow(r).height = Math.max(30, lines * 14 + 7);
    r++;
  }
  applyRangeBorder(ws, clauseStart, 1, r - 1, 8, 'outer');
  for (let c = 1; c <= 8; c++) {
    ws.getCell(clauseStart, c).border = { ...ws.getCell(clauseStart, c).border, bottom: THIN_BLACK };
  }

  // 특약사항 (계약서 개별 특약 + 양식 기본 특약 병합)
  const ownTerms = (detail.special_terms || []).filter((t) => !/^[1-5]\)\s*/.test(String(t || '').trim()));
  const tplTerms = Array.isArray(tpl.default_special_terms) ? tpl.default_special_terms.filter(Boolean) : [];
  const customTerms = ownTerms.length > 0 ? ownTerms : tplTerms;
  if (customTerms.length > 0) {
    ws.getRow(r).height = 8;
    r++;
    ws.mergeCells(r, 1, r, 8);
    ws.getCell(r, 1).value = '특약사항';
    ws.getCell(r, 1).font = font(10, true);
    ws.getRow(r).height = 20;
    r++;
    for (const t of customTerms) {
      const termText = `• ${t}`;
      ws.mergeCells(r, 1, r, 8);
      ws.getCell(r, 1).value = termText;
      ws.getCell(r, 1).font = font(9.5, false);
      ws.getCell(r, 1).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
      ws.getRow(r).height = Math.max(20, estimateWrappedLines(termText, totalWidth, 9.5) * 14 + 6);
      r++;
    }
  }

  ws.getRow(r).height = 12;
  r++;

  // 7. 계약 체결 문구
  ws.mergeCells(r, 1, r, 8);
  ws.getCell(r, 1).value = tpl.closing_statement || '위 계약의 성립을 증명하기 위하여 계약서 2통을 작성하여 도급인과 수급인이 기명날인 후 각 1통씩 보관한다.';
  ws.getCell(r, 1).font = font(10, true);
  ws.getCell(r, 1).alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  ws.getRow(r).height = 24;
  r++;

  ws.mergeCells(r, 1, r, 8);
  ws.getCell(r, 1).value = `${tpl.sign_date_label || '계약 체결일'} : ${detail.contract_date || ''}`;
  ws.getCell(r, 1).font = font(10.5, true);
  ws.getCell(r, 1).alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(r).height = 26;
  r++;
  ws.getRow(r).height = 10;
  r++;

  // 8. 도급인(발주자/갑) & 수급인(시공자/을) 서명란
  // 헤더
  ws.mergeCells(r, 1, r, 4);
  ws.getCell(r, 1).value = tpl.party_a_title || '도급인 (발주자 / 갑)';
  ws.getCell(r, 1).font = font(10, true);
  ws.getCell(r, 1).alignment = { horizontal: 'center', vertical: 'middle' };
  for (let c = 1; c <= 4; c++) ws.getCell(r, c).fill = FILL_GRAY;

  ws.mergeCells(r, 5, r, 8);
  ws.getCell(r, 5).value = tpl.party_b_title || '수급인 (시공자 / 을)';
  ws.getCell(r, 5).font = font(10, true);
  ws.getCell(r, 5).alignment = { horizontal: 'center', vertical: 'middle' };
  for (let c = 5; c <= 8; c++) ws.getCell(r, c).fill = FILL_GRAY;
  applyRangeBorder(ws, r, 1, r, 8, 'all');
  ws.getRow(r).height = 23;
  r++;

  const partyRows = [
    ['상      호 :', detail.client_name || '', '상      호 :', detail.entity_name || ''],
    ['사업자번호 :', detail.client_biz_no || '', '사업자번호 :', detail.entity_biz_no || ''],
    ['주      소 :', detail.client_address || detail.site_address || '', '주      소 :', detail.entity_address || ''],
    ['대  표  자 :', detail.client_ceo ? `${detail.client_ceo}    (인)` : '                (인)', '대  표  자 :', detail.entity_ceo ? `${detail.entity_ceo}    (인)` : '                (인)'],
  ];
  const leftValW = colWidths[1] + colWidths[2] + colWidths[3];
  const rightValW = colWidths[5] + colWidths[6] + colWidths[7];

  let ceoRowNum = r;
  for (let idx = 0; idx < partyRows.length; idx++) {
    const [lLbl, lVal, rLbl, rVal] = partyRows[idx];
    if (idx === 3) ceoRowNum = r;
    ws.getCell(r, 1).value = lLbl;
    ws.getCell(r, 1).font = font(10, true);
    ws.getCell(r, 1).fill = FILL_LIGHT;
    ws.getCell(r, 1).alignment = { horizontal: 'center', vertical: 'middle' };

    ws.mergeCells(r, 2, r, 4);
    ws.getCell(r, 2).value = lVal;
    ws.getCell(r, 2).font = font(10, idx === 0 || idx === 3);
    ws.getCell(r, 2).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };

    ws.getCell(r, 5).value = rLbl;
    ws.getCell(r, 5).font = font(10, true);
    ws.getCell(r, 5).fill = FILL_LIGHT;
    ws.getCell(r, 5).alignment = { horizontal: 'center', vertical: 'middle' };

    ws.mergeCells(r, 6, r, 8);
    ws.getCell(r, 6).value = rVal;
    ws.getCell(r, 6).font = font(10, idx === 0 || idx === 3);
    ws.getCell(r, 6).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };

    applyRangeBorder(ws, r, 1, r, 8, 'all');
    const maxLines = Math.max(estimateWrappedLines(lVal, leftValW, 10), estimateWrappedLines(rVal, rightValW, 10));
    const minH = idx === 2 ? 32 : idx === 3 ? 34 : 23;
    ws.getRow(r).height = Math.max(minH, maxLines * 15 + 8);
    r++;
  }

  // 수급인 직인 이미지 자동 오버레이
  const stampAbs = resolveStampAbsolutePath(detail.entity_stamp_path);
  if (stampAbs) {
    const ext = getImageExtension(stampAbs);
    if (ext) {
      const stampId = wb.addImage({
        buffer: fs.readFileSync(stampAbs),
        extension: ext,
      });
      ws.addImage(stampId, {
        tl: { col: 6.75, row: ceoRowNum - 1.35 },
        br: { col: 7.95, row: ceoRowNum + 0.35 },
        editAs: 'oneCell',
      });
    }
  }

  ws.pageSetup.printArea = `A1:H${r - 1}`;
  return ws;
}
