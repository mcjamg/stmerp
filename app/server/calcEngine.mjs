// 시스템에어컨 ERP 단일 계산 엔진 (웹 UI · REST API · AI CLI · Excel 출력 100% 공유)

export const DEFAULT_DC_RULES = {
  outdoor: 0.62,
  indoor: 0.65,
  panel: 0.65,
  single: 0.65,
  allinone: 0.65,
  erv: 0.70,
  option: 1.0,
  accessory: 1.0,
  material_factor: 1.0,
};

export const PIPE_PAIRS = [
  { key: '19.05/41.28', label: '19.05 / 41.28', liquid: '19.05', gas: '41.28', pvc: 'pvc_40', hanger: 'hanger_80' },
  { key: '19.05/34.92', label: '19.05 / 34.92', liquid: '19.05', gas: '34.92', pvc: 'pvc_40', hanger: 'hanger_80' },
  { key: '15.88/28.58', label: '15.88 / 28.58', liquid: '15.88', gas: '28.58', pvc: 'pvc_40', hanger: 'hanger_65' },
  { key: '12.7/28.58',  label: '12.7 / 28.58',  liquid: '12.7',  gas: '28.58', pvc: 'pvc_30', hanger: 'hanger_65' },
  { key: '9.52/22.22',  label: '9.52 / 22.22',  liquid: '9.52',  gas: '22.22', pvc: 'pvc_30', hanger: 'hanger_65' },
  { key: '9.52/19.05',  label: '9.52 / 19.05',  liquid: '9.52',  gas: '19.05', pvc: 'pvc_25', hanger: 'hanger_50' },
  { key: '9.52/15.88',  label: '9.52 / 15.88',  liquid: '9.52',  gas: '15.88', pvc: 'pvc_25', hanger: 'hanger_50' },
  { key: '6.35/12.7',   label: '6.35 / 12.7',   liquid: '6.35',  gas: '12.7',  pvc: 'pvc_25', hanger: 'hanger_40' },
];

export const DEFAULT_REMARKS = [
  '1) 전기공사 : Main Panel에서 실외기/실내기 장비 인입부까지 전원 공사 별도',
  '2) 점검구 제외 : 장비 타공 및 점검구 별도 (단, 텍스 천장일 경우 제외)',
  '3) 전열교환기 천공 제외 : OA, EA 천공 공사 별도',
  '4) 견적 유효기간 : 견적일로부터 3개월',
  '5) 실외기 설치장소 및 기초대 확보 조건',
];

export function roundTo(value, digits = -2) {
  const num = Number(value) || 0;
  if (digits === 0) return Math.round(num);
  const factor = Math.pow(10, -digits);
  return Math.round(num / factor) * factor;
}

export function roundDownTo(value, digits = -4) {
  const num = Number(value) || 0;
  const factor = Math.pow(10, -digits);
  return Math.floor(num / factor) * factor;
}

export function calcMaterialUnitPrice(purchasePrice, conversionQty = 1, adjustFactor = 1, roundDigits = -2) {
  const qty = Number(conversionQty) > 0 ? Number(conversionQty) : 1;
  const raw = ((Number(purchasePrice) || 0) / qty) * (Number(adjustFactor) || 1);
  return roundTo(raw, roundDigits);
}

export function calcEquipmentUnitPrice(listPrice, dcRate = 0.65, vatIncluded = 1, vatMode = 'excluded', roundDigits = -2) {
  const base = (Number(listPrice) || 0) * (Number(dcRate) ?? 1);
  let adjusted = base;
  if (vatMode === 'excluded' && Number(vatIncluded) === 1) {
    adjusted = base / 1.1;
  } else if (vatMode === 'included' && Number(vatIncluded) === 0) {
    adjusted = base * 1.1;
  }
  return roundTo(adjusted, roundDigits);
}

/**
 * DC율 변환 유틸:
 * - 사용자 입력: 할인율(%) (예: 30 입력 -> 30% 할인 -> 적용 배율 0.70)
 * - 내부 저장(dc_rate): 적용 배율 0~1 (예: 0.70)
 */
export function dcRateToPercent(dcRate = 0.65) {
  const r = Number(dcRate);
  if (Number.isNaN(r)) return 0;
  return Math.round((1 - r) * 1000) / 10;
}

export function percentToDcRate(dcPercent = 35) {
  const p = Number(dcPercent);
  if (Number.isNaN(p)) return 1;
  return Math.max(0, Math.min(1, Math.round((1 - p / 100) * 10000) / 10000));
}

export const LABOR_CATEGORY_AIRCON = '에어컨 인건비';
export const LABOR_CATEGORY_DUCT = '덕트 인건비';

/**
 * 노무비 항목의 인건비 구분(에어컨 인건비 / 덕트 인건비) 정규화
 */
export function resolveLaborCategory(item = {}) {
  const raw = String(item.labor_category || item.sub_category || '').trim();
  if (raw === LABOR_CATEGORY_DUCT || raw === 'duct_labor' || raw.includes('덕트')) return LABOR_CATEGORY_DUCT;
  if (raw === LABOR_CATEGORY_AIRCON || raw === 'aircon_labor' || raw.includes('에어컨')) return LABOR_CATEGORY_AIRCON;
  if (raw && raw !== '공용' && raw !== 'common') return raw;
  const text = `${item.item_name || ''} ${item.spec || ''}`;
  if (text.includes('덕트') || item.work_type === 'erv') return LABOR_CATEGORY_DUCT;
  return LABOR_CATEGORY_AIRCON;
}

/**
 * 엑셀 견적서(냉난방/전열교환기 내역서) 동일 구조로 상세 내역서 그룹화
 * - 공종 대신 번호(1, 2, 3...)
 * - 1. 장비대 (실외기 · 실내기 · 판넬 · 싱글 · 올인원 · 전열교환기 · OPTION(리모컨) · 부속자재(분지관·분기관·받침대)) + 소그룹별 소계 + 장비대 합계
 * - 2. 시공비(설치비) = [자재비(동배관/PVC/전선/덕트·기타자재 + 자재비 소계)] + [노무비·경비(맨 마지막 배치 + 노무비·경비 소계)] + 시공비 합계
 */
export function buildGroupedDetailSections(selectedItems = [], workType = 'hvac') {
  const list = selectedItems.filter((i) => (workType === 'all' ? true : i.work_type === workType));

  const equipSubDefs = [
    { key: 'outdoor', title: '멀티 실외기', subtotalLabel: '멀티 실외기 소계', match: (i) => i.dc_group === 'outdoor' && !(i.item_name || '').includes('올인원') && !(i.item_name || '').includes('All in 1') },
    { key: 'indoor', title: '멀티 실내기 (판넬 포함)', subtotalLabel: '멀티 실내기 소계', match: (i) => i.dc_group === 'indoor' || i.dc_group === 'panel' },
    { key: 'single', title: '싱글형', subtotalLabel: '싱글형 소계', match: (i) => i.dc_group === 'single' },
    { key: 'allinone', title: '올인원 (All in 1)', subtotalLabel: '올인원 소계', match: (i) => i.dc_group === 'allinone' || (i.dc_group === 'outdoor' && ((i.item_name || '').includes('올인원') || (i.item_name || '').includes('All in 1'))) },
    { key: 'erv', title: '전열교환기', subtotalLabel: '전열교환기 소계', match: (i) => i.dc_group === 'erv' },
    { key: 'option', title: 'OPTION (리모컨 · 제어기 등)', subtotalLabel: 'OPTION 소계', match: (i) => i.dc_group === 'option' },
    { key: 'accessory', title: '부속자재 (분지관 · 분기관 · 받침대)', subtotalLabel: '부속자재 소계', match: (i) => i.dc_group === 'accessory' || i.section === 'equipment' },
  ];

  // 1. 장비대 분류 (단가 마스터에서 '장비(equipment)'로 구분된 항목만 1.장비대에 포함!)
  const equipItems = list.filter((i) => i.section === 'equipment');
  const usedEquip = new Set();
  const equipGroups = [];
  let seqNo = 1;

  for (const def of equipSubDefs) {
    const matched = [];
    for (const it of equipItems) {
      if (usedEquip.has(it)) continue;
      // 자재 마스터에서 장비대로 분류되었거나, 커스텀 세부분류가 지정된 기타 항목은 아래 세부분류 그룹에서 처리
      if (def.key === 'accessory' && it.dc_group !== 'accessory') continue;
      if (def.match(it)) {
        usedEquip.add(it);
        matched.push({ ...it, row_no: seqNo++ });
      }
    }
    if (matched.length > 0) {
      equipGroups.push({
        key: def.key,
        title: def.title,
        subtotalLabel: def.subtotalLabel,
        items: matched,
        qtySum: matched.reduce((a, b) => a + (Number(b.qty) || 0), 0),
        materialSum: matched.reduce((a, b) => a + (b.material_amount || 0), 0),
        laborSum: matched.reduce((a, b) => a + (b.labor_amount || 0), 0),
        expenseSum: matched.reduce((a, b) => a + (b.expense_amount || 0), 0),
        totalSum: matched.reduce((a, b) => a + (b.line_total || 0), 0),
      });
    }
  }

  // 나머지 장비대 품목(자재 마스터에서 '장비'로 지정한 품목 또는 신규 세부분류 품목)은 세부분류별 소그룹으로 자동 반영!
  const remainingEquipBySub = new Map();
  for (const it of equipItems) {
    if (usedEquip.has(it)) continue;
    usedEquip.add(it);
    const subKey = it.sub_category || '기타 장비';
    if (!remainingEquipBySub.has(subKey)) remainingEquipBySub.set(subKey, []);
    remainingEquipBySub.get(subKey).push({ ...it, row_no: seqNo++ });
  }
  for (const [subKey, items] of remainingEquipBySub.entries()) {
    equipGroups.push({
      key: `eq_sub_${subKey}`,
      title: subKey,
      subtotalLabel: `${subKey} 소계`,
      items,
      qtySum: items.reduce((a, b) => a + (Number(b.qty) || 0), 0),
      materialSum: items.reduce((a, b) => a + (b.material_amount || 0), 0),
      laborSum: items.reduce((a, b) => a + (b.labor_amount || 0), 0),
      expenseSum: items.reduce((a, b) => a + (b.expense_amount || 0), 0),
      totalSum: items.reduce((a, b) => a + (b.line_total || 0), 0),
    });
  }

  const equipTotal = {
    material: equipGroups.reduce((a, g) => a + g.materialSum, 0),
    labor: equipGroups.reduce((a, g) => a + g.laborSum, 0),
    expense: equipGroups.reduce((a, g) => a + g.expenseSum, 0),
    total: equipGroups.reduce((a, g) => a + g.totalSum, 0),
  };

  // 2. 시공비(설치비) 분류: 자재비와 노무비를 분리, 노무비는 맨 마지막!
  const installItems = list.filter((i) => !usedEquip.has(i));
  const installMatRaw = installItems.filter((i) => i.section === 'material' || (i.section !== 'labor' && i.section !== 'expense' && (i.labor_amount || 0) === 0 && (i.expense_amount || 0) === 0));
  const installLaborRaw = installItems.filter((i) => !installMatRaw.includes(i));

  const matSubDefs = [
    {
      key: 'copper',
      title: '동배관 관련 자재',
      subtotalLabel: '동배관 관련 합계',
      match: (i) =>
        (i.auto_pipe_key || '').startsWith('copper_') ||
        (i.auto_pipe_key || '').startsWith('insul_') ||
        i.auto_pipe_key === 'foam_tape' ||
        i.sub_category === '동관' ||
        i.sub_category === '동관보온재' ||
        (i.item_name || '').includes('동관') ||
        (i.item_name || '').includes('고무발포'),
    },
    {
      key: 'pvc',
      title: 'PVC 드레인 관련 자재',
      subtotalLabel: 'PVC 관련 합계',
      match: (i) =>
        (i.auto_pipe_key || '').startsWith('pvc_') ||
        i.auto_pipe_key === 'silver_tape' ||
        i.sub_category === 'PVC' ||
        (i.item_name || '').includes('PVC') ||
        (i.item_name || '').includes('은박테이프') ||
        (i.item_name || '').includes('유연호스'),
    },
    {
      key: 'cable',
      title: '전선·전선관 관련 자재',
      subtotalLabel: '전선 관련 합계',
      match: (i) =>
        ['comm_cable', 'remote_cable', 'cd_pipe'].includes(i.auto_pipe_key || '') ||
        i.sub_category === '전선' ||
        (i.item_name || '').includes('전선') ||
        (i.item_name || '').includes('CD관'),
    },
  ];

  const usedMat = new Set();
  const installMatGroups = [];
  for (const def of matSubDefs) {
    const matched = [];
    for (const it of installMatRaw) {
      if (usedMat.has(it)) continue;
      if (def.match(it)) {
        usedMat.add(it);
        matched.push({ ...it, row_no: seqNo++ });
      }
    }
    if (matched.length > 0) {
      installMatGroups.push({
        key: def.key,
        title: def.title,
        subtotalLabel: def.subtotalLabel,
        items: matched,
        materialSum: matched.reduce((a, b) => a + (b.material_amount || 0), 0),
        laborSum: matched.reduce((a, b) => a + (b.labor_amount || 0), 0),
        expenseSum: matched.reduce((a, b) => a + (b.expense_amount || 0), 0),
        totalSum: matched.reduce((a, b) => a + (b.line_total || 0), 0),
      });
    }
  }

  // 나머지 시공 자재는 단가 마스터의 세부분류(sub_category)별로 자동 그룹화! (신규 세부분류도 내역서에 자동 반영!)
  const remainingMatBySub = new Map();
  for (const it of installMatRaw) {
    if (usedMat.has(it)) continue;
    usedMat.add(it);
    const subKey = it.sub_category || '기타 · 덕트 자재';
    if (!remainingMatBySub.has(subKey)) remainingMatBySub.set(subKey, []);
    remainingMatBySub.get(subKey).push({ ...it, row_no: seqNo++ });
  }
  for (const [subKey, items] of remainingMatBySub.entries()) {
    installMatGroups.push({
      key: `mat_sub_${subKey}`,
      title: subKey,
      subtotalLabel: `${subKey} 소계`,
      items,
      materialSum: items.reduce((a, b) => a + (b.material_amount || 0), 0),
      laborSum: items.reduce((a, b) => a + (b.labor_amount || 0), 0),
      expenseSum: items.reduce((a, b) => a + (b.expense_amount || 0), 0),
      totalSum: items.reduce((a, b) => a + (b.line_total || 0), 0),
    });
  }

  const installMaterialTotal = {
    material: installMatGroups.reduce((a, g) => a + g.materialSum, 0),
    labor: installMatGroups.reduce((a, g) => a + g.laborSum, 0),
    expense: installMatGroups.reduce((a, g) => a + g.expenseSum, 0),
    total: installMatGroups.reduce((a, g) => a + g.totalSum, 0),
  };

  // 노무비(에어컨 인건비 -> 덕트 인건비 -> 기타 직종 -> 공구손료 · 기타공과잡비 순으로 맨 마지막 배치!)
  const directLaborRaw = installLaborRaw.filter((i) => i.section === 'labor' && i.source_type !== 'auto_ratio');
  const autoAndExpenseRaw = [
    ...installLaborRaw.filter((i) => i.section === 'labor' && i.source_type === 'auto_ratio'),
    ...installLaborRaw.filter((i) => i.section !== 'labor'),
  ];

  const laborGroupOrder = [
    { key: 'aircon_labor', title: LABOR_CATEGORY_AIRCON, subtotalLabel: `${LABOR_CATEGORY_AIRCON} 소계` },
    { key: 'duct_labor', title: LABOR_CATEGORY_DUCT, subtotalLabel: `${LABOR_CATEGORY_DUCT} 소계` },
  ];

  const installLaborGroups = [];
  const usedDirectLabor = new Set();

  for (const def of laborGroupOrder) {
    const matched = [];
    for (const it of directLaborRaw) {
      if (usedDirectLabor.has(it)) continue;
      if (resolveLaborCategory(it) === def.title) {
        usedDirectLabor.add(it);
        matched.push({ ...it, labor_category: def.title, row_no: seqNo++ });
      }
    }
    if (matched.length > 0) {
      installLaborGroups.push({
        key: def.key,
        title: def.title,
        subtotalLabel: def.subtotalLabel,
        isDirectLabor: true,
        items: matched,
        qtySum: matched.reduce((a, b) => a + (Number(b.qty) || 0), 0),
        materialSum: matched.reduce((a, b) => a + (b.material_amount || 0), 0),
        laborSum: matched.reduce((a, b) => a + (b.labor_amount || 0), 0),
        expenseSum: matched.reduce((a, b) => a + (b.expense_amount || 0), 0),
        totalSum: matched.reduce((a, b) => a + (b.line_total || 0), 0),
      });
    }
  }

  // 사용자 정의 기타 노무비 분류가 있는 경우 별도 소그룹으로 추가
  const extraLaborByCat = new Map();
  for (const it of directLaborRaw) {
    if (usedDirectLabor.has(it)) continue;
    usedDirectLabor.add(it);
    const cat = resolveLaborCategory(it);
    if (!extraLaborByCat.has(cat)) extraLaborByCat.set(cat, []);
    extraLaborByCat.get(cat).push({ ...it, labor_category: cat, row_no: seqNo++ });
  }
  for (const [cat, items] of extraLaborByCat.entries()) {
    installLaborGroups.push({
      key: `lab_sub_${cat}`,
      title: cat,
      subtotalLabel: `${cat} 소계`,
      isDirectLabor: true,
      items,
      qtySum: items.reduce((a, b) => a + (Number(b.qty) || 0), 0),
      materialSum: items.reduce((a, b) => a + (b.material_amount || 0), 0),
      laborSum: items.reduce((a, b) => a + (b.labor_amount || 0), 0),
      expenseSum: items.reduce((a, b) => a + (b.expense_amount || 0), 0),
      totalSum: items.reduce((a, b) => a + (b.line_total || 0), 0),
    });
  }

  // 공구손료 · 기타공과잡비 · 경비 항목
  if (autoAndExpenseRaw.length > 0) {
    const items = autoAndExpenseRaw.map((it) => ({ ...it, row_no: seqNo++ }));
    installLaborGroups.push({
      key: 'auto_expense',
      title: '공구손료 및 기타경비',
      subtotalLabel: '공구손료 · 기타경비 소계',
      isDirectLabor: false,
      items,
      qtySum: items.reduce((a, b) => a + (Number(b.qty) || 0), 0),
      materialSum: items.reduce((a, b) => a + (b.material_amount || 0), 0),
      laborSum: items.reduce((a, b) => a + (b.labor_amount || 0), 0),
      expenseSum: items.reduce((a, b) => a + (b.expense_amount || 0), 0),
      totalSum: items.reduce((a, b) => a + (b.line_total || 0), 0),
    });
  }

  const orderedLabor = installLaborGroups.flatMap((g) => g.items);

  const installLaborTotal = {
    material: orderedLabor.reduce((a, b) => a + (b.material_amount || 0), 0),
    labor: orderedLabor.reduce((a, b) => a + (b.labor_amount || 0), 0),
    expense: orderedLabor.reduce((a, b) => a + (b.expense_amount || 0), 0),
    total: orderedLabor.reduce((a, b) => a + (b.line_total || 0), 0),
  };

  const airconLaborGrp = installLaborGroups.find((g) => g.key === 'aircon_labor');
  const ductLaborGrp = installLaborGroups.find((g) => g.key === 'duct_labor');
  const laborBreakdown = {
    airconLabor: airconLaborGrp ? airconLaborGrp.laborSum : 0,
    ductLabor: ductLaborGrp ? ductLaborGrp.laborSum : 0,
    otherLabor: Math.max(0, installLaborTotal.labor - (airconLaborGrp?.laborSum || 0) - (ductLaborGrp?.laborSum || 0)),
    expense: installLaborTotal.expense,
  };

  const installTotal = {
    material: installMaterialTotal.material + installLaborTotal.material,
    labor: installMaterialTotal.labor + installLaborTotal.labor,
    expense: installMaterialTotal.expense + installLaborTotal.expense,
    total: installMaterialTotal.total + installLaborTotal.total,
  };

  const grandTotal = {
    material: equipTotal.material + installTotal.material,
    labor: equipTotal.labor + installTotal.labor,
    expense: equipTotal.expense + installTotal.expense,
    total: equipTotal.total + installTotal.total,
  };

  return {
    equipGroups,
    equipTotal,
    installMatGroups,
    installMaterialTotal,
    installLaborGroups,
    installLaborItems: orderedLabor,
    installLaborTotal,
    laborBreakdown,
    installTotal,
    grandTotal,
  };
}

/**
 * 배관 물량 입력표(계통별 구경 쌍 길이)로부터 모든 동관·보온재·PVC·전선·행거·볼트·냉매·용접봉 수량 자동 산출
 * (기존 견적서.xlsx의 1행 밀림 버그 및 판넬 수량 혼입 버그 완전 해결)
 */
export function computePipeAutoQuantities(pipeInputs = [], equipmentCounts = {}) {
  const pairTotals = {};
  let totalPairMeters = 0;

  for (const row of pipeInputs) {
    const sum =
      (Number(row.sys1) || 0) +
      (Number(row.sys2) || 0) +
      (Number(row.sys3) || 0) +
      (Number(row.sys4) || 0) +
      (Number(row.sys5) || 0) +
      (Number(row.sys6) || 0);
    pairTotals[row.pair_key] = sum;
    totalPairMeters += sum;
  }

  const copper = {
    '41.28': 0,
    '34.92': 0,
    '28.58': 0,
    '22.22': 0,
    '19.05': 0,
    '15.88': 0,
    '12.7': 0,
    '9.52': 0,
    '6.35': 0,
  };
  const pvc = { pvc_25: 0, pvc_30: 0, pvc_40: 0 };
  const pairByHanger = { hanger_40: 0, hanger_50: 0, hanger_65: 0, hanger_80: 0 };

  for (const p of PIPE_PAIRS) {
    const len = pairTotals[p.key] || 0;
    if (len <= 0) continue;
    copper[p.liquid] = (copper[p.liquid] || 0) + len;
    copper[p.gas] = (copper[p.gas] || 0) + len;
    pvc[p.pvc] = (pvc[p.pvc] || 0) + len;
    pairByHanger[p.hanger] = (pairByHanger[p.hanger] || 0) + len;
  }

  const totalCopperMeters = Object.values(copper).reduce((a, b) => a + b, 0);
  const totalPvcMeters = pvc.pvc_25 + pvc.pvc_30 + pvc.pvc_40;

  const outdoorQty = Number(equipmentCounts.outdoorQty) || 0;
  const pureIndoorQty = Number(equipmentCounts.pureIndoorQty) || 0;
  const wiredRemoteQty = Number(equipmentCounts.wiredRemoteQty) || 0;

  const hanger40 = Math.ceil(pairByHanger.hanger_40 / 1.7);
  const hanger50 = Math.ceil((pairByHanger.hanger_50 + pvc.pvc_25) / 1.7);
  const hanger65 = Math.ceil((pairByHanger.hanger_65 + pvc.pvc_30) / 1.7);
  const hanger80 = Math.ceil((pairByHanger.hanger_80 + pvc.pvc_40) / 1.7);
  const totalHangers = hanger40 + hanger50 + hanger65 + hanger80;

  const commCable = Math.round(totalPairMeters * 1.5);
  const remoteCable = Math.round(wiredRemoteQty * 15);
  const cdPipe = commCable + remoteCable;
  const threadedRod = totalHangers + pureIndoorQty * 4;

  return {
    copper_41_28: copper['41.28'],
    copper_34_92: copper['34.92'],
    copper_28_58: copper['28.58'],
    copper_22_22: copper['22.22'],
    copper_19_05: copper['19.05'],
    copper_15_88: copper['15.88'],
    copper_12_7: copper['12.7'],
    copper_9_52: copper['9.52'],
    copper_6_35: copper['6.35'],
    insul_41_28: copper['41.28'],
    insul_34_92: copper['34.92'],
    insul_28_58: copper['28.58'],
    insul_22_22: copper['22.22'],
    insul_19_05: copper['19.05'],
    insul_15_88: copper['15.88'],
    insul_12_7: copper['12.7'],
    insul_9_52: copper['9.52'],
    insul_6_35: copper['6.35'],
    foam_tape: totalCopperMeters > 0 ? Math.ceil(totalCopperMeters / 50) : 0,
    pvc_25: pvc.pvc_25,
    pvc_30: pvc.pvc_30,
    pvc_40: pvc.pvc_40,
    pvc_insul_25: pvc.pvc_25,
    pvc_insul_30: pvc.pvc_30,
    pvc_insul_40: pvc.pvc_40,
    silver_tape: totalPvcMeters > 0 ? Math.ceil(totalPvcMeters / 200) : 0,
    comm_cable: commCable,
    remote_cable: remoteCable,
    cd_pipe: cdPipe,
    hanger_40: hanger40,
    hanger_50: hanger50,
    hanger_65: hanger65,
    hanger_80: hanger80,
    threaded_rod: totalPairMeters > 0 || pureIndoorQty > 0 ? threadedRod : 0,
    set_anchor: totalPairMeters > 0 || pureIndoorQty > 0 ? threadedRod : 0,
    rod_socket: totalPairMeters > 0 || pureIndoorQty > 0 ? threadedRod : 0,
    nitrogen: totalPairMeters > 0 && outdoorQty > 0 ? outdoorQty * 2 : 0,
    r410a: totalCopperMeters > 0 ? Math.round(totalCopperMeters * 0.05 * 10) / 10 : 0,
    brazing_rod: totalCopperMeters > 0 ? Math.ceil(totalCopperMeters / 15) : 0,
    _meta: {
      totalPairMeters,
      totalCopperMeters,
      totalPvcMeters,
      totalHangers,
    },
  };
}

/**
 * 견적서 전체 합계 · 갑지 · 자동 비율 항목(동관부속 5%, PVC부속 20%, 전열부속 5%, 공구손료 3%, 기타공과잡비 5%) ·
 * 소비자 DC(네고) · 내부 원가/마진 분석 일괄 계산
 */
export function calculateEstimate(estimate, dcRulesMap, rawItems = []) {
  const dcMap = { ...DEFAULT_DC_RULES, ...dcRulesMap };
  const vatMode = estimate.vat_mode || 'excluded';
  const materialFactor = Number(dcMap.material_factor) || 1.0;

  // 선정된 항목(qty > 0 또는 금액 > 0)만 내역서에 반영
  const computedItems = [];
  let hvacEquipMat = 0;
  let hvacInstallMat = 0;
  let hvacInstallLabor = 0;
  let hvacAirconLabor = 0;
  let hvacDuctLabor = 0;
  let hvacInstallExp = 0;
  let hvacCopperMat = 0;
  let hvacPvcMat = 0;

  let ervEquipMat = 0;
  let ervInstallMat = 0;
  let ervInstallLabor = 0;
  let ervAirconLabor = 0;
  let ervDuctLabor = 0;
  let ervInstallExp = 0;

  let totalListPrice = 0;
  let totalEquipCost = 0;
  let totalInstallCost = 0;
  let pureIndoorQty = 0;
  let outdoorQty = 0;
  let ervUnitQty = 0;

  for (const item of rawItems) {
    const qty = Number(item.qty) || 0;
    let matUnit = Number(item.material_unit_price) || 0;
    let labUnit = Number(item.labor_unit_price) || 0;
    let expUnit = Number(item.expense_unit_price) || 0;
    let costUnit = Number(item.cost_unit_price) || 0;

    if (Number(item.list_price) > 0 && (item.section === 'equipment' || item.source_type === 'equipment')) {
      const grp = item.dc_group || 'option';
      const dcRate = item.dc_rate_override != null ? Number(item.dc_rate_override) : (dcMap[grp] ?? 1.0);
      matUnit = calcEquipmentUnitPrice(item.list_price, dcRate, item.vat_included ?? 1, vatMode, -2);
      if (costUnit <= 0) {
        costUnit = calcEquipmentUnitPrice(item.list_price, Math.max(0.45, dcRate - 0.08), item.vat_included ?? 1, vatMode, -2);
      }
    } else if ((item.section === 'material' || item.source_type === 'pipe_auto') && item.source_type !== 'custom') {
      matUnit = roundTo(matUnit * materialFactor, -2);
    }

    const matAmt = Math.round(qty * matUnit);
    const labAmt = Math.round(qty * labUnit);
    const expAmt = Math.round(qty * expUnit);
    const lineTotal = matAmt + labAmt + expAmt;

    // 수량 > 0 또는 금액 > 0 인 선정 품목만 내역서에 포함
    if (qty <= 0 && lineTotal <= 0) continue;

    const resolvedLabCat = item.section === 'labor' ? resolveLaborCategory(item) : '';
    computedItems.push({
      ...item,
      sub_category: item.section === 'labor' ? (item.sub_category || resolvedLabCat) : (item.sub_category || ''),
      labor_category: resolvedLabCat,
      qty,
      material_unit_price: matUnit,
      labor_unit_price: labUnit,
      expense_unit_price: expUnit,
      material_amount: matAmt,
      labor_amount: labAmt,
      expense_amount: expAmt,
      line_total: lineTotal,
    });

    if (item.work_type === 'erv') {
      if (item.section === 'equipment') {
        ervEquipMat += matAmt;
        totalListPrice += Math.round(qty * (Number(item.list_price) || 0));
        totalEquipCost += Math.round(qty * costUnit);
        if (item.dc_group === 'erv') ervUnitQty += qty;
      } else {
        ervInstallMat += matAmt;
        ervInstallLabor += labAmt;
        if (labAmt > 0 && item.section === 'labor') {
          if (resolvedLabCat === LABOR_CATEGORY_DUCT) ervDuctLabor += labAmt;
          else if (resolvedLabCat === LABOR_CATEGORY_AIRCON) ervAirconLabor += labAmt;
        }
        ervInstallExp += expAmt;
        totalInstallCost += Math.round(qty * (costUnit > 0 ? costUnit : (matUnit * 0.8 + labUnit * 0.85 + expUnit)));
      }
    } else {
      if (item.section === 'equipment') {
        hvacEquipMat += matAmt;
        totalListPrice += Math.round(qty * (Number(item.list_price) || 0));
        totalEquipCost += Math.round(qty * costUnit);
        if (item.dc_group === 'outdoor') outdoorQty += qty;
        // 순수 실내기 대수 집계 (판넬 제외!)
        if (item.dc_group === 'indoor' || item.dc_group === 'single' || item.dc_group === 'allinone') {
          pureIndoorQty += qty;
        }
      } else {
        hvacInstallMat += matAmt;
        hvacInstallLabor += labAmt;
        if (labAmt > 0 && item.section === 'labor') {
          if (resolvedLabCat === LABOR_CATEGORY_DUCT) hvacDuctLabor += labAmt;
          else if (resolvedLabCat === LABOR_CATEGORY_AIRCON) hvacAirconLabor += labAmt;
        }
        hvacInstallExp += expAmt;
        if (item.auto_pipe_key?.startsWith('copper_')) hvacCopperMat += matAmt;
        if (item.auto_pipe_key?.startsWith('pvc_') && !item.auto_pipe_key?.startsWith('pvc_insul_')) hvacPvcMat += matAmt;
        totalInstallCost += Math.round(qty * (costUnit > 0 ? costUnit : (matUnit * 0.8 + labUnit * 0.85 + expUnit)));
      }
    }
  }

  // 자동 비율 항목 (순환참조 및 누락 없는 깔끔한 공식)
  const autoDerivedItems = [];
  if (hvacCopperMat > 0) {
    const amt = roundTo(hvacCopperMat * 0.05, -2);
    hvacInstallMat += amt;
    autoDerivedItems.push({
      work_type: 'hvac',
      section: 'material',
      source_type: 'auto_ratio',
      item_name: '동관부속',
      spec: '동관 총금액의 5%',
      unit: '식',
      qty: 1,
      material_unit_price: amt,
      labor_unit_price: 0,
      expense_unit_price: 0,
      material_amount: amt,
      labor_amount: 0,
      expense_amount: 0,
      line_total: amt,
    });
  }
  if (hvacPvcMat > 0) {
    const amt = roundTo(hvacPvcMat * 0.20, -2);
    hvacInstallMat += amt;
    autoDerivedItems.push({
      work_type: 'hvac',
      section: 'material',
      source_type: 'auto_ratio',
      item_name: 'PVC 부속',
      spec: 'PVC 파이프 총금액의 20%',
      unit: '식',
      qty: 1,
      material_unit_price: amt,
      labor_unit_price: 0,
      expense_unit_price: 0,
      material_amount: amt,
      labor_amount: 0,
      expense_amount: 0,
      line_total: amt,
    });
  }
  if (hvacInstallLabor > 0) {
    const amt = roundTo(hvacInstallLabor * 0.03, -2);
    hvacInstallLabor += amt;
    autoDerivedItems.push({
      work_type: 'hvac',
      section: 'labor',
      source_type: 'auto_ratio',
      item_name: '공구손료',
      spec: '인건비의 3%',
      unit: '식',
      qty: 1,
      material_unit_price: 0,
      labor_unit_price: amt,
      expense_unit_price: 0,
      material_amount: 0,
      labor_amount: amt,
      expense_amount: 0,
      line_total: amt,
    });
  }
  if (hvacInstallMat + hvacInstallLabor > 0) {
    const amt = roundTo((hvacInstallMat + hvacInstallLabor) * 0.05, -2);
    hvacInstallExp += amt;
    autoDerivedItems.push({
      work_type: 'hvac',
      section: 'expense',
      source_type: 'auto_ratio',
      item_name: '기타공과잡비',
      spec: '(설치 재료비 + 설치 노무비) × 5%',
      unit: '식',
      qty: 1,
      material_unit_price: 0,
      labor_unit_price: 0,
      expense_unit_price: amt,
      material_amount: 0,
      labor_amount: 0,
      expense_amount: amt,
      line_total: amt,
    });
  }
  if (ervInstallMat > 0) {
    const amt = roundTo(ervInstallMat * 0.05, -2);
    ervInstallMat += amt;
    autoDerivedItems.push({
      work_type: 'erv',
      section: 'material',
      source_type: 'auto_ratio',
      item_name: '부속자재',
      spec: '전열교환기 자재비 총금액의 5%',
      unit: '식',
      qty: 1,
      material_unit_price: amt,
      labor_unit_price: 0,
      expense_unit_price: 0,
      material_amount: amt,
      labor_amount: 0,
      expense_amount: 0,
      line_total: amt,
    });
  }
  if (ervInstallMat + ervInstallLabor > 0) {
    const amt = roundTo((ervInstallMat + ervInstallLabor) * 0.05, -2);
    ervInstallExp += amt;
    autoDerivedItems.push({
      work_type: 'erv',
      section: 'expense',
      source_type: 'auto_ratio',
      item_name: '기타공과잡비',
      spec: '(설치 재료비 + 설치 노무비) × 5%',
      unit: '식',
      qty: 1,
      material_unit_price: 0,
      labor_unit_price: 0,
      expense_unit_price: amt,
      material_amount: 0,
      labor_amount: 0,
      expense_amount: amt,
      line_total: amt,
    });
  }

  const hvacInstallTotal = hvacInstallMat + hvacInstallLabor + hvacInstallExp;
  const hvacTotal = hvacEquipMat + hvacInstallTotal;

  const ervInstallTotal = ervInstallMat + ervInstallLabor + ervInstallExp;
  const ervTotal = ervEquipMat + ervInstallTotal;

  const rawSubtotal = hvacTotal + ervTotal;
  const negoDiscount = Math.max(0, Number(estimate.nego_discount_amount) || 0);
  const afterNego = Math.max(0, rawSubtotal - negoDiscount);
  const finalBaseAmount = estimate.round_down_10k ? roundDownTo(afterNego, -4) : Math.round(afterNego);
  const roundingCut = afterNego - finalBaseAmount;

  let supplyAmount = finalBaseAmount;
  let vatAmount = Math.round(supplyAmount * 0.1);
  let grandTotal = supplyAmount + vatAmount;
  if (vatMode === 'included') {
    grandTotal = finalBaseAmount;
    supplyAmount = Math.round(grandTotal / 1.1);
    vatAmount = grandTotal - supplyAmount;
  }

  const estimatedTotalCost = totalEquipCost + totalInstallCost;
  const expectedProfit = supplyAmount - estimatedTotalCost;
  const expectedMarginPct = supplyAmount > 0 ? Math.round((expectedProfit / supplyAmount) * 1000) / 10 : 0;
  const minMarginPct = Number(estimate.min_margin_pct ?? 10);
  const installPerIndoor = pureIndoorQty > 0 ? Math.round(hvacInstallTotal / pureIndoorQty) : 0;

  const allSelected = [...computedItems, ...autoDerivedItems];
  return {
    selectedItems: allSelected,
    detailSections: {
      hvac: buildGroupedDetailSections(allSelected, 'hvac'),
      erv: buildGroupedDetailSections(allSelected, 'erv'),
      all: buildGroupedDetailSections(allSelected, 'all'),
    },
    summary: {
      hvac: {
        equipment: hvacEquipMat,
        installMaterial: hvacInstallMat,
        installLabor: hvacInstallLabor,
        airconLabor: hvacAirconLabor,
        ductLabor: hvacDuctLabor,
        installExpense: hvacInstallExp,
        installTotal: hvacInstallTotal,
        total: hvacTotal,
      },
      erv: {
        equipment: ervEquipMat,
        installMaterial: ervInstallMat,
        installLabor: ervInstallLabor,
        airconLabor: ervAirconLabor,
        ductLabor: ervDuctLabor,
        installExpense: ervInstallExp,
        installTotal: ervInstallTotal,
        total: ervTotal,
      },
      laborBreakdown: {
        airconLabor: hvacAirconLabor + ervAirconLabor,
        ductLabor: hvacDuctLabor + ervDuctLabor,
        otherLabor: Math.max(0, (hvacInstallLabor + ervInstallLabor) - (hvacAirconLabor + ervAirconLabor) - (hvacDuctLabor + ervDuctLabor)),
      },
      totalMaterial: hvacEquipMat + hvacInstallMat + ervEquipMat + ervInstallMat,
      totalLabor: hvacInstallLabor + ervInstallLabor,
      totalExpense: hvacInstallExp + ervInstallExp,
      rawSubtotal,
      negoDiscount,
      roundingCut,
      finalBaseAmount, // 갑지 표시 금액 (VAT별도 시 공급가액, VAT포함 시 합계)
      supplyAmount,
      vatAmount,
      grandTotal,
      vatMode,
      koreanAmount: numberToKorean(finalBaseAmount),
    },
    analysis: {
      totalListPrice,
      totalEquipQuote: hvacEquipMat + ervEquipMat,
      totalEquipCost,
      totalInstallQuote: hvacInstallTotal + ervInstallTotal,
      totalInstallCost,
      estimatedTotalCost,
      expectedProfit,
      expectedMarginPct,
      marginWarning: supplyAmount > 0 && expectedMarginPct < minMarginPct,
      minMarginPct,
      outdoorQty,
      pureIndoorQty,
      ervUnitQty,
      installPerIndoor,
    },
  };
}

export function calcWithholding(workerType, grossAmount) {
  const gross = Math.max(0, Math.round(Number(grossAmount) || 0));
  const floor10 = (v) => Math.floor(v / 10) * 10;

  if (workerType === 'daily_worker') {
    const taxable = Math.max(0, gross - 150000);
    let incomeTax = floor10(taxable * 0.06 * 0.45);
    if (incomeTax < 1000) incomeTax = 0; // 소액부징수
    const localTax = floor10(incomeTax * 0.1);
    const totalTax = incomeTax + localTax;
    return { gross_amount: gross, income_tax: incomeTax, local_tax: localTax, total_tax: totalTax, net_pay: gross - totalTax };
  }

  // freelancer_33 (사업소득 3.3%)
  const incomeTax = floor10(gross * 0.03);
  const localTax = floor10(incomeTax * 0.1);
  const totalTax = incomeTax + localTax;
  return { gross_amount: gross, income_tax: incomeTax, local_tax: localTax, total_tax: totalTax, net_pay: gross - totalTax };
}

export function numberToKorean(num) {
  const n = Math.floor(Math.abs(Number(num) || 0));
  if (n === 0) return '영';
  const digits = ['', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'];
  const smallUnits = ['', '십', '백', '천'];
  const bigUnits = ['', '만', '억', '조'];
  let result = '';
  let bigIdx = 0;
  let temp = n;

  while (temp > 0) {
    const chunk = temp % 10000;
    if (chunk > 0) {
      let chunkStr = '';
      let c = chunk;
      for (let i = 0; i < 4; i++) {
        const d = c % 10;
        if (d > 0) {
          chunkStr = digits[d] + smallUnits[i] + chunkStr;
        }
        c = Math.floor(c / 10);
      }
      result = chunkStr + bigUnits[bigIdx] + result;
    }
    temp = Math.floor(temp / 10000);
    bigIdx++;
  }
  return result;
}

/**
 * 전화번호 표준 하이픈 포맷터 (예: 01012345678 -> 010-1234-5678, 0212345678 -> 02-1234-5678)
 */
export function formatPhoneNumber(raw = '') {
  const str = String(raw || '').trim();
  if (!str) return '';
  const formatDigits = (digits) => {
    if (digits.startsWith('02')) {
      if (digits.length === 9) return `${digits.slice(0, 2)}-${digits.slice(2, 5)}-${digits.slice(5)}`;
      if (digits.length === 10) return `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6)}`;
    }
    if (digits.length === 11) return `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7)}`;
    if (digits.length === 10) return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
    if (digits.length === 12) return `${digits.slice(0, 4)}-${digits.slice(4, 8)}-${digits.slice(8)}`;
    if (digits.length === 8) return `${digits.slice(0, 4)}-${digits.slice(4)}`;
    return null;
  };
  if (/^[\d\s\-().+]+$/.test(str)) {
    const digits = str.replace(/\D/g, '');
    const formatted = formatDigits(digits);
    return formatted || str;
  }
  return str.replace(/\b(\d[\d\s.-]{6,13}\d)\b/g, (m) => {
    const digits = m.replace(/\D/g, '');
    return formatDigits(digits) || m;
  });
}
