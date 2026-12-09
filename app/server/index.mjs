import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDb, APP_ROOT, UPLOADS_DIR } from './db.mjs';
import { seedDatabase } from '../scripts/seed.mjs';
import { getDemoStatus, createDemoGuard } from './demoLicense.mjs';
import { getSystemConfig } from './appConfig.mjs';
import coreRouter, { attachAuth, requireAuth } from './routes/core.mjs';
import templatesRouter from './routes/templates.mjs';
import priceMasterRouter from './routes/priceMaster.mjs';
import estimatesRouter from './routes/estimates.mjs';
import operationsRouter from './routes/operations.mjs';
import financeRouter from './routes/finance.mjs';

export function createApp() {
  const db = getDb();
  seedDatabase(db, { includeDefaultEntities: process.env.ERP_SEED_DEFAULT_ENTITIES === '1' });
  const initialDemo = getDemoStatus(db, { forceSync: true });

  const app = express();
  app.set('trust proxy', true);
  app.use(cors({
    origin: true,
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'X-ERP-Token', 'X-ERP-CLI'],
  }));
  app.use(express.json({ limit: '15mb' }));
  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    next();
  });
  app.use(attachAuth);

  // 업로드 파일(도면·영수증·계약서·직인) 정적 서빙 (데모 만료 시 차단)
  app.use('/uploads', (req, res, next) => {
    const st = getDemoStatus(db);
    if (st.isDemo && st.expired) {
      return res.status(403).json({ error: st.message, code: 'DEMO_EXPIRED', demo: st });
    }
    next();
  }, express.static(UPLOADS_DIR));

  // 헬스체크 & 시스템/데모 라이선스 상태 조회 (로그인 전 확인 가능)
  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      service: 'hvac-erp',
      timestamp: new Date().toISOString(),
      redirectTarget: process.env.ERP_REDIRECT_URL ? String(process.env.ERP_REDIRECT_URL).trim() : null,
      demo: getDemoStatus(db),
      config: getSystemConfig(),
    });
  });

  // Render 등 무료 웹 주소 접속자를 사무실 PC 서버(Tailscale Funnel / Cloudflare Tunnel)로 자동 연결
  const rawRedirectUrl = String(process.env.ERP_REDIRECT_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^/\s]+/i.test(rawRedirectUrl)) {
    let targetHost = '';
    try {
      targetHost = new URL(rawRedirectUrl).host.toLowerCase();
    } catch {
      targetHost = '';
    }
    app.use((req, res, next) => {
      if (req.path === '/api/health') return next();
      const reqHost = String(req.get('host') || '').toLowerCase();
      if (targetHost && reqHost === targetHost) return next();
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      return res.redirect(302, `${rawRedirectUrl}${req.originalUrl === '/' ? '' : req.originalUrl}`);
    });
  }

  app.get('/api/demo/status', (req, res) => {
    res.json(getDemoStatus(db));
  });
  app.get('/api/system/config', (req, res) => {
    res.json({ ...getSystemConfig(), isDemo: getDemoStatus(db).isDemo });
  });

  // 7일 데모 기간 만료 시 모든 업무 API 및 로그인 차단
  app.use('/api', createDemoGuard(db));

  // 인증 필수 보호 (/api/health, /api/demo/status, /api/auth/* 제외)
  app.use('/api', requireAuth);

  // API 라우트 마운트
  app.use('/api', coreRouter);
  app.use('/api/templates', templatesRouter);
  app.use('/api/master', priceMasterRouter);
  app.use('/api/estimates', estimatesRouter);
  app.use('/api', operationsRouter);
  app.use('/api/finance', financeRouter);

  // 빌드된 React 웹 UI 서빙 (단일 서버 배포)
  const distDir = path.join(APP_ROOT, 'dist');
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('index.html')) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        }
      },
    }));
    app.get(/^(?!\/api\/|\/uploads\/).*/, (req, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // API/업로드 공통 JSON 오류 핸들러
  app.use((err, req, res, next) => {
    if (!err) return next();
    console.error('[HVAC ERP] 요청 오류:', err);
    const status = err.status || err.statusCode || (err.name === 'MulterError' ? 400 : 500);
    res.status(status).json({ error: err.message || '서버 처리 중 오류가 발생했습니다.' });
  });

  return app;
}

// 직접 실행 시 서버 시작
import { exec } from 'node:child_process';

if (process.argv[1] && process.argv[1].endsWith('index.mjs')) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const shouldOpen = process.argv.includes('--open');
  const app = createApp();
  const server = app.listen(port, host, () => {
    const url = `http://localhost:${port}`;
    console.log(`[HVAC ERP] 서버가 시작되었습니다: ${url}`);
    const demo = getDemoStatus(getDb());
    if (demo.isDemo) {
      console.log('========================================================');
      if (demo.expired) {
        console.log(`  [데모 사용 기간 만료] ${demo.message}`);
        if (demo.startedAtDisplay) console.log(`  최초 시작일시 : ${demo.startedAtDisplay}`);
        if (demo.expiresAtDisplay) console.log(`  만료 일시     : ${demo.expiresAtDisplay}`);
      } else {
        console.log(`  [${demo.trialDays}일 한정 체험 데모 버전]`);
        console.log(`  최초 시작일시 : ${demo.startedAtDisplay}`);
        console.log(`  만료 예정일시 : ${demo.expiresAtDisplay}`);
        console.log(`  남은 체험기간 : ${demo.remainingDaysFloor}일 ${demo.remainingHoursMod}시간`);
      }
      console.log('========================================================');
    }
    const lanIps = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const n of list || []) {
        if (n.family === 'IPv4' && !n.internal) lanIps.push(n.address);
      }
    }
    if (lanIps.length) {
      for (const ip of lanIps) {
        console.log(`[HVAC ERP] 휴대폰/태블릿 접속 주소 (같은 Wi-Fi): http://${ip}:${port}`);
      }
    } else {
      console.log(`[HVAC ERP] 같은 Wi-Fi 휴대폰/태블릿 접속 가능 (포트: ${port})`);
    }
    if (shouldOpen) {
      exec(`start "" "${url}"`, { shell: 'cmd.exe' });
    }
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[HVAC ERP] 포트 ${port}가 이미 사용 중입니다. 브라우저에서 http://localhost:${port} 로 접속해 보세요.`);
    } else {
      console.error('[HVAC ERP] 서버 시작 오류:', err);
    }
  });
}
