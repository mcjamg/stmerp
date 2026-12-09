// 배포판별 동작 모드 설정
// - 원본 개발/멀티사업자 버전(app/)에서는 false 유지
// - 웹배포 단일사업자 버전(배포용_웹서비스_ERP) 빌드 시 build_web_dist.mjs가 true로 전환
const BUILTIN_SINGLE_ENTITY_MODE = true;

export function isSingleEntityMode() {
  if (BUILTIN_SINGLE_ENTITY_MODE) return true;
  return process.env.ERP_SINGLE_ENTITY === '1';
}

export function getMaxEntities() {
  return isSingleEntityMode() ? 1 : null;
}

export function getSystemConfig() {
  const single = isSingleEntityMode();
  return {
    singleEntityMode: single,
    maxEntities: single ? 1 : null,
  };
}
