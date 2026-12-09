import express from 'express';
import path from 'node:path';
import multer from 'multer';
import { getDb, UPLOADS_DIR } from '../db.mjs';
import { isAdminOrHasPerm } from './core.mjs';
import {
  VALID_DOC_TYPES,
  DOC_TYPE_LABELS,
  getAllTemplates,
  getTemplate,
  saveTemplate,
  resetTemplate,
  parseUploadedTemplateFile,
} from '../docTemplates.mjs';

const router = express.Router();

function decodeOriginalName(raw = '') {
  if (!raw) return '';
  try {
    // multer는 multipart 헤더의 UTF-8 한글 파일명을 latin1로 해석하는 경우가 있음
    const decoded = Buffer.from(raw, 'latin1').toString('utf8');
    if (decoded && !decoded.includes('\uFFFD') && /[가-힣]/.test(decoded)) {
      return decoded;
    }
  } catch {}
  return raw;
}

const templateUpload = multer({
  limits: { fileSize: 15 * 1024 * 1024 },
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(UPLOADS_DIR, 'templates')),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase() || '.bin';
      const safeType = VALID_DOC_TYPES.includes(req.params.docType) ? req.params.docType : 'doc';
      cb(null, `tpl_${safeType}_${Date.now()}${ext}`);
    },
  }),
});

const logoUpload = multer({
  limits: { fileSize: 5 * 1024 * 1024 },
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(UPLOADS_DIR, 'templates')),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '.png').toLowerCase() || '.png';
      cb(null, `tpl_logo_${Date.now()}${ext}`);
    },
  }),
});

function ensureManagePerm(req, res) {
  if (!isAdminOrHasPerm(req.user, 'settings_manage')) {
    res.status(403).json({ error: '문서 양식 업로드 및 수정은 설정/권한 관리 권한이 있는 계정만 가능합니다.' });
    return false;
  }
  return true;
}

function validateDocType(req, res) {
  const { docType } = req.params;
  if (!VALID_DOC_TYPES.includes(docType)) {
    res.status(400).json({ error: '올바른 문서 종류(estimate / detail / contract)가 아닙니다.' });
    return null;
  }
  return docType;
}

// 전체 문서 양식 조회 (견적서 / 내역서 / 계약서)
router.get('/', (req, res) => {
  const db = getDb();
  res.json(getAllTemplates(db));
});

// 단일 문서 양식 조회
router.get('/:docType', (req, res) => {
  const docType = validateDocType(req, res);
  if (!docType) return;
  const db = getDb();
  res.json(getTemplate(db, docType));
});

// 문서 양식 파일 업로드 → 내용 자동 추출 후 템플릿 반영 (이후 화면에서 즉시 수정 가능)
router.post('/:docType/upload', templateUpload.single('file'), async (req, res) => {
  if (!ensureManagePerm(req, res)) return;
  const docType = validateDocType(req, res);
  if (!docType) return;
  if (!req.file) {
    return res.status(400).json({ error: '업로드할 양식 파일(.xlsx, .docx, .txt, .html, .csv, .json)을 선택하세요.' });
  }

  const db = getDb();
  const originalName = decodeOriginalName(req.file.originalname);
  const relPath = `/uploads/templates/${req.file.filename}`;

  try {
    const parsed = await parseUploadedTemplateFile(req.file.path, originalName, docType);
    const updated = saveTemplate(db, docType, {
      config: parsed.patch,
      templateName: req.body?.template_name || originalName.replace(/\.[^.]+$/, '') || DOC_TYPE_LABELS[docType],
      sourceFilename: originalName,
      sourceFilePath: relPath,
      sourceExt: parsed.ext,
      extractedText: parsed.extractedText,
      updatedBy: req.user?.name || '관리자',
    });

    res.json({
      ok: true,
      template: updated,
      parsedFields: parsed.parsedFields,
      lineCount: parsed.lineCount,
    });
  } catch (err) {
    res.status(400).json({ error: err.message || '양식 파일 분석 중 오류가 발생했습니다.' });
  }
});

// 문서 양식 내용 직접 수정 저장
const handleUpdate = (req, res) => {
  if (!ensureManagePerm(req, res)) return;
  const docType = validateDocType(req, res);
  if (!docType) return;

  const db = getDb();
  const body = req.body || {};
  const configPatch = body.config && typeof body.config === 'object' ? body.config : body;

  const updated = saveTemplate(db, docType, {
    config: configPatch,
    templateName: body.template_name,
    updatedBy: req.user?.name || '관리자',
  });
  res.json({ ok: true, template: updated });
};

router.put('/:docType', handleUpdate);
router.patch('/:docType', handleUpdate);

// 견적서 사용자 로고 업로드
router.post('/:docType/logo', logoUpload.single('file'), (req, res) => {
  if (!ensureManagePerm(req, res)) return;
  const docType = validateDocType(req, res);
  if (!docType) return;
  if (!req.file) return res.status(400).json({ error: '로고 이미지 파일을 선택하세요.' });

  const db = getDb();
  const relPath = `/uploads/templates/${req.file.filename}`;
  const updated = saveTemplate(db, docType, {
    config: { custom_logo_path: relPath, show_lg_logo: true },
    updatedBy: req.user?.name || '관리자',
  });
  res.json({ ok: true, logo_path: relPath, template: updated });
});

// 기본 양식으로 초기화
router.post('/:docType/reset', (req, res) => {
  if (!ensureManagePerm(req, res)) return;
  const docType = validateDocType(req, res);
  if (!docType) return;

  const db = getDb();
  const tpl = resetTemplate(db, docType);
  res.json({ ok: true, template: tpl });
});

export default router;
