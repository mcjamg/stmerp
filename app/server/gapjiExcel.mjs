import fs from 'node:fs';
import path from 'node:path';
import { UPLOADS_DIR } from './db.mjs';
import { LG_LOGO_BASE64 } from './lgLogoData.mjs';
import { formatPhoneNumber } from './calcEngine.mjs';
import { DEFAULT_TEMPLATES, normalizeHexToArgb } from './docTemplates.mjs';

// 원본 견적서.xlsx '갑지' A~AJ 36열 정밀 분할 너비 (금액·비고 ### 방지 보정, 합계 134.28)
export const GAPJI_COL_WIDTHS = [
  // A..F (1..6): 품명(A:C=11.25), 규격(D:F=11.25)
  3.75, 3.75, 3.75, 3.75, 3.75, 3.75,
  // G..M (7..13): 단위(G:H=5.16), 수량(I:J=5.16), 재료비 단가(K:M=7.74)
  2.58, 2.58, 2.58, 2.58, 2.58, 2.58, 2.58,
  // N..P (14..16): 재료비 금액(14.85)
  4.95, 4.95, 4.95,
  // Q..S (17..19): 노무비 단가(7.74)
  2.58, 2.58, 2.58,
  // T..V (20..22): 노무비 금액(14.85)
  4.95, 4.95, 4.95,
  // W..Y (23..25): 경비 단가(7.74)
  2.58, 2.58, 2.58,
  // Z..AB (26..28): 경비 금액(14.85)
  4.95, 4.95, 4.95,
  // AC..AE (29..31): 합계 단가(7.74)
  2.58, 2.58, 2.58,
  // AF..AH (32..34): 합계 금액(14.85)
  4.95, 4.95, 4.95,
  // AI..AJ (35..36): 비고(11.10)
  5.55, 5.55,
];

const ACCT_FMT = '_-* #,##0_-;-* #,##0_-;_-* "-"_-;_-@_-';
const THIN_BLACK = { style: 'thin', color: { argb: 'FF000000' } };
const FULL_THIN_BORDER = { top: THIN_BLACK, left: THIN_BLACK, bottom: THIN_BLACK, right: THIN_BLACK };

const FILL_HEADER = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFBFBFBF' } }; // theme 0 tint -0.25
const FILL_SUBTOTAL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } }; // theme 0 tint -0.15
const FILL_WHITE = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };
const FILL_TITLE_GRADIENT = {
  type: 'gradient',
  gradient: 'angle',
  degree: 90,
  stops: [
    { position: 0, color: { argb: 'FFC0C0C0' } },
    { position: 0.5, color: { argb: 'FFFFFFFF' } },
    { position: 1, color: { argb: 'FFC0C0C0' } },
  ],
};

function dotum(size = 10, bold = false, extra = {}) {
  return { name: '돋움체', size, bold, color: { argb: 'FF000000' }, ...extra };
}

function formatSpacedName(name = '') {
  const clean = String(name || '').trim();
  if (!clean) return '';
  // 2~4자 한글 이름이면 글자 사이 한 칸 띄우기 (예: 이경철 -> 이 경 철)
  if (/^[가-힣]{2,4}$/.test(clean)) return clean.split('').join(' ');
  return clean;
}

function applyBoxStyle(ws, r1, c1, r2, c2, { fill = null, borderMode = 'none' } = {}) {
  for (let r = r1; r <= r2; r++) {
    for (let c = c1; c <= c2; c++) {
      const cell = ws.getCell(r, c);
      if (fill) cell.fill = fill;
      if (borderMode === 'all') {
        cell.border = FULL_THIN_BORDER;
      } else if (borderMode === 'outer') {
        const b = {};
        if (r === r1) b.top = THIN_BLACK;
        if (r === r2) b.bottom = THIN_BLACK;
        if (c === c1) b.left = THIN_BLACK;
        if (c === c2) b.right = THIN_BLACK;
        cell.border = b;
      } else if (borderMode === 'bottom') {
        if (r === r2) cell.border = { bottom: THIN_BLACK };
      }
    }
  }
}

function setMergedBox(ws, rangeStr, r1, c1, r2, c2, opts = {}) {
  if (r1 !== r2 || c1 !== c2) {
    ws.mergeCells(r1, c1, r2, c2);
  }
  const master = ws.getCell(r1, c1);
  if (opts.value !== undefined) master.value = opts.value;
  if (opts.font) master.font = opts.font;
  if (opts.alignment) master.alignment = opts.alignment;
  if (opts.numFmt) master.numFmt = opts.numFmt;
  applyBoxStyle(ws, r1, c1, r2, c2, {
    fill: opts.fill || null,
    borderMode: opts.borderMode || 'none',
  });
  return master;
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

/**
 * 원본 견적서.xlsx '갑지'와 동일한 A~AJ(36열) x 37행 정밀 분할 구조로 갑지 시트 생성
 * - detailRefs를 넘기면 내역서 시트 소계 행을 live Excel 수식으로 연결 (없으면 값만 입력)
 */
export function buildGapjiWorksheet(wb, full, detailRefs = {}, templateConfig = {}) {
  const tpl = { ...DEFAULT_TEMPLATES.estimate, ...(templateConfig || {}) };
  const fillHeader = { type: 'pattern', pattern: 'solid', fgColor: { argb: normalizeHexToArgb(tpl.header_bg_color, 'FFBFBFBF') } };
  const fillSubtotal = { type: 'pattern', pattern: 'solid', fgColor: { argb: normalizeHexToArgb(tpl.subtotal_bg_color, 'FFD9D9D9') } };
  const extraFooterLines = Array.isArray(tpl.extra_footer_lines) ? tpl.extra_footer_lines.filter(Boolean) : [];
  const s = full.summary;
  const hasErv = (s.erv?.total || 0) > 0;
  const hasSeparateNego = s.negoDiscount > 0 && full.nego_display_mode === 'separate_row';
  const lastTradeEndRow = hasErv ? 23 : 19;
  const dcRow = hasSeparateNego ? lastTradeEndRow + 1 : null;
  const sepBeforeTotalRow = hasSeparateNego ? dcRow + 1 : lastTradeEndRow + 1;
  const totalRowStart = sepBeforeTotalRow + 1;
  const totalRowEnd = totalRowStart + 1;
  const footerStart = totalRowEnd + 1;
  const remarks = Array.isArray(full.remarks) ? full.remarks : [];
  const lastRow = Math.max(hasErv ? 37 : 33, footerStart + 5 + remarks.length + extraFooterLines.length);

  const ws = wb.addWorksheet('갑지', {
    views: [{ state: 'normal', showGridLines: true, zoomScale: 100 }],
    properties: { defaultRowHeight: 18 },
    pageSetup: {
      paperSize: 9,
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 1,
      horizontalCentered: true,
      verticalCentered: false,
      showGridLines: false,
      margins: {
        left: 0.2,
        right: 0.2,
        top: 0.35,
        bottom: 0.2,
        header: 0,
        footer: 0,
      },
      printArea: `A1:AJ${lastRow}`,
    },
  });

  ws.columns = GAPJI_COL_WIDTHS.map((width) => ({ width }));
  for (let r = 1; r <= lastRow; r++) {
    ws.getRow(r).height = 18;
  }
  // 원본 견적서.xlsx 갑지 행 간격 정밀 보정
  ws.getRow(7).height = 18.5;
  ws.getRow(8).height = 18.5;
  ws.getRow(9).height = 18.5;
  ws.getRow(14).height = 21;
  ws.getRow(15).height = 18.5;
  ws.getRow(16).height = 18.5;
  for (let r = 17; r <= 19; r++) ws.getRow(r).height = 21;
  if (hasErv) {
    ws.getRow(20).height = 12;
    for (let r = 21; r <= 23; r++) ws.getRow(r).height = 21;
  }
  if (hasSeparateNego) ws.getRow(dcRow).height = 21;
  ws.getRow(sepBeforeTotalRow).height = 12;
  ws.getRow(totalRowStart).height = 19.5;
  ws.getRow(totalRowEnd).height = 19.5;
  for (let r = footerStart; r <= lastRow; r++) ws.getRow(r).height = 19;

  // 1. 좌측 상단 로고 (사용자 업로드 로고 우선, 미지정 시 LG 로고)
  const customLogoAbs = resolveStampAbsolutePath(tpl.custom_logo_path);
  if (customLogoAbs && getImageExtension(customLogoAbs)) {
    const logoId = wb.addImage({
      buffer: fs.readFileSync(customLogoAbs),
      extension: getImageExtension(customLogoAbs),
    });
    ws.addImage(logoId, {
      tl: { col: 1.0, row: 0.35 },
      br: { col: 5.85, row: 2.65 },
      editAs: 'oneCell',
    });
  } else if (tpl.show_lg_logo !== false && LG_LOGO_BASE64) {
    const logoId = wb.addImage({
      buffer: Buffer.from(LG_LOGO_BASE64, 'base64'),
      extension: 'jpeg',
    });
    ws.addImage(logoId, {
      tl: { col: 1.0, row: 0.35 },
      br: { col: 5.85, row: 2.65 },
      editAs: 'oneCell',
    });
  }

  // 2. 중앙 상단 타이틀 박스 (원본 N2:Z4 은색 그라데이션 박스)
  setMergedBox(ws, 'N2:Z4', 2, 14, 4, 26, {
    value: tpl.doc_title || '견     적     서',
    font: dotum(22, true),
    alignment: { horizontal: 'center', vertical: 'middle' },
    fill: FILL_TITLE_GRADIENT,
    borderMode: 'outer',
  });

  // 3. 우측 상단 수신자 / 전화 / 팩스 (원본 AC1:AJ3)
  const topRightMeta = [
    [1, '수신자:', full.contact_name || ''],
    [2, '전   화:', formatPhoneNumber(full.contact_phone || '')],
    [3, '팩   스:', ''],
  ];
  for (const [r, label, val] of topRightMeta) {
    setMergedBox(ws, `AC${r}:AE${r}`, r, 29, r, 31, {
      value: label,
      font: dotum(10, false),
      alignment: { horizontal: 'right', vertical: 'middle' },
    });
    setMergedBox(ws, `AF${r}:AJ${r}`, r, 32, r, 36, {
      value: val,
      font: dotum(10, false),
      alignment: { horizontal: 'left', vertical: 'middle' },
    });
  }

  // 4. 좌측 문서번호 / 작성일 (원본 B5:C5, D5:J5 / B6:C6, D6:J6)
  setMergedBox(ws, 'B5:C5', 5, 2, 5, 3, {
    value: 'N  O :',
    font: dotum(10, false),
    alignment: { horizontal: 'right', vertical: 'middle' },
  });
  setMergedBox(ws, 'D5:M5', 5, 4, 5, 13, {
    value: full.estimate_no || '',
    font: dotum(10, true),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });
  setMergedBox(ws, 'B6:C6', 6, 2, 6, 3, {
    value: 'DATE :',
    font: dotum(10, false),
    alignment: { horizontal: 'right', vertical: 'middle' },
  });
  setMergedBox(ws, 'D6:M6', 6, 4, 6, 13, {
    value: full.issue_date || '',
    font: dotum(10, true),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });

  // 5. 중앙 수신처 + 귀중 + 하기와 같이 견적합니다 (원본 O6:V6 밑줄, W6:X6 귀중, O8)
  setMergedBox(ws, 'O6:V6', 6, 15, 6, 22, {
    value: full.client_name || full.site_name || '',
    font: dotum(14, true),
    alignment: { horizontal: 'center', vertical: 'middle' },
    borderMode: 'bottom',
  });
  setMergedBox(ws, 'W6:X6', 6, 23, 6, 24, {
    value: tpl.recipient_suffix || '귀중',
    font: dotum(10, false),
    alignment: { horizontal: 'center', vertical: 'middle' },
  });
  setMergedBox(ws, 'O8:X8', 8, 15, 8, 24, {
    value: tpl.greeting_text || '하기와 같이 견적합니다',
    font: dotum(10, false),
    alignment: { horizontal: 'center', vertical: 'middle' },
  });

  // 6. 우측 공급자 블록 (원본 AC5:AJ11 영역, 흰색 배경 · 주소 아래 전화번호 제외)
  applyBoxStyle(ws, 5, 29, 11, 36, { fill: FILL_WHITE });

  setMergedBox(ws, 'AD5:AJ6', 5, 30, 6, 36, {
    value: full.entity_name || '',
    font: dotum(10, true),
    alignment: { horizontal: 'center', vertical: 'middle' },
    fill: FILL_WHITE,
  });

  // 주소 (7~9행 병합 + 자동 줄바꿈, 주소 아래 전화번호 삭제)
  const addrLen = String(full.entity_address || '').length;
  setMergedBox(ws, 'AD7:AJ9', 7, 30, 9, 36, {
    value: full.entity_address || '',
    font: dotum(addrLen > 32 ? 9 : 10, true),
    alignment: { horizontal: 'center', vertical: 'middle', wrapText: true },
    fill: FILL_WHITE,
  });

  // 사업자번호 (10행)
  setMergedBox(ws, 'AD10:AJ10', 10, 30, 10, 36, {
    value: full.entity_biz_no ? `사업자번호 : ${full.entity_biz_no}` : '',
    font: dotum(10, true),
    alignment: { horizontal: 'center', vertical: 'middle' },
    fill: FILL_WHITE,
  });

  // 대표자 + 印 (11행)
  setMergedBox(ws, 'AD11:AI11', 11, 30, 11, 35, {
    value: full.entity_ceo ? `대표  ${formatSpacedName(full.entity_ceo)}` : '대표',
    font: dotum(10, true),
    alignment: { horizontal: 'center', vertical: 'middle' },
    fill: FILL_WHITE,
  });
  setMergedBox(ws, 'AJ11:AJ11', 11, 36, 11, 36, {
    value: '印',
    font: dotum(10, true),
    alignment: { horizontal: 'center', vertical: 'middle' },
    fill: FILL_WHITE,
  });

  // 등록된 사업자 직인 이미지가 있으면 印 위에 자동 오버레이
  const stampAbs = resolveStampAbsolutePath(full.entity_stamp_path);
  if (stampAbs) {
    const ext = getImageExtension(stampAbs);
    if (ext) {
      const stampId = wb.addImage({
        buffer: fs.readFileSync(stampAbs),
        extension: ext,
      });
      ws.addImage(stampId, {
        tl: { col: 34.1, row: 8.6 },
        br: { col: 36.2, row: 12.2 },
        editAs: 'oneCell',
      });
    }
  }

  // 7. 좌측 담당자 (원본 B11:D11 + E11:M11)
  const mgrName = full.entity_manager || full.site_manager_name || '';
  const mgrPhone = formatPhoneNumber(full.entity_manager_phone || '');
  const mgrText = [mgrName, mgrPhone].filter(Boolean).join(' ');
  setMergedBox(ws, 'B11:D11', 11, 2, 11, 4, {
    value: '※담당자 :',
    font: dotum(10, true),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });
  setMergedBox(ws, 'E11:N11', 11, 5, 11, 14, {
    value: mgrText,
    font: dotum(10, false),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });

  // 8. 중앙 금액 (원본 O11 한글금액, P12~AC12 (₩금액) (VAT별도) — 억 단위 ### 방지)
  const vatLabel = full.vat_mode === 'excluded' ? '(VAT별도)' : '(VAT포함)';
  setMergedBox(ws, 'O11:AC11', 11, 15, 11, 29, {
    value: {
      formula: `"金額:一金 "&NUMBERSTRING(AF${totalRowStart},1)&"원정"`,
      result: `金額:一金 ${s.koreanAmount}원정`,
    },
    font: dotum(10, true),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });
  setMergedBox(ws, 'P12:P12', 12, 16, 12, 16, {
    value: '(',
    font: dotum(10, false),
    alignment: { horizontal: 'right', vertical: 'middle' },
  });
  setMergedBox(ws, 'Q12:V12', 12, 17, 12, 22, {
    value: { formula: `AF${totalRowStart}`, result: s.finalBaseAmount },
    font: dotum(10, false),
    alignment: { horizontal: 'center', vertical: 'middle' },
    numFmt: '"₩"#,##0',
  });
  setMergedBox(ws, 'W12:W12', 12, 23, 12, 23, {
    value: ')',
    font: dotum(10, false),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });
  setMergedBox(ws, 'X12:AC12', 12, 24, 12, 29, {
    value: { formula: `AI${totalRowStart}`, result: vatLabel },
    font: dotum(10, true),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });

  // 9. 공사명 및 단위 (원본 A14, AJ14)
  setMergedBox(ws, 'A14:AE14', 14, 1, 14, 31, {
    value: `${tpl.project_prefix || '◎공사명 : '}${full.site_name || ''}`,
    font: dotum(10, true),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });
  setMergedBox(ws, 'AF14:AJ14', 14, 32, 14, 36, {
    value: tpl.unit_label || '(단위 : 원)',
    font: dotum(10, true),
    alignment: { horizontal: 'right', vertical: 'middle' },
  });

  // 10. 내역 요약표 헤더 (원본 15~16행, 2행 2단 구조)
  const hdrStyle = {
    font: dotum(10, true),
    alignment: { horizontal: 'center', vertical: 'middle' },
    fill: fillHeader,
    borderMode: 'all',
  };
  setMergedBox(ws, 'A15:C16', 15, 1, 16, 3, { ...hdrStyle, value: '품  명' });
  setMergedBox(ws, 'D15:F16', 15, 4, 16, 6, { ...hdrStyle, value: '규격' });
  setMergedBox(ws, 'G15:H16', 15, 7, 16, 8, { ...hdrStyle, value: '단위' });
  setMergedBox(ws, 'I15:J16', 15, 9, 16, 10, { ...hdrStyle, value: '수량' });

  setMergedBox(ws, 'K15:P15', 15, 11, 15, 16, { ...hdrStyle, value: '재료비' });
  setMergedBox(ws, 'K16:M16', 16, 11, 16, 13, { ...hdrStyle, value: '단  가' });
  setMergedBox(ws, 'N16:P16', 16, 14, 16, 16, { ...hdrStyle, value: '금  액' });

  setMergedBox(ws, 'Q15:V15', 15, 17, 15, 22, { ...hdrStyle, value: '노무비' });
  setMergedBox(ws, 'Q16:S16', 16, 17, 16, 19, { ...hdrStyle, value: '단  가' });
  setMergedBox(ws, 'T16:V16', 16, 20, 16, 22, { ...hdrStyle, value: '금  액' });

  setMergedBox(ws, 'W15:AB15', 15, 23, 15, 28, { ...hdrStyle, value: '경  비' });
  setMergedBox(ws, 'W16:Y16', 16, 23, 16, 25, { ...hdrStyle, value: '단  가' });
  setMergedBox(ws, 'Z16:AB16', 16, 26, 16, 28, { ...hdrStyle, value: '금  액' });

  setMergedBox(ws, 'AC15:AH15', 15, 29, 15, 34, { ...hdrStyle, value: '합  계' });
  setMergedBox(ws, 'AC16:AE16', 16, 29, 16, 31, { ...hdrStyle, value: '단  가' });
  setMergedBox(ws, 'AF16:AH16', 16, 32, 16, 34, { ...hdrStyle, value: '금  액' });

  setMergedBox(ws, 'AI15:AJ16', 15, 35, 16, 36, { ...hdrStyle, value: '비고' });

  // 공통 데이터 행 빌더 (17~19 냉난방기 / 21~23 전열교환기)
  const buildTradeBlock = (startRow, tradeLabel, tradeSummary, refInfo = {}) => {
    const rEquip = startRow;
    const rInst = startRow + 1;
    const rSub = startRow + 2;

    // 품명 3행 세로 병합 (A:C)
    setMergedBox(ws, `A${rEquip}:C${rSub}`, rEquip, 1, rSub, 3, {
      value: tradeLabel,
      font: dotum(10, true),
      alignment: { horizontal: 'center', vertical: 'middle', wrapText: true },
      borderMode: 'outer',
    });

    const writeDetailRow = (r, specText, matVal, labVal, expVal, totalResult, remarkText) => {
      setMergedBox(ws, `D${r}:F${r}`, r, 4, r, 6, { value: specText, font: dotum(10, true), alignment: { horizontal: 'center', vertical: 'middle' }, borderMode: 'all' });
      setMergedBox(ws, `G${r}:H${r}`, r, 7, r, 8, { value: '식', font: dotum(10, true), alignment: { horizontal: 'center', vertical: 'middle' }, borderMode: 'all' });
      setMergedBox(ws, `I${r}:J${r}`, r, 9, r, 10, { value: 1, font: dotum(10, true), alignment: { horizontal: 'center', vertical: 'middle' }, numFmt: ACCT_FMT, borderMode: 'all' });

      setMergedBox(ws, `K${r}:M${r}`, r, 11, r, 13, { value: null, font: dotum(10, true), alignment: { horizontal: 'right', vertical: 'middle' }, numFmt: ACCT_FMT, borderMode: 'all' });
      setMergedBox(ws, `N${r}:P${r}`, r, 14, r, 16, { value: matVal, font: dotum(10, true), alignment: { horizontal: 'right', vertical: 'middle' }, numFmt: ACCT_FMT, borderMode: 'all' });

      setMergedBox(ws, `Q${r}:S${r}`, r, 17, r, 19, { value: null, font: dotum(10, true), alignment: { horizontal: 'right', vertical: 'middle' }, numFmt: ACCT_FMT, borderMode: 'all' });
      setMergedBox(ws, `T${r}:V${r}`, r, 20, r, 22, { value: labVal, font: dotum(10, true), alignment: { horizontal: 'right', vertical: 'middle' }, numFmt: ACCT_FMT, borderMode: 'all' });

      setMergedBox(ws, `W${r}:Y${r}`, r, 23, r, 25, { value: null, font: dotum(10, true), alignment: { horizontal: 'right', vertical: 'middle' }, numFmt: ACCT_FMT, borderMode: 'all' });
      setMergedBox(ws, `Z${r}:AB${r}`, r, 26, r, 28, { value: expVal, font: dotum(10, true), alignment: { horizontal: 'right', vertical: 'middle' }, numFmt: ACCT_FMT, borderMode: 'all' });

      setMergedBox(ws, `AC${r}:AE${r}`, r, 29, r, 31, { value: null, font: dotum(10, true), alignment: { horizontal: 'right', vertical: 'middle' }, numFmt: ACCT_FMT, borderMode: 'all' });
      setMergedBox(ws, `AF${r}:AH${r}`, r, 32, r, 34, {
        value: { formula: `N${r}+T${r}+Z${r}`, result: totalResult },
        font: dotum(10, true),
        alignment: { horizontal: 'right', vertical: 'middle' },
        numFmt: ACCT_FMT,
        borderMode: 'all',
      });

      setMergedBox(ws, `AI${r}:AJ${r}`, r, 35, r, 36, {
        value: remarkText,
        font: dotum(10, false),
        alignment: { horizontal: 'center', vertical: 'middle' },
        borderMode: 'all',
      });
    };

    const sheetPrefix = refInfo.sheetName ? `'${refInfo.sheetName}'!` : null;
    const eqMatVal = sheetPrefix && refInfo.equipSubRow
      ? { formula: `${sheetPrefix}F${refInfo.equipSubRow}`, result: tradeSummary.equipment }
      : (tradeSummary.equipment || 0);
    const instMatVal = sheetPrefix && refInfo.installSubRow
      ? { formula: `${sheetPrefix}F${refInfo.installSubRow}`, result: tradeSummary.installMaterial }
      : (tradeSummary.installMaterial || 0);
    const instLabVal = sheetPrefix && refInfo.installSubRow
      ? { formula: `${sheetPrefix}H${refInfo.installSubRow}`, result: tradeSummary.installLabor }
      : (tradeSummary.installLabor || 0);
    const instExpVal = sheetPrefix && refInfo.installSubRow
      ? { formula: `${sheetPrefix}J${refInfo.installSubRow}`, result: tradeSummary.installExpense }
      : (tradeSummary.installExpense || 0);

    writeDetailRow(
      rEquip,
      tpl.equip_row_label || '장비대',
      eqMatVal,
      null,
      null,
      tradeSummary.equipment || 0,
      tradeSummary.equipment > 0 ? (tpl.ref_note_label || '-내역참조') : ''
    );
    writeDetailRow(
      rInst,
      tpl.install_row_label || '설치비',
      instMatVal,
      instLabVal,
      instExpVal,
      tradeSummary.installTotal || 0,
      tradeSummary.installTotal > 0 ? (tpl.ref_note_label || '-내역참조') : ''
    );

    // 소계 행
    const subStyle = { font: dotum(10, true), fill: fillSubtotal, borderMode: 'all' };
    setMergedBox(ws, `D${rSub}:F${rSub}`, rSub, 4, rSub, 6, { ...subStyle, value: tpl.subtotal_row_label || '합  계', alignment: { horizontal: 'center', vertical: 'middle' } });
    setMergedBox(ws, `G${rSub}:H${rSub}`, rSub, 7, rSub, 8, { ...subStyle, value: '식', alignment: { horizontal: 'center', vertical: 'middle' } });
    setMergedBox(ws, `I${rSub}:J${rSub}`, rSub, 9, rSub, 10, { ...subStyle, value: 1, alignment: { horizontal: 'center', vertical: 'middle' }, numFmt: ACCT_FMT });
    setMergedBox(ws, `K${rSub}:M${rSub}`, rSub, 11, rSub, 13, { ...subStyle, value: null, numFmt: ACCT_FMT });
    setMergedBox(ws, `N${rSub}:P${rSub}`, rSub, 14, rSub, 16, { ...subStyle, value: null, numFmt: ACCT_FMT });
    setMergedBox(ws, `Q${rSub}:S${rSub}`, rSub, 17, rSub, 19, { ...subStyle, value: null, numFmt: ACCT_FMT });
    setMergedBox(ws, `T${rSub}:V${rSub}`, rSub, 20, rSub, 22, { ...subStyle, value: null, numFmt: ACCT_FMT });
    setMergedBox(ws, `W${rSub}:Y${rSub}`, rSub, 23, rSub, 25, { ...subStyle, value: null, numFmt: ACCT_FMT });
    setMergedBox(ws, `Z${rSub}:AB${rSub}`, rSub, 26, rSub, 28, { ...subStyle, value: null, numFmt: ACCT_FMT });
    setMergedBox(ws, `AC${rSub}:AE${rSub}`, rSub, 29, rSub, 31, { ...subStyle, value: null, numFmt: ACCT_FMT });
    setMergedBox(ws, `AF${rSub}:AH${rSub}`, rSub, 32, rSub, 34, {
      ...subStyle,
      value: { formula: `SUM(AF${rEquip}:AH${rInst})`, result: tradeSummary.total || 0 },
      alignment: { horizontal: 'right', vertical: 'middle' },
      numFmt: ACCT_FMT,
    });
    setMergedBox(ws, `AI${rSub}:AJ${rSub}`, rSub, 35, rSub, 36, { ...subStyle, value: null, alignment: { horizontal: 'center', vertical: 'middle' } });
  };

  // 11. 냉난방기 설치공사 (17~19행)
  buildTradeBlock(17, tpl.hvac_trade_label || '냉난방기\n설치공사', s.hvac, detailRefs.hvac);

  // 12. 전열교환기 설치공사 (전열교환 내역이 있는 경우에만 20행 구분행 + 21~23행 표기)
  if (hasErv) {
    setMergedBox(ws, 'A20:AJ20', 20, 1, 20, 36, { value: null, borderMode: 'outer' });
    buildTradeBlock(21, tpl.erv_trade_label || '전열교환기\n설치공사', s.erv, detailRefs.erv);
  }

  // 13. 소비자 DC 별도행 (있는 경우) + 합계 전 빈 구분행
  if (hasSeparateNego) {
    const rDc = dcRow;
    const redFont = dotum(10, true, { color: { argb: 'FFB91C1C' } });
    setMergedBox(ws, `A${rDc}:C${rDc}`, rDc, 1, rDc, 3, { value: '소비자 DC', font: redFont, alignment: { horizontal: 'center', vertical: 'middle' }, borderMode: 'all' });
    setMergedBox(ws, `D${rDc}:F${rDc}`, rDc, 4, rDc, 6, { value: full.nego_reason || '특별할인', font: dotum(10, false, { color: { argb: 'FFB91C1C' } }), alignment: { horizontal: 'center', vertical: 'middle' }, borderMode: 'all' });
    setMergedBox(ws, `G${rDc}:H${rDc}`, rDc, 7, rDc, 8, { value: '식', font: redFont, alignment: { horizontal: 'center', vertical: 'middle' }, borderMode: 'all' });
    setMergedBox(ws, `I${rDc}:J${rDc}`, rDc, 9, rDc, 10, { value: 1, font: redFont, alignment: { horizontal: 'center', vertical: 'middle' }, numFmt: ACCT_FMT, borderMode: 'all' });
    setMergedBox(ws, `K${rDc}:M${rDc}`, rDc, 11, rDc, 13, { value: null, borderMode: 'all' });
    setMergedBox(ws, `N${rDc}:P${rDc}`, rDc, 14, rDc, 16, { value: null, borderMode: 'all' });
    setMergedBox(ws, `Q${rDc}:S${rDc}`, rDc, 17, rDc, 19, { value: null, borderMode: 'all' });
    setMergedBox(ws, `T${rDc}:V${rDc}`, rDc, 20, rDc, 22, { value: null, borderMode: 'all' });
    setMergedBox(ws, `W${rDc}:Y${rDc}`, rDc, 23, rDc, 25, { value: null, borderMode: 'all' });
    setMergedBox(ws, `Z${rDc}:AB${rDc}`, rDc, 26, rDc, 28, { value: null, borderMode: 'all' });
    setMergedBox(ws, `AC${rDc}:AE${rDc}`, rDc, 29, rDc, 31, { value: null, borderMode: 'all' });
    setMergedBox(ws, `AF${rDc}:AH${rDc}`, rDc, 32, rDc, 34, { value: -s.negoDiscount, font: redFont, alignment: { horizontal: 'right', vertical: 'middle' }, numFmt: ACCT_FMT, borderMode: 'all' });
    setMergedBox(ws, `AI${rDc}:AJ${rDc}`, rDc, 35, rDc, 36, { value: '특별할인', font: redFont, alignment: { horizontal: 'center', vertical: 'middle' }, borderMode: 'all' });
  }
  setMergedBox(ws, `A${sepBeforeTotalRow}:AJ${sepBeforeTotalRow}`, sepBeforeTotalRow, 1, sepBeforeTotalRow, 36, { value: null, borderMode: 'outer' });

  // 14. 총 합계 행 (2행 세로 병합)
  const totStyle = { font: dotum(10, true), fill: fillHeader, borderMode: 'all' };
  const t1 = totalRowStart;
  const t2 = totalRowEnd;
  setMergedBox(ws, `A${t1}:F${t2}`, t1, 1, t2, 6, { ...totStyle, value: tpl.grand_total_label || '[ 합  계 ]', alignment: { horizontal: 'center', vertical: 'middle' } });
  setMergedBox(ws, `G${t1}:H${t2}`, t1, 7, t2, 8, { ...totStyle, value: null, alignment: { horizontal: 'center', vertical: 'middle' } });
  setMergedBox(ws, `I${t1}:J${t2}`, t1, 9, t2, 10, { ...totStyle, value: null, alignment: { horizontal: 'center', vertical: 'middle' } });
  setMergedBox(ws, `K${t1}:M${t2}`, t1, 11, t2, 13, { ...totStyle, value: null, alignment: { horizontal: 'right', vertical: 'middle' } });
  setMergedBox(ws, `N${t1}:P${t2}`, t1, 14, t2, 16, {
    ...totStyle,
    value: { formula: `SUM(N17:P${lastTradeEndRow})`, result: s.totalMaterial },
    alignment: { horizontal: 'right', vertical: 'middle' },
    numFmt: ACCT_FMT,
  });
  setMergedBox(ws, `Q${t1}:S${t2}`, t1, 17, t2, 19, { ...totStyle, value: null, alignment: { horizontal: 'right', vertical: 'middle' } });
  setMergedBox(ws, `T${t1}:V${t2}`, t1, 20, t2, 22, {
    ...totStyle,
    value: { formula: `SUM(T17:V${lastTradeEndRow})`, result: s.totalLabor },
    alignment: { horizontal: 'right', vertical: 'middle' },
    numFmt: ACCT_FMT,
  });
  setMergedBox(ws, `W${t1}:Y${t2}`, t1, 23, t2, 25, { ...totStyle, value: null, alignment: { horizontal: 'right', vertical: 'middle' } });
  setMergedBox(ws, `Z${t1}:AB${t2}`, t1, 26, t2, 28, {
    ...totStyle,
    value: { formula: `SUM(Z17:AB${lastTradeEndRow})`, result: s.totalExpense },
    alignment: { horizontal: 'right', vertical: 'middle' },
    numFmt: ACCT_FMT,
  });
  setMergedBox(ws, `AC${t1}:AE${t2}`, t1, 29, t2, 31, { ...totStyle, value: null, alignment: { horizontal: 'right', vertical: 'middle' } });

  const sumCells = ['AF19'];
  if (hasErv) sumCells.push('AF23');
  if (hasSeparateNego) sumCells.push(`AF${dcRow}`);
  let sumExpr = `SUM(${sumCells.join(',')})`;
  if (!hasSeparateNego && s.negoDiscount > 0) {
    sumExpr = `${sumExpr}-${s.negoDiscount}`;
  }
  const grandFormula = full.round_down_10k ? `ROUNDDOWN(${sumExpr},-4)` : sumExpr;

  setMergedBox(ws, `AF${t1}:AH${t2}`, t1, 32, t2, 34, {
    ...totStyle,
    value: { formula: grandFormula, result: s.finalBaseAmount },
    alignment: { horizontal: 'right', vertical: 'middle' },
    numFmt: ACCT_FMT,
  });
  setMergedBox(ws, `AI${t1}:AJ${t2}`, t1, 35, t2, 36, {
    ...totStyle,
    value: vatLabel,
    alignment: { horizontal: 'center', vertical: 'middle' },
  });

  // 15. 하단 견적 조건 및 특기사항
  setMergedBox(ws, `A${footerStart}:AE${footerStart}`, footerStart, 1, footerStart, 31, {
    value: `${tpl.delivery_label || '1. 납  기 (Time of Delivery) :'} ${full.delivery_term || tpl.default_delivery_term || '별도협의'}`,
    font: dotum(10, false),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });
  setMergedBox(ws, `AF${footerStart}:AJ${footerStart}`, footerStart, 32, footerStart, 36, {
    value: full.round_down_10k ? '-만단위미만절사' : '',
    font: dotum(10, false),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });

  setMergedBox(ws, `A${footerStart + 1}:AJ${footerStart + 1}`, footerStart + 1, 1, footerStart + 1, 36, {
    value: `${tpl.payment_label || '2. 지불 조건 (Terms of Payment) :'} ${full.payment_term || tpl.default_payment_term || '별도협의'}`,
    font: dotum(10, false),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });
  setMergedBox(ws, `A${footerStart + 2}:AJ${footerStart + 2}`, footerStart + 2, 1, footerStart + 2, 36, {
    value: `${tpl.destination_label || '3. 인도 장소 (Destination) :'} ${full.destination || full.site_address || ''}`,
    font: dotum(10, false),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });
  setMergedBox(ws, `A${footerStart + 3}:AJ${footerStart + 3}`, footerStart + 3, 1, footerStart + 3, 36, {
    value: tpl.remarks_label || '4. 기  타 (Remarks) :',
    font: dotum(10, false),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });

  remarks.forEach((rm, idx) => {
    const r = footerStart + 4 + idx;
    setMergedBox(ws, `B${r}:AJ${r}`, r, 2, r, 36, {
      value: rm,
      font: dotum(10, idx < 3),
      alignment: { horizontal: 'left', vertical: 'middle', wrapText: true },
    });
    let w = 0;
    for (const ch of String(rm || '')) w += /[^\x00-\x7F]/.test(ch) ? 1.95 : 1.02;
    const lines = Math.max(1, Math.ceil(w / 128));
    if (lines > 1) ws.getRow(r).height = lines * 15 + 6;
  });

  extraFooterLines.forEach((ln, idx) => {
    const r = footerStart + 4 + remarks.length + idx;
    setMergedBox(ws, `B${r}:AJ${r}`, r, 2, r, 36, {
      value: ln,
      font: dotum(10, false),
      alignment: { horizontal: 'left', vertical: 'middle', wrapText: true },
    });
  });

  const thankRow = footerStart + 5 + remarks.length + extraFooterLines.length;
  setMergedBox(ws, `M${thankRow}:W${thankRow}`, thankRow, 13, thankRow, 23, {
    value: tpl.closing_text || '- 감사합니다 -',
    font: dotum(10, false),
    alignment: { horizontal: 'left', vertical: 'middle' },
  });

  return ws;
}

/**
 * 냉난방/전열교환기 내역서 시트 생성 후, 갑지 금액 셀을 각 내역서 소계 행과 live Excel 수식으로 연결
 */
export function linkGapjiDetailFormulas(wsGapji, full, detailRefs = {}) {
  const s = full.summary;
  const applyTradeLinks = (startRow, tradeSummary, refInfo) => {
    if (!refInfo || !refInfo.sheetName) return;
    const prefix = `'${refInfo.sheetName}'!`;
    if (refInfo.equipSubRow) {
      wsGapji.getCell(startRow, 14).value = {
        formula: `${prefix}F${refInfo.equipSubRow}`,
        result: tradeSummary.equipment || 0,
      };
    }
    if (refInfo.installSubRow) {
      wsGapji.getCell(startRow + 1, 14).value = {
        formula: `${prefix}F${refInfo.installSubRow}`,
        result: tradeSummary.installMaterial || 0,
      };
      wsGapji.getCell(startRow + 1, 20).value = {
        formula: `${prefix}H${refInfo.installSubRow}`,
        result: tradeSummary.installLabor || 0,
      };
      wsGapji.getCell(startRow + 1, 26).value = {
        formula: `${prefix}J${refInfo.installSubRow}`,
        result: tradeSummary.installExpense || 0,
      };
    }
  };
  applyTradeLinks(17, s.hvac, detailRefs.hvac);
  if ((s.erv?.total || 0) > 0) {
    applyTradeLinks(21, s.erv, detailRefs.erv);
  }
}
