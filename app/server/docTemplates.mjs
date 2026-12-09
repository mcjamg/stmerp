import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DEFAULT_REMARKS } from './calcEngine.mjs';
import { UPLOADS_DIR } from './db.mjs';

export const VALID_DOC_TYPES = ['estimate', 'detail', 'contract'];

export const DEFAULT_CONTRACT_CLAUSES = [
  '제1조(목적) 본 계약은 도급인이 수급인에게 위 공사를 도급하고, 수급인이 최종확정 견적서 및 설계도서에 따라 공사를 완성하여 인도하며 도급인이 그 대가를 지급함에 관한 제반 사항을 정한다.',
  '제2조(공사범위 및 제외공사) 공사 범위는 첨부된 최종확정 견적 내역서에 의하며, 메인 전기 간선공사·천장 타공·점검구·건축 천공 등 별도 표기된 제외공사는 도급인 부담으로 한다.',
  '제3조(설계변경 및 추가공사) 도급인의 요청 또는 현장 여건 변경으로 장비·배관·덕트 물량이 증감하는 경우, 쌍방 합의된 추가견적 금액으로 도급금액을 조정한다.',
  '제4조(대금지급 및 소유권 유보) 도급인은 약정된 기일에 공사대금을 지급하여야 하며, 장비 납품 전 중도금 미지급 시 수급인은 장비 반입을 보류할 수 있다. 대금 완납 전까지 납품 장비의 소유권은 수급인에게 유보된다.',
  '제5조(시운전 및 준공) 수급인은 설치 완료 후 시운전을 실시하여 정상 가동을 확인한 뒤 도급인에게 인도하며, 도급인은 정당한 사유 없이 인수를 지체할 수 없다.',
  '제6조(하자보수) 수급인은 준공일로부터 약정된 하자담보기간 내에 시공상 하자로 발생한 고장을 무상 보수한다. 단, 사용자 과실·천재지변·정기 필터 미청소로 인한 고장은 제외한다.',
  '제7조(계약의 해제·해지 및 분쟁해결) 일방의 중대한 계약 위반 시 7일 이상의 최고 후 계약을 해제할 수 있으며, 본 계약과 관련한 분쟁은 수급인 소재지 관할 법원으로 한다.',
];

export const DEFAULT_TEMPLATES = {
  estimate: {
    show_cover: true,
    cover_title: '견    적    서',
    cover_subtitle: 'ESTIMATE',
    cover_project_prefix: '◎ 공사명 : ',
    show_lg_logo: true,
    custom_logo_path: '',
    doc_title: '견     적     서',
    recipient_suffix: '귀중',
    greeting_text: '하기와 같이 견적합니다',
    project_prefix: '◎공사명 : ',
    unit_label: '(단위 : 원)',
    hvac_trade_label: '냉난방기\n설치공사',
    erv_trade_label: '전열교환기\n설치공사',
    equip_row_label: '장비대',
    install_row_label: '설치비',
    subtotal_row_label: '합  계',
    grand_total_label: '[ 합  계 ]',
    ref_note_label: '-내역참조',
    delivery_label: '1. 납  기 (Time of Delivery) :',
    default_delivery_term: '별도협의',
    payment_label: '2. 지불 조건 (Terms of Payment) :',
    default_payment_term: '계약금 30% / 중도금(장비납품 전) 60% / 잔금(시운전 후) 10%',
    destination_label: '3. 인도 장소 (Destination) :',
    remarks_label: '4. 기  타 (Remarks) :',
    default_remarks: [...DEFAULT_REMARKS],
    closing_text: '- 감사합니다 -',
    extra_header_note: '',
    extra_footer_lines: [],
    header_bg_color: '#BFBFBF',
    subtotal_bg_color: '#D9D9D9',
  },
  detail: {
    hvac_sheet_title: '냉난방 내역서',
    erv_sheet_title: '전열교환기 내역서',
    project_prefix: '◎공사명 : ',
    unit_label: '(단위 : 원)',
    col_item_name: '품   명',
    col_spec: '규격',
    col_unit: '단위',
    col_qty: '수량',
    col_material: '재료비',
    col_labor: '노무비',
    col_expense: '경  비',
    col_total: '합  계',
    col_unit_price: '단  가',
    col_amount: '금  액',
    col_remarks: '비고',
    section_equip_title: '1. 장비대',
    section_equip_subtotal: '1. 장비대 소계 (합산)',
    section_install_title: '2. 시공비 (설치비)',
    section_material_subtotal: '시공 자재비 소계',
    section_labor_title: '노무비 및 경비 (에어컨 인건비 · 덕트 인건비 구분)',
    section_labor_subtotal: '노무비 · 경비 소계',
    section_install_subtotal: '2. 시공비(설치비) 소계 (합산)',
    grand_total_label: '[ 총  합  계 ]',
    header_bg_color: '#1E3A8A',
    header_text_color: '#FFFFFF',
    section_bg_color: '#DBEAFE',
    subtotal_bg_color: '#EFF6FF',
    footer_notes: [],
  },
  contract: {
    doc_title: '표 준 공 사 도 급 계 약 서',
    preamble_template:
      '발주자 {발주자}(이하 "도급인"이라 한다)와 수급자 {수급자}(이하 "수급인"이라 한다)은 아래와 같이 시스템에어컨(공조설비) 설치공사 도급계약을 체결하고 신의성실에 따라 이를 이행한다.',
    work_name_suffix: '시스템에어컨 설치공사',
    label_work_name: '1. 공 사 명',
    label_work_place: '2. 공사장소',
    label_work_period: '3. 공사기간',
    label_base_amount: '4. 기본 도급액',
    label_total_amount: '5. 총 도급금액',
    label_payment_terms: '6. 대금 지급 조건',
    clauses_title: '표준공사도급계약 일반조건',
    clauses: [...DEFAULT_CONTRACT_CLAUSES],
    default_special_terms: [],
    closing_statement:
      '위 계약의 성립을 증명하기 위하여 계약서 2통을 작성하여 도급인과 수급인이 기명날인 후 각 1통씩 보관한다.',
    sign_date_label: '계약 체결일',
    party_a_title: '도급인 (발주자 / 갑)',
    party_b_title: '수급인 (시공자 / 을)',
  },
};

export const DOC_TYPE_LABELS = {
  estimate: '견적서 양식 (표지·갑지)',
  detail: '내역서 양식 (상세 내역서)',
  contract: '계약서 양식 (표준공사도급계약서)',
};

function sanitizeHexColor(val, fallback) {
  const s = String(val || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toUpperCase();
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toUpperCase()}`;
  if (/^[0-9a-fA-F]{8}$/.test(s)) return `#${s.slice(2).toUpperCase()}`;
  return fallback;
}

export function normalizeHexToArgb(hex, fallbackArgb = 'FFBFBFBF') {
  const clean = String(hex || '').replace(/^#/, '').trim();
  if (/^[0-9a-fA-F]{6}$/.test(clean)) return `FF${clean.toUpperCase()}`;
  if (/^[0-9a-fA-F]{8}$/.test(clean)) return clean.toUpperCase();
  return fallbackArgb;
}

export function sanitizeTemplateConfig(docType, raw = {}) {
  const def = DEFAULT_TEMPLATES[docType];
  if (!def) return {};
  const out = {};
  for (const [k, defVal] of Object.entries(def)) {
    const incoming = raw?.[k];
    if (incoming === undefined || incoming === null) {
      out[k] = Array.isArray(defVal) ? [...defVal] : defVal;
    } else if (Array.isArray(defVal)) {
      out[k] = Array.isArray(incoming)
        ? incoming.map((x) => String(x ?? '').trim()).filter(Boolean)
        : String(incoming)
            .split(/\r?\n/)
            .map((x) => x.trim())
            .filter(Boolean);
    } else if (typeof defVal === 'boolean') {
      out[k] = Boolean(incoming);
    } else if (k.endsWith('_color')) {
      out[k] = sanitizeHexColor(incoming, defVal);
    } else {
      out[k] = String(incoming);
    }
  }
  return out;
}

export function getTemplate(db, docType) {
  if (!VALID_DOC_TYPES.includes(docType)) {
    throw new Error(`지원하지 않는 문서 양식 종류입니다: ${docType}`);
  }
  const row = db.prepare('SELECT * FROM document_templates WHERE doc_type = ?').get(docType);
  let savedConfig = {};
  if (row?.config_json) {
    try {
      savedConfig = JSON.parse(row.config_json);
    } catch {
      savedConfig = {};
    }
  }
  return {
    doc_type: docType,
    label: DOC_TYPE_LABELS[docType],
    template_name: row?.template_name || DOC_TYPE_LABELS[docType],
    source_filename: row?.source_filename || '',
    source_file_path: row?.source_file_path || '',
    source_ext: row?.source_ext || '',
    is_customized: Boolean(row),
    config: sanitizeTemplateConfig(docType, savedConfig),
    extracted_text: row?.extracted_text || '',
    updated_by: row?.updated_by || '',
    updated_at: row?.updated_at || '',
  };
}

export function getAllTemplates(db) {
  return {
    estimate: getTemplate(db, 'estimate'),
    detail: getTemplate(db, 'detail'),
    contract: getTemplate(db, 'contract'),
  };
}

export function saveTemplate(db, docType, { config, templateName, sourceFilename, sourceFilePath, sourceExt, extractedText, updatedBy } = {}) {
  if (!VALID_DOC_TYPES.includes(docType)) {
    throw new Error(`지원하지 않는 문서 양식 종류입니다: ${docType}`);
  }
  const existing = db.prepare('SELECT * FROM document_templates WHERE doc_type = ?').get(docType);
  let prevConfig = {};
  if (existing?.config_json) {
    try { prevConfig = JSON.parse(existing.config_json); } catch {}
  }
  const merged = sanitizeTemplateConfig(docType, { ...prevConfig, ...(config || {}) });

  db.prepare(`
    INSERT INTO document_templates (
      doc_type, template_name, source_filename, source_file_path, source_ext,
      config_json, extracted_text, updated_by, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'))
    ON CONFLICT(doc_type) DO UPDATE SET
      template_name = excluded.template_name,
      source_filename = excluded.source_filename,
      source_file_path = excluded.source_file_path,
      source_ext = excluded.source_ext,
      config_json = excluded.config_json,
      extracted_text = excluded.extracted_text,
      updated_by = excluded.updated_by,
      updated_at = datetime('now','localtime')
  `).run(
    docType,
    templateName ?? existing?.template_name ?? DOC_TYPE_LABELS[docType],
    sourceFilename ?? existing?.source_filename ?? '',
    sourceFilePath ?? existing?.source_file_path ?? '',
    sourceExt ?? existing?.source_ext ?? '',
    JSON.stringify(merged),
    extractedText ?? existing?.extracted_text ?? '',
    updatedBy || '관리자'
  );

  return getTemplate(db, docType);
}

export function resetTemplate(db, docType) {
  if (!VALID_DOC_TYPES.includes(docType)) {
    throw new Error(`지원하지 않는 문서 양식 종류입니다: ${docType}`);
  }
  db.prepare('DELETE FROM document_templates WHERE doc_type = ?').run(docType);
  return getTemplate(db, docType);
}

export function renderContractPreamble(templateStr, detail = {}) {
  const tpl = String(templateStr || DEFAULT_TEMPLATES.contract.preamble_template);
  const clientDisp = detail.client_name || detail.site_name || '';
  const entityDisp = detail.entity_name || '';
  const siteDisp = detail.site_name || '';
  return tpl
    .replaceAll('{발주자}', clientDisp)
    .replaceAll('{도급인}', clientDisp)
    .replaceAll('{수급자}', entityDisp)
    .replaceAll('{수급인}', entityDisp)
    .replaceAll('{현장명}', siteDisp)
    .replaceAll('{공사명}', siteDisp);
}

// ============================================================
// 업로드 파일 텍스트/구조 스마트 파서 (.xlsx / .docx / .txt / .html / .csv / .json)
// ============================================================

function decodeXmlEntities(str = '') {
  return String(str)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function readZipEntryBuffer(zipBuf, targetName) {
  // End of Central Directory (0x06054b50) 탐색
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return null;

  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const cdEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  let pos = cdOffset;
  for (let idx = 0; idx < cdEntries; idx++) {
    if (pos + 46 > zipBuf.length || zipBuf.readUInt32LE(pos) !== 0x02014b50) break;
    const compression = zipBuf.readUInt16LE(pos + 10);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42);
    const entryName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (entryName === targetName) {
      if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) return null;
      const lNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const rawData = zipBuf.subarray(dataStart, dataStart + compSize);
      if (compression === 0) return rawData;
      if (compression === 8) return zlib.inflateRawSync(rawData);
      return null;
    }
  }
  return null;
}

function extractLinesFromDocx(filePath) {
  const buf = fs.readFileSync(filePath);
  const xmlBuf = readZipEntryBuffer(buf, 'word/document.xml');
  if (!xmlBuf) throw new Error('DOCX 문서 본문(word/document.xml)을 읽을 수 없습니다.');
  const xml = xmlBuf.toString('utf8');
  const lines = [];
  const pMatches = xml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [];
  for (const pXml of pMatches) {
    const withBreaks = pXml.replace(/<w:br\b[^>]*\/>/g, '\n').replace(/<w:tab\b[^>]*\/>/g, ' ');
    const texts = [];
    const tRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
    let m;
    while ((m = tRegex.exec(withBreaks)) !== null) {
      texts.push(decodeXmlEntities(m[1]));
    }
    const joined = texts.join('').trim();
    if (joined) {
      for (const sub of joined.split(/\r?\n/)) {
        const clean = sub.trim();
        if (clean) lines.push(clean);
      }
    }
  }
  return { lines, rows: lines.map((l) => [l]), meta: {} };
}

function decodeTextBuffer(buf) {
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('euc-kr').decode(buf);
  } catch {
    return utf8;
  }
}

function extractLinesFromTextOrHtml(filePath, ext) {
  const raw = decodeTextBuffer(fs.readFileSync(filePath));
  if (ext === '.json') {
    try {
      const parsed = JSON.parse(raw);
      return { lines: [raw], rows: [], meta: { jsonConfig: parsed } };
    } catch {
      // fallback to plain text
    }
  }
  if (ext === '.html' || ext === '.htm') {
    const stripped = raw
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<\/(p|div|tr|li|h[1-6]|br|section|article)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(td|th)>/gi, ' | ')
      .replace(/<[^>]+>/g, '')
      .split(/\r?\n/)
      .map((l) => decodeXmlEntities(l).replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    return { lines: stripped, rows: stripped.map((l) => l.split(' | ').map((c) => c.trim()).filter(Boolean)), meta: {} };
  }
  if (ext === '.csv') {
    const rows = raw
      .split(/\r?\n/)
      .map((r) => r.split(',').map((c) => c.replace(/^"|"$/g, '').trim()).filter(Boolean))
      .filter((r) => r.length > 0);
    return { lines: rows.map((r) => r.join(' ')), rows, meta: {} };
  }
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return { lines, rows: lines.map((l) => [l]), meta: {} };
}

function cellToString(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  if (typeof val === 'object') {
    if (val.richText && Array.isArray(val.richText)) {
      return val.richText.map((r) => r.text || '').join('').trim();
    }
    if (val.text !== undefined) return String(val.text).trim();
    if (val.result !== undefined && val.result !== null) return cellToString(val.result);
    if (val.formula) return '';
  }
  return '';
}

function extractFillHex(cell) {
  const fill = cell?.fill;
  if (!fill || fill.type !== 'pattern') return null;
  const argb = fill.fgColor?.argb;
  if (typeof argb === 'string' && /^[0-9a-fA-F]{8}$/.test(argb)) {
    const rgb = argb.slice(2).toUpperCase();
    if (rgb !== 'FFFFFF' && rgb !== '000000') return `#${rgb}`;
  }
  return null;
}

function extractFontHex(cell) {
  const argb = cell?.font?.color?.argb;
  if (typeof argb === 'string' && /^[0-9a-fA-F]{8}$/.test(argb)) {
    return `#${argb.slice(2).toUpperCase()}`;
  }
  return null;
}

async function extractFromExcel(filePath, docType) {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const sheets = wb.worksheets || [];
  if (sheets.length === 0) throw new Error('엑셀 파일에 시트가 없습니다.');

  const pickSheet = () => {
    if (docType === 'estimate') {
      return (
        sheets.find((s) => /갑지/.test(s.name)) ||
        sheets.find((s) => /견적/.test(s.name) && !/내역/.test(s.name)) ||
        sheets[0]
      );
    }
    if (docType === 'detail') {
      return (
        sheets.find((s) => /내역|을지|산출|상세|냉난방/.test(s.name)) ||
        sheets[1] ||
        sheets[0]
      );
    }
    return sheets.find((s) => /계약|도급/.test(s.name)) || sheets[0];
  };

  const targetWs = pickSheet();
  const coverWs = docType === 'estimate' ? sheets.find((s) => /표지/.test(s.name)) : null;

  const readSheetRows = (ws) => {
    const rows = [];
    const lines = [];
    const rowColors = [];
    const maxRow = Math.min(ws.rowCount || 0, 250);
    const maxCol = Math.min(ws.columnCount || 0, 45);
    for (let r = 1; r <= maxRow; r++) {
      const row = ws.getRow(r);
      const cells = [];
      const seenValues = new Set();
      let fillHex = null;
      let fontHex = null;
      for (let c = 1; c <= maxCol; c++) {
        const cell = row.getCell(c);
        // 병합된 셀의 중복값 방지: master 셀만 수집
        if (cell.isMerged && cell.master && cell.master.address !== cell.address) continue;
        const txt = cellToString(cell.value);
        if (txt) {
          cells.push(txt);
          if (!fillHex) fillHex = extractFillHex(cell);
          if (!fontHex) fontHex = extractFontHex(cell);
          seenValues.add(txt);
        }
      }
      if (cells.length > 0) {
        rows.push(cells);
        lines.push(cells.join(' '));
        rowColors.push({ fillHex, fontHex });
      }
    }
    return { rows, lines, rowColors };
  };

  const mainData = readSheetRows(targetWs);
  const coverData = coverWs ? readSheetRows(coverWs) : null;

  // 견적서 엑셀에 이미지가 있으면 첫 번째 로고 이미지 자동 추출 가능 (선택적)
  let extractedLogoPath = '';
  if (docType === 'estimate') {
    try {
      const imgs = targetWs.getImages?.() || [];
      if (imgs.length > 0 && wb.model?.media) {
        const firstImg = imgs[0];
        const media = wb.model.media.find((m) => m.index === firstImg.imageId) || wb.model.media[firstImg.imageId];
        if (media?.buffer && media.buffer.length > 200 && media.buffer.length < 2 * 1024 * 1024) {
          const ext = media.extension || 'png';
          const logoFile = `template_logo_${Date.now()}.${ext}`;
          const destDir = path.join(UPLOADS_DIR, 'templates');
          fs.mkdirSync(destDir, { recursive: true });
          fs.writeFileSync(path.join(destDir, logoFile), media.buffer);
          extractedLogoPath = `/uploads/templates/${logoFile}`;
        }
      }
    } catch {
      // 로고 추출 실패 시 무시하고 기본 로고 유지
    }
  }

  return {
    lines: mainData.lines,
    rows: mainData.rows,
    meta: {
      sheetName: targetWs.name,
      allSheetNames: sheets.map((s) => s.name),
      rowColors: mainData.rowColors,
      coverLines: coverData?.lines || [],
      extractedLogoPath,
    },
  };
}

function parseEstimateFields(extracted) {
  const { lines, rows, meta } = extracted;
  const patch = {};
  const parsedFields = [];

  if (meta?.jsonConfig && typeof meta.jsonConfig === 'object') {
    Object.assign(patch, meta.jsonConfig);
    return { patch, parsedFields: Object.keys(patch) };
  }

  // 표지 시트 제목
  if (meta?.coverLines?.length) {
    const covTitle = meta.coverLines.find((l) => /견\s*적\s*서|ESTIMATE/i.test(l) && l.length <= 25);
    if (covTitle && !/ESTIMATE/i.test(covTitle)) {
      patch.cover_title = covTitle;
      parsedFields.push('표지 제목');
    }
    const covProj = meta.coverLines.find((l) => /공사명|현장명|건명/.test(l));
    if (covProj) {
      const idx = covProj.indexOf(':');
      if (idx > 0) {
        patch.cover_project_prefix = `${covProj.slice(0, idx + 1)} `;
        parsedFields.push('표지 공사명 문구');
      }
    }
  }

  // 갑지 문서 제목
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const titleCell = rows[i].find((c) => /견\s*적\s*서/.test(c) && c.length <= 28);
    if (titleCell) {
      patch.doc_title = titleCell;
      if (!patch.cover_title) patch.cover_title = titleCell;
      parsedFields.push('견적서 제목');
      break;
    }
  }

  // 수신 존칭 & 인사말 & 공사명 & 단위
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const rowCells = rows[i] || [line];

    if (!patch.recipient_suffix) {
      const suf = rowCells.find((c) => /^(귀\s*중|귀\s*하)$/.test(c.trim()));
      if (suf) {
        patch.recipient_suffix = suf.trim();
        parsedFields.push('수신처 존칭');
      } else if (/귀\s*하/.test(line)) {
        patch.recipient_suffix = '귀하';
        parsedFields.push('수신처 존칭');
      }
    }

    if (!patch.greeting_text) {
      const greet = rowCells.find((c) => /(견적합니다|견적드립니다|견적서를\s*제출|아래와\s*같이\s*견적)/.test(c) && c.length <= 60);
      if (greet) {
        patch.greeting_text = greet.trim();
        parsedFields.push('인사 문구');
      }
    }

    if (!patch.project_prefix) {
      const proj = rowCells.find((c) => /(공사명|현장명|건\s*명)\s*:/.test(c));
      if (proj) {
        const idx = proj.indexOf(':');
        patch.project_prefix = `${proj.slice(0, idx + 1)} `;
        parsedFields.push('공사명 표기');
      }
    }

    if (!patch.unit_label) {
      const unitCell = rowCells.find((c) => /\(?\s*단위\s*[:：].*\)?/.test(c) && c.length <= 24);
      if (unitCell) {
        patch.unit_label = unitCell.trim();
        parsedFields.push('단위 표기');
      }
    }

    // 표 헤더 색상
    if (!patch.header_bg_color && /품\s*명/.test(line) && /규\s*격/.test(line) && meta?.rowColors?.[i]?.fillHex) {
      patch.header_bg_color = meta.rowColors[i].fillHex;
      parsedFields.push('표 헤더 색상');
    }

    // 공종명 / 행 명칭
    if (!patch.hvac_trade_label) {
      const t = rowCells.find((c) => /(냉난방|시스템에어컨|에어컨).*(설치|공사)/.test(c) && c.length <= 24);
      if (t) {
        patch.hvac_trade_label = t.trim();
        parsedFields.push('냉난방 공종명');
      }
    }
    if (!patch.erv_trade_label) {
      const t = rowCells.find((c) => /(전열교환|환기|덕트).*(설치|공사)/.test(c) && c.length <= 24);
      if (t) {
        patch.erv_trade_label = t.trim();
        parsedFields.push('전열교환기 공종명');
      }
    }

    // 납기 / 지불조건 / 인도장소
    if (!patch.default_delivery_term && /납\s*기|납품\s*기한|공사\s*기간/.test(line) && /[:：]/.test(line)) {
      const idx = line.search(/[:：]/);
      const lbl = line.slice(0, idx + 1).trim();
      const val = line.slice(idx + 1).replace(/-?만단위미만절사/g, '').trim();
      if (lbl && lbl.length <= 45) patch.delivery_label = lbl;
      if (val) {
        patch.default_delivery_term = val;
        parsedFields.push('납기 조건');
      }
    }

    if (!patch.default_payment_term && /지불\s*조건|결제\s*조건|대금\s*지급/.test(line) && /[:：]/.test(line)) {
      const idx = line.search(/[:：]/);
      const lbl = line.slice(0, idx + 1).trim();
      const val = line.slice(idx + 1).trim();
      if (lbl && lbl.length <= 50) patch.payment_label = lbl;
      if (val) {
        patch.default_payment_term = val;
        parsedFields.push('지불 조건');
      }
    }

    if (!patch.destination_label && /인도\s*장소|납품\s*장소|설치\s*장소/.test(line) && /[:：]/.test(line)) {
      const idx = line.search(/[:：]/);
      const lbl = line.slice(0, idx + 1).trim();
      if (lbl && lbl.length <= 45) {
        patch.destination_label = lbl;
        parsedFields.push('인도장소 라벨');
      }
    }

    // 맺음말
    if (!patch.closing_text && /(감사합니다|감사드립니다|이상입니다)/.test(line) && line.length <= 40) {
      patch.closing_text = line.trim();
      parsedFields.push('맺음말');
    }
  }

  // 기타/특기사항 추출
  const remarksIdx = lines.findIndex((l) => /(기\s*타\s*\(?Remarks\)?|특기\s*사항|유의\s*사항|제외\s*공사)/.test(l));
  if (remarksIdx >= 0) {
    const headerLine = lines[remarksIdx];
    const colonIdx = headerLine.search(/[:：]/);
    if (colonIdx > 0 && colonIdx <= 40) {
      patch.remarks_label = headerLine.slice(0, colonIdx + 1).trim();
    }
    const collected = [];
    const inlineAfterColon = colonIdx >= 0 ? headerLine.slice(colonIdx + 1).trim() : '';
    if (inlineAfterColon) collected.push(inlineAfterColon);
    for (let j = remarksIdx + 1; j < lines.length; j++) {
      const ln = lines[j].trim();
      if (!ln) continue;
      if (/(감사합니다|감사드립니다|이상입니다)/.test(ln) && ln.length <= 35) break;
      collected.push(ln);
    }
    if (collected.length > 0) {
      patch.default_remarks = collected.slice(0, 20);
      parsedFields.push(`기타/특기사항 (${patch.default_remarks.length}건)`);
    }
  } else {
    // 비정형 텍스트 파일인 경우 불릿/번호/주의사항 줄을 기타사항으로 반영
    const bulletLines = lines.filter((l) => /^([※•·▶▷\-*]|\d+[.)]|[①-⑮])/.test(l) && l.length >= 4);
    if (bulletLines.length > 0) {
      patch.default_remarks = bulletLines.slice(0, 20);
      parsedFields.push(`특기사항 (${patch.default_remarks.length}건)`);
    }
  }

  if (meta?.extractedLogoPath) {
    patch.custom_logo_path = meta.extractedLogoPath;
    parsedFields.push('회사 로고 이미지');
  }

  return { patch, parsedFields: [...new Set(parsedFields)] };
}

function parseDetailFields(extracted) {
  const { lines, rows, meta } = extracted;
  const patch = {};
  const parsedFields = [];

  if (meta?.jsonConfig && typeof meta.jsonConfig === 'object') {
    Object.assign(patch, meta.jsonConfig);
    return { patch, parsedFields: Object.keys(patch) };
  }

  // 제목 & 시트명
  if (meta?.sheetName && /내역/.test(meta.sheetName)) {
    patch.hvac_sheet_title = meta.sheetName.trim();
    parsedFields.push('내역서 시트 제목');
  }
  if (rows[0]?.[0] && rows[0][0].length <= 40 && !/공사명/.test(rows[0][0])) {
    const cleanTitle = rows[0][0].replace(/\s*\(.*차\s*견적.*\)\s*$/, '').trim();
    if (cleanTitle) {
      patch.hvac_sheet_title = cleanTitle;
      parsedFields.push('내역서 제목');
    }
  }

  let totalRowIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const cells = rows[i] || [line];

    if (!patch.project_prefix) {
      const proj = cells.find((c) => /(공사명|현장명|건\s*명)\s*[:：]/.test(c));
      if (proj) {
        const idx = proj.search(/[:：]/);
        patch.project_prefix = `${proj.slice(0, idx + 1)} `;
        parsedFields.push('공사명 표기');
      }
    }

    if (!patch.unit_label) {
      const unitCell = cells.find((c) => /\(?\s*단위\s*[:：].*\)?/.test(c) && c.length <= 24);
      if (unitCell) {
        patch.unit_label = unitCell.trim();
        parsedFields.push('단위 표기');
      }
    }

    // 컬럼 헤더 행 인식
    const headerHits = ['품', '규격', '단위', '수량', '재료', '노무', '경비', '합계', '비고'].filter((kw) => line.replace(/\s+/g, '').includes(kw)).length;
    if (headerHits >= 3) {
      for (const c of cells) {
        const compact = c.replace(/\s+/g, '');
        if (compact === '품명' || compact === '항목명') patch.col_item_name = c;
        else if (compact === '규격' || compact === '모델명' || compact === '사양') patch.col_spec = c;
        else if (compact === '단위') patch.col_unit = c;
        else if (compact === '수량') patch.col_qty = c;
        else if (compact === '재료비' || compact === '자재비') patch.col_material = c;
        else if (compact === '노무비' || compact === '인건비') patch.col_labor = c;
        else if (compact === '경비') patch.col_expense = c;
        else if (compact === '합계') patch.col_total = c;
        else if (compact === '비고') patch.col_remarks = c;
      }
      if (meta?.rowColors?.[i]?.fillHex) {
        patch.header_bg_color = meta.rowColors[i].fillHex;
        parsedFields.push('표 헤더 색상');
      }
      if (meta?.rowColors?.[i]?.fontHex) {
        patch.header_text_color = meta.rowColors[i].fontHex;
      }
      parsedFields.push('내역서 열 헤더');
    }

    if (/단\s*가/.test(line) && /금\s*액/.test(line)) {
      const up = cells.find((c) => /단\s*가/.test(c));
      const am = cells.find((c) => /금\s*액/.test(c));
      if (up) patch.col_unit_price = up;
      if (am) patch.col_amount = am;
    }

    // 섹션명
    const firstCell = (cells[0] || '').trim();
    if (/^1\.\s*장비|^장비대/.test(firstCell) && !/소계/.test(firstCell)) {
      patch.section_equip_title = firstCell;
      if (meta?.rowColors?.[i]?.fillHex) patch.section_bg_color = meta.rowColors[i].fillHex;
      parsedFields.push('장비대 섹션명');
    } else if (/장비대.*소계/.test(firstCell)) {
      patch.section_equip_subtotal = firstCell;
      if (meta?.rowColors?.[i]?.fillHex) patch.subtotal_bg_color = meta.rowColors[i].fillHex;
    } else if (/^2\.\s*(시공|설치)/.test(firstCell) && !/소계/.test(firstCell)) {
      patch.section_install_title = firstCell;
      parsedFields.push('시공비 섹션명');
    } else if (/자재비\s*소계/.test(firstCell)) {
      patch.section_material_subtotal = firstCell;
    } else if (/노무비.*경비.*구분|▶\s*노무비/.test(firstCell)) {
      patch.section_labor_title = firstCell.replace(/^▶\s*/, '').trim();
      parsedFields.push('노무비 섹션명');
    } else if (/노무비.*소계/.test(firstCell)) {
      patch.section_labor_subtotal = firstCell;
    } else if (/2\.\s*(시공비|설치비).*소계/.test(firstCell)) {
      patch.section_install_subtotal = firstCell;
    } else if (/\[?\s*총\s*합\s*계\s*\]?/.test(firstCell)) {
      patch.grand_total_label = firstCell;
      totalRowIdx = i;
      parsedFields.push('총합계 명칭');
    }
  }

  // 총합계 아래에 안내문구/비고가 있으면 footer_notes로 수집
  if (totalRowIdx >= 0 && totalRowIdx < lines.length - 1) {
    const notes = lines.slice(totalRowIdx + 1).map((l) => l.trim()).filter(Boolean).slice(0, 15);
    if (notes.length > 0) {
      patch.footer_notes = notes;
      parsedFields.push(`하단 안내문구 (${notes.length}건)`);
    }
  } else if (parsedFields.length === 0 && lines.length > 0) {
    patch.footer_notes = lines.slice(0, 15);
    parsedFields.push(`안내 문구 (${patch.footer_notes.length}건)`);
  }

  return { patch, parsedFields: [...new Set(parsedFields)] };
}

function parseContractFields(extracted) {
  const { lines, rows, meta } = extracted;
  const patch = {};
  const parsedFields = [];

  if (meta?.jsonConfig && typeof meta.jsonConfig === 'object') {
    Object.assign(patch, meta.jsonConfig);
    return { patch, parsedFields: Object.keys(patch) };
  }

  // 1. 제목
  for (let i = 0; i < Math.min(lines.length, 6); i++) {
    const ln = lines[i].trim();
    if (/계\s*약\s*서/.test(ln) && ln.length <= 45) {
      patch.doc_title = ln;
      parsedFields.push('계약서 제목');
      break;
    }
  }

  // 2. 전문
  const preambleLine = lines.find((l) => /(도급인|발주자|갑)/.test(l) && /(수급인|시공자|을)/.test(l) && /(체결|이행|약정|도급계약)/.test(l));
  if (preambleLine) {
    // 기존 회사명이 들어있더라도 사용자가 바로 수정하거나 플레이스홀더로 쓸 수 있게 반영
    patch.preamble_template = preambleLine.trim();
    parsedFields.push('계약 전문');
  }

  // 3. 기본정보 항목 라벨 (1~6항)
  for (let i = 0; i < rows.length; i++) {
    const first = (rows[i][0] || '').trim();
    if (/^1\.\s*공\s*사\s*명/.test(first)) patch.label_work_name = first;
    else if (/^2\.\s*공사\s*장소|^2\.\s*현장\s*주소/.test(first)) patch.label_work_place = first;
    else if (/^3\.\s*공사\s*기간/.test(first)) patch.label_work_period = first;
    else if (/^4\.\s*(기본\s*도급액|공급가액)/.test(first)) patch.label_base_amount = first;
    else if (/^5\.\s*(총\s*도급금액|계약금액)/.test(first)) patch.label_total_amount = first;
    else if (/^6\.\s*대금\s*지급/.test(first)) {
      const base = first.replace(/\s*\(.*\)\s*$/, '').trim();
      if (base) patch.label_payment_terms = base;
    }

    // 당사자 라벨
    for (const c of rows[i]) {
      if (/^(도급인|발주자)\s*\(.*\)$/.test(c.trim()) && c.length <= 28) {
        patch.party_a_title = c.trim();
      } else if (/^(수급인|시공자)\s*\(.*\)$/.test(c.trim()) && c.length <= 28) {
        patch.party_b_title = c.trim();
      }
    }
  }

  // 4. 일반조건 제목 & 제N조 조항 추출
  const clausesTitleLine = lines.find((l) => /(일반\s*조건|계약\s*조건)/.test(l) && l.length <= 40 && !/^제\s*\d+\s*조/.test(l));
  if (clausesTitleLine) {
    patch.clauses_title = clausesTitleLine.trim();
    parsedFields.push('일반조건 제목');
  }

  const clauses = [];
  let inSpecial = false;
  const specialTerms = [];

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].trim();
    if (!ln) continue;

    if (/^특약\s*사항\s*[:：]?$/.test(ln)) {
      inSpecial = true;
      continue;
    }
    if (/(위\s*계약의\s*성립|2통을\s*작성|기명\s*날인)/.test(ln)) {
      inSpecial = false;
      patch.closing_statement = ln;
      parsedFields.push('계약 체결 문구');
      continue;
    }
    if (/^계약\s*체결일\s*[:：]?/.test(ln)) {
      inSpecial = false;
      const idx = ln.search(/[:：]/);
      patch.sign_date_label = idx > 0 ? ln.slice(0, idx).trim() : '계약 체결일';
      continue;
    }
    if (/^(도급인|발주자)\s*\(/.test(ln) || /^상\s*호\s*[:：]/.test(ln)) {
      inSpecial = false;
      continue;
    }

    if (inSpecial) {
      const cleaned = ln.replace(/^[•·\-*]\s*/, '').trim();
      if (cleaned) specialTerms.push(cleaned);
      continue;
    }

    if (/^제\s*\d+\s*조/.test(ln)) {
      clauses.push(ln);
    } else if (clauses.length > 0 && !/^(1\.|2\.|3\.|4\.|5\.|6\.|회차|상\s*호|사업자번호)/.test(ln) && ln.length >= 8) {
      // 직전 조항의 이어지는 줄(항/호 등)
      if (/^([①-⑮]|\d+[.)]|단,|다만,)/.test(ln)) {
        clauses[clauses.length - 1] = `${clauses[clauses.length - 1]}\n${ln}`;
      }
    }
  }

  if (clauses.length > 0) {
    patch.clauses = clauses;
    parsedFields.push(`계약 조항 (${clauses.length}개 조)`);
  } else {
    // 제N조 형식이 아닌 자유 텍스트 계약서라면 본문 줄을 조항으로 가져와서 바로 수정 가능하게 함
    const bodyLines = lines.filter(
      (l) =>
        l !== patch.doc_title &&
        l !== patch.preamble_template &&
        l !== patch.closing_statement &&
        l.length >= 6
    );
    if (bodyLines.length > 0) {
      patch.clauses = bodyLines.slice(0, 30);
      parsedFields.push(`계약 본문 (${patch.clauses.length}줄)`);
    }
  }

  if (specialTerms.length > 0) {
    patch.default_special_terms = specialTerms;
    parsedFields.push(`기본 특약사항 (${specialTerms.length}건)`);
  }

  return { patch, parsedFields: [...new Set(parsedFields)] };
}

export async function parseUploadedTemplateFile(filePath, originalName, docType) {
  const ext = path.extname(originalName || filePath).toLowerCase();
  let extracted;

  if (ext === '.xlsx') {
    extracted = await extractFromExcel(filePath, docType);
  } else if (ext === '.docx') {
    extracted = extractLinesFromDocx(filePath);
  } else if (['.txt', '.md', '.html', '.htm', '.csv', '.json'].includes(ext)) {
    extracted = extractLinesFromTextOrHtml(filePath, ext);
  } else {
    throw new Error(
      `지원하지 않는 파일 형식(${ext || '알 수 없음'})입니다. .xlsx(엑셀), .docx(워드), .txt, .html, .csv, .json 파일을 올려주세요.`
    );
  }

  let result;
  if (docType === 'estimate') result = parseEstimateFields(extracted);
  else if (docType === 'detail') result = parseDetailFields(extracted);
  else result = parseContractFields(extracted);

  const extractedText = (extracted.lines || []).join('\n').slice(0, 30000);
  return {
    patch: result.patch,
    parsedFields: result.parsedFields,
    extractedText,
    ext,
    lineCount: (extracted.lines || []).length,
  };
}
