// 用实测的富途页面结构（div 网格、同比+数值双片段、万亿/亿混排、-- 缺失、表尾元信息行）
// 构造合成叶子元素，验证油猴脚本核心逻辑。运行：node test-exporter.js
'use strict';
const assert = require('assert');
const core = require('./futunn-financial-exporter.user.js');

const PERIODS = ['2026/Q9', '2026/H1', '2026/Q1', '2025/FY', '2025/Q9', '2025/H1', '2025/Q1',
  '2024/FY', '2024/Q9', '2024/H1', '2024/Q1', '2023/FY', '2023/Q9', '2023/H1', '2023/Q1',
  '2022/FY', '2022/Q9', '2022/H1', '2022/Q1', '2021/FY'];

// 前 5 期为 2026-12-14 实测原文，其余期填充同格式数据
const ROWS = [
  ['资产合计', [['+13.19%', '2.35万亿'], ['+7.26%', '2.16万亿'], ['+6.94%', '2.05万亿'], ['+14.49%', '2.04万亿'], ['+20.30%', '2.07万亿']]],
  ['流动资产合计', [['+21.64%', '7081.44亿'], ['+21.62%', '6634.24亿'], ['+21.32%', '6469.36亿'], ['+20.01%', '5954.60亿'], ['+11.06%', '5821.53亿']]],
  ['现金及等价物', [['+44.84%', '2317.17亿'], ['+13.66%', '2069.30亿'], ['+6.10%', '2177.70亿'], ['+6.43%', '1410.41亿'], ['+9.98%', '1599.82亿']]],
  ['流动资产特殊项目', [['--', '--'], ['--', '--'], ['--', '--'], ['--', '--'], ['--', '--']]],
  ['-其他储备', [['-89.63%', '164.55亿'], ['-96.04%', '58.93亿'], ['-90.48%', '76.40亿'], ['+92.01%', '904.94亿'], ['+651.76%', '1587.19亿']]],
  ['股东权益合计', [['+2.97%', '1.30万亿'], ['+1.63%', '1.22万亿'], ['+7.90%', '1.21万亿'], ['+17.76%', '1.24万亿'], ['+28.56%', '1.26万亿']]],
];
const META_ROWS = [
  ['截止日期', ['2026/09/30', '2026/06/30', '2026/03/31', '2025/12/31', '2025/09/30']],
  ['会计准则', ['国际会计准则', '国际会计准则', '国际会计准则', '国际会计准则', '国际会计准则']],
  ['审计意见', ['--', '--', '--', '无保留意见', '--']],
];

function leaf(text, cx, cy, w) {
  w = w || Math.max(30, text.length * 13);
  return { text, left: cx - w / 2, right: cx + w / 2, top: cy - 9, bottom: cy + 9 };
}

// layout: 'side' 同比与数值左右排；'stacked' 上下排；'noyoy' 关闭显示同比
function buildLeaves(layout) {
  const leaves = [];
  const colX = PERIODS.map((_, i) => 460 + i * 150);
  // 上方图表轴上的期间文本（干扰项，数量少，不应被选为表头）
  ['2025/Q1', '2025/H1', '2025/Q9', '2025/FY'].forEach((p, i) => leaves.push(leaf(p, 300 + i * 120, 70)));
  leaves.push(leaf('累计季报·全部', 180, 150, 120));
  leaves.push(leaf('显示同比', 300, 150, 70));
  // 表头
  leaves.push({ text: '币种： CNY', left: 110, right: 210, top: 191, bottom: 209 });
  PERIODS.forEach((p, i) => leaves.push(leaf(p, colX[i], 200)));
  // 数据行
  ROWS.forEach(([label, cells], r) => {
    const cy = 244 + r * 40;
    leaves.push({ text: label, left: 110, right: 110 + label.length * 14, top: cy - 9, bottom: cy + 9 });
    PERIODS.forEach((_, c) => {
      const [yoy, val] = cells[c] || ['+1.00%', '100.00亿'];
      if (layout === 'stacked') {
        leaves.push(leaf(yoy, colX[c] + 25, cy - 10));
        leaves.push(leaf(val, colX[c] + 25, cy + 10));
      } else if (layout === 'noyoy') {
        leaves.push(leaf(val, colX[c] + 30, cy));
      } else {
        leaves.push(leaf(yoy, colX[c] - 38, cy));
        leaves.push(leaf(val, colX[c] + 38, cy));
      }
    });
  });
  // 表尾元信息行（每格单片段）
  META_ROWS.forEach(([label, cells], r) => {
    const cy = 244 + (ROWS.length + r) * 40;
    leaves.push({ text: label, left: 110, right: 110 + label.length * 14, top: cy - 9, bottom: cy + 9 });
    PERIODS.forEach((_, c) => leaves.push(leaf(cells[c] || cells[cells.length - 1], colX[c] + 30, cy)));
  });
  // 表下注释与页脚（不应被吃进表格）
  const noteY = 244 + (ROWS.length + META_ROWS.length) * 40 + 30;
  leaves.push({ text: 'FY：Financial Year 年度报告，相当于上市公司向SEC披露的10-K文件。', left: 110, right: 700, top: noteY, bottom: noteY + 18 });
  leaves.push(leaf('关于我们', 150, noteY + 60));
  leaves.push(leaf('投资者关系', 260, noteY + 60));
  return leaves;
}

for (const layout of ['side', 'stacked', 'noyoy']) {
  const leaves = buildLeaves(layout);
  const header = core.findPeriodHeader(leaves);
  assert(header, layout + ': 应找到表头');
  assert.strictEqual(header.periods.length, 20, layout + ': 20 个期间');
  assert.strictEqual(header.periods[0], '2026/Q9');
  assert.strictEqual(header.periods[19], '2021/FY');

  const grid = core.buildGrid(leaves, header);
  assert(grid, layout + ': 应构建网格');
  assert.strictEqual(grid.rows.length, ROWS.length + META_ROWS.length,
    layout + ': 行数应为 ' + (ROWS.length + META_ROWS.length) + '，实际 ' + grid.rows.length +
    ' 标签=' + grid.rows.map(r => r.label).join(','));
  assert.strictEqual(grid.rows[0].label, '资产合计');
  assert.strictEqual(grid.rows[4].label, '-其他储备', '指标名前导负号保留');
  assert.strictEqual(grid.rows[grid.rows.length - 1].label, '审计意见', '注释/页脚未混入');

  const matrix = core.buildMatrix(grid, { currency: 'CNY', includeYoY: false });
  assert.deepStrictEqual(matrix[0].slice(0, 4), ['指标', '单位', '2026/Q9', '2026/H1']);
  assert.strictEqual(matrix[1][0], '资产合计');
  assert.strictEqual(matrix[1][1], '亿CNY');
  assert.strictEqual(matrix[1][2], '23500', layout + ': 2.35万亿 -> 23500亿');
  assert.strictEqual(matrix[1][3], '21600');
  assert.strictEqual(matrix[2][2], '7081.44', layout + ': 亿保持原值');
  assert.strictEqual(matrix[4][2], '', layout + ': -- 导出为空');
  assert.strictEqual(matrix[5][2], '164.55');
  const dateRow = matrix.find(r => r[0] === '截止日期');
  assert.strictEqual(dateRow[2], '2026/09/30', '截止日期原文保留');
  assert.strictEqual(dateRow[1], '');
  const auditRow = matrix.find(r => r[0] === '审计意见');
  assert.strictEqual(auditRow[2], '', '审计意见 -- 为空');
  assert.strictEqual(auditRow[5], '无保留意见');

  if (layout !== 'noyoy') {
    const withYoY = core.buildMatrix(grid, { currency: 'CNY', includeYoY: true });
    const yoyRow = withYoY.find(r => r[0] === '资产合计（同比）');
    assert(yoyRow, '应有同比行');
    assert.strictEqual(yoyRow[1], '%');
    assert.strictEqual(yoyRow[2], '13.19');
    assert.strictEqual(yoyRow[3], '7.26');
    assert(!withYoY.find(r => r[0] === '截止日期（同比）'), '元信息行不生成同比行');
  }

  const transposed = core.transposeMatrix(matrix);
  assert.strictEqual(transposed.length, 21, '转置后 1 表头 + 20 期');
  assert.strictEqual(transposed[0][0], '期间');
  assert.strictEqual(transposed[0][1], '资产合计（亿CNY）');
  assert.strictEqual(transposed[1][0], '2026/Q9');
  assert.strictEqual(transposed[1][1], '23500');
  // 图表版：期间正序（旧→新），指标做列供飞书按字段名选系列
  const chart = core.transposeMatrix(matrix, true);
  assert.strictEqual(chart[1][0], '2021/FY', '图表版首行应为最旧期间');
  assert.strictEqual(chart[chart.length - 1][0], '2026/Q9', '图表版末行应为最新期间');
  assert.strictEqual(chart[chart.length - 1][1], '23500', '正序后数值仍与期间对齐');
  assert.ok(core.periodKey('2026/Q1') < core.periodKey('2026/H1'));
  assert.ok(core.periodKey('2026/H1') < core.periodKey('2026/Q9'));
  assert.ok(core.periodKey('2026/Q9') < core.periodKey('2026/FY'));

  const csv = core.toCSV(matrix);
  assert(csv.charCodeAt(0) === 0xfeff, 'CSV 带 BOM');
  assert(csv.includes('资产合计,亿CNY,23500,21600'), 'CSV 首行数据正确');
  const tsv = core.toTSV(matrix);
  assert(tsv.split('\n')[1].split('\t')[2] === '23500', 'TSV 可粘贴飞书');
  console.log(layout + ': OK（' + grid.rows.length + ' 行 × ' + header.periods.length + ' 期）');
}

// 数值清洗单元测试
assert.deepStrictEqual(core.cleanValue('2.35万亿', 'CNY'), { value: '23500', unit: '亿CNY' });
assert.deepStrictEqual(core.cleanValue('7081.44亿', 'CNY'), { value: '7081.44', unit: '亿CNY' });
assert.deepStrictEqual(core.cleanValue('-69.55亿', 'CNY'), { value: '-69.55', unit: '亿CNY' });
assert.deepStrictEqual(core.cleanValue('3.5万', 'HKD'), { value: '0.00035', unit: '亿HKD' });
assert.deepStrictEqual(core.cleanValue('12.30%', 'CNY'), { value: '12.3', unit: '%' });
assert.deepStrictEqual(core.cleanValue('--', 'CNY'), { value: '', unit: '' });
assert.deepStrictEqual(core.cleanValue('1,234.56亿', 'CNY'), { value: '1234.56', unit: '亿CNY' });
assert.deepStrictEqual(core.cleanValue('2026/09/30', 'CNY'), { value: '2026/09/30', unit: '' });
assert.strictEqual(core.cleanYoY('+13.19%'), '13.19');
assert.strictEqual(core.cleanYoY('--'), '');
assert.strictEqual(core.toCSV([['a,b', 'x"y']]).slice(1).trim(), '"a,b","x""y"');
assert.strictEqual(core.sanitizeFilename('00700/腾讯:控股'), '00700-腾讯-控股');

// 数值/单位被拆成独立片段时也要能拼回去
assert.deepStrictEqual(
  core.parseCellTokens([{ text: '+13.19' }, { text: '%' }, { text: '2.35' }, { text: '万亿' }]),
  { yoy: '+13.19%', value: '2.35万亿' });
assert.deepStrictEqual(
  core.parseCellTokens([{ text: '--' }, { text: '--' }]),
  { yoy: '--', value: '--' });
assert.deepStrictEqual(
  core.parseCellTokens([{ text: '7081.44亿' }]),
  { yoy: '', value: '7081.44亿' });

// ---- K 线数据识别 ----
// 形态一：对象数组（富途常见字段名），嵌套在 data.list 里，季K
const quarterCandles = [
  ['2025-07-01', 504.7, 657.7, 677.7, 497.3],
  ['2025-10-01', 662.2, 593.7, 677.5, 578.5],
  ['2026-01-01', 595.2, 478.7, 633.7, 470.7],
  ['2026-04-01', 498.7, 429.8, 521.2, 411.0],
  ['2026-07-01', 442.6, 431.0, 497.8, 419.0],
  ['2026-10-01', 422.0, 351.2, 431.2, 333.0],
];
const objJson = {
  code: 0,
  data: {
    list: quarterCandles.map(([t, o, c, h, l]) => ({
      time_key: t, open_price: o, close_price: c, high_price: h, low_price: l,
      volume: 1700000000, turnover: 90000000000, turnover_rate: 18.5,
    })),
  },
};
let datasets = core.extractKlineDatasets(objJson);
assert.strictEqual(datasets.length, 1, '对象数组应识别出 1 个数据集');
assert.strictEqual(datasets[0].period, '季K');
assert.strictEqual(datasets[0].candles.length, 6);
assert.strictEqual(datasets[0].candles[4].close, 431.0);
let kMatrix = core.klineToMatrix(datasets[0]);
assert.deepStrictEqual(kMatrix[0], ['时间', '财报期间', '开盘价', '收盘价', '最高价', '最低价', '涨跌额', '涨跌幅%', '成交量', '成交额', '换手率%']);
assert.strictEqual(kMatrix[5][0], '2026-07-01');
assert.strictEqual(kMatrix[5][1], '2026/Q9', '三季度季K 对齐财报 2026/Q9');
assert.strictEqual(kMatrix[5][3], '431');
assert.strictEqual(kMatrix[2][1], '2025/FY', '四季度季K 对齐财报 FY');

// 形态二：数组元组 [时间戳秒, 开, 收, 高, 低, 量, 额]，月K
const tupleJson = {
  data: quarterCandles.map(([t, o, c, h, l], i) => [
    Math.floor(new Date(2026, i, 1).getTime() / 1000), o, c, h, l, 1000000, 500000000,
  ]),
};
datasets = core.extractKlineDatasets(tupleJson);
assert.strictEqual(datasets.length, 1, '元组数组应识别');
assert.strictEqual(datasets[0].period, '月K');
assert.strictEqual(datasets[0].candles[0].open, 504.7);
assert.strictEqual(datasets[0].candles[0].close, 657.7);
assert.strictEqual(datasets[0].candles[0].high, 677.7);

// 形态三：平行数组
const parallelJson = {
  times: quarterCandles.map(c => c[0]),
  opens: quarterCandles.map(c => c[1]),
  closes: quarterCandles.map(c => c[2]),
  highs: quarterCandles.map(c => c[3]),
  lows: quarterCandles.map(c => c[4]),
};
datasets = core.extractKlineDatasets(parallelJson);
assert.strictEqual(datasets.length, 1, '平行数组应识别');
assert.strictEqual(datasets[0].period, '季K');

// 非 K 线 JSON 不应误报
assert.strictEqual(core.extractKlineDatasets({ data: { list: [{ name: 'a', price: 1 }, { name: 'b', price: 2 }] } }).length, 0);
assert.strictEqual(core.extractKlineDatasets({ news: [{ title: 'x', time: '2026-01-01' }] }).length, 0);

// 时间解析与财报期间映射
assert.strictEqual(core.fiscalPeriodLabel(new Date(2026, 0, 1).getTime()), '2026/Q1');
assert.strictEqual(core.fiscalPeriodLabel(new Date(2026, 3, 1).getTime()), '2026/H1');
assert.strictEqual(core.fiscalPeriodLabel(new Date(2026, 9, 1).getTime()), '2026/FY');
assert(core.parseTimeValue(20260701) === new Date(2026, 6, 1).getTime());
assert(core.parseTimeValue('2026/07/01') === new Date(2026, 6, 1).getTime());
// 回归：t 是成交额而非时间时，不能把成交额当时间戳导出（v0.2.0 实测 bug：日期跑到公元 4847 年）
const bogusJson = {
  data: {
    list: quarterCandles.map(([t, o, c, h, l], i) => ({
      o, c, h, l, v: 1700000000, t: 1081382400 + i * 9876543210,
    })),
  },
};
assert.strictEqual(core.extractKlineDatasets(bogusJson).length, 0,
  '只有成交额 t、没有时间字段的数据集必须拒绝，不能导出错误日期');

// 时间数组与 K 线对象数组并列时应能拼起来，t 作为成交额
const zipJson = {
  times: quarterCandles.map(c => c[0]),
  list: quarterCandles.map(([t, o, c, h, l]) => ({ o, c, h, l, v: 1700000000, t: 90000000000 })),
};
datasets = core.extractKlineDatasets(zipJson);
assert.strictEqual(datasets.length, 1, '并列时间数组应能拼出数据集');
assert.strictEqual(datasets[0].period, '季K');
assert.strictEqual(datasets[0].candles[4].close, 431.0);
assert.strictEqual(datasets[0].candles[4].amount, 90000000000);

// 元组时间在末尾的形态
const tupleEndJson = {
  data: quarterCandles.map(([t, o, c, h, l]) => [o, c, h, l, 1700000000, 90000000000, t]),
};
datasets = core.extractKlineDatasets(tupleEndJson);
assert.strictEqual(datasets.length, 1, '元组时间在末尾应识别');
assert.strictEqual(datasets[0].period, '季K');
assert.strictEqual(datasets[0].candles[5].close, 351.2);

// 降序排列的 K 线也应接受并排正
const descJson = { list: objJson.data.list.slice().reverse() };
datasets = core.extractKlineDatasets(descJson);
assert.strictEqual(datasets.length, 1, '降序 K 线应识别');
assert.strictEqual(datasets[0].candles[0].close, 657.7);
// 真实样本（2026-12-14 实测腾讯 00700 get-kline 季K 响应节选）：k=时间戳秒，t=成交额，r=换手率小数
const realQuarterJson = { code: 0, message: '成功', data: { list: [
  { k: 1080748800, o: '-22.817441393', c: '-22.831268013', h: '-22.771352661', l: '-22.895792238', v: 3992231265, t: 3210624443, r: 0.43788, lc: -22.94188097, cp: '0.110612957' },
  { k: 1088611200, o: '-22.835876886', c: '-22.923445477', h: '-22.803614773', l: '-23.001796322', v: 2204741701, t: 1566158956, r: 0.19817, lc: -22.831268013, cp: '-0.092177464' },
  { k: 1096560000, o: '-22.923445477', c: '-22.766743788', h: '-22.453340408', l: '-22.923445477', v: 2855929063, t: 2563286542, r: 0.27045, lc: -22.923445477, cp: '0.156701689' },
  { k: 1104508800, o: '-22.757526041', c: '-22.582388859', h: '-22.52708238', l: '-22.835876886', v: 1952811686, t: 1803218293, r: 0.20398, lc: -22.766743788, cp: '0.184354929' },
  { k: 1774972800, o: '498.7', c: '429.8', h: '521.2', l: '411', v: 1771636742, t: 817058241569, r: 0.19436, lc: 478.7, cp: '-48.9' },
  { k: 1782835200, o: '442.6', c: '431', h: '497.8', l: '419', v: 1711121002, t: 778003655087, r: 0.18815, lc: 429.8, cp: '1.2' },
  { k: 1790784000, o: '422', c: '351.2', h: '431.2', l: '333', v: 1260339129, t: 479521100415, r: 0.13863, lc: 431, cp: '-79.8' },
] } };
datasets = core.extractKlineDatasets(realQuarterJson);
assert.strictEqual(datasets.length, 1, '真实季K样本应识别');
assert.strictEqual(datasets[0].period, '季K');
const realMatrix = core.klineToMatrix(datasets[0]);
assert.strictEqual(realMatrix[1][0], '2004-04-01');
assert.strictEqual(realMatrix[6][0], '2026-07-01');
assert.strictEqual(realMatrix[6][1], '2026/Q9');
assert.strictEqual(realMatrix[6][3], '431', '2026Q3 收盘与图表悬停一致');
assert.strictEqual(realMatrix[7][3], '351.2', '当前季收盘与现价一致');
assert.strictEqual(realMatrix[7][9], '479521100415', 't 是成交额');
assert(Math.abs(parseFloat(realMatrix[7][10]) - 13.863) < 1e-9, 'r 小数转换手率%');

// 真实样本：分时 get-quote-minute 节选（price 毫单位，cc_price 实际价，ratio 为 %）
const realMinuteJson = { code: 0, data: { list: [
  { time: 1797211800, price: 354000, cc_price: 354, volume: 817300, turnover: 289324200, ratio: '1.96', change_price: 6.8 },
  { time: 1797211860, price: 353800, cc_price: 353.8, volume: 500000, turnover: 176900000, ratio: '1.90', change_price: 6.6 },
  { time: 1797211920, price: 353600, cc_price: 353.6, volume: 400000, turnover: 141440000, ratio: '1.84', change_price: 6.4 },
  { time: 1797235200, price: 351200, cc_price: 351.2, volume: 1463600, turnover: 514109900, ratio: '1.15', change_price: 4 },
] } };
datasets = core.extractKlineDatasets(realMinuteJson);
assert.strictEqual(datasets.length, 1, '真实分时样本应识别');
assert.strictEqual(datasets[0].period, '分时');
assert.strictEqual(datasets[0].kind, 'minute');
const minuteMatrix = core.klineToMatrix(datasets[0]);
assert.deepStrictEqual(minuteMatrix[0], ['时间', '价格', '涨跌额', '涨跌幅%', '成交量', '成交额']);
assert.strictEqual(minuteMatrix[1][1], '354');
assert.strictEqual(minuteMatrix[4][1], '351.2');
assert(minuteMatrix[1][0].endsWith('09:30'), '分时时间带时分: ' + minuteMatrix[1][0]);
console.log('K线识别: OK');

// 三表合并底表：结构化 financial 数据 -> 宽表（期间正序、字段带报表前缀）
const fakeFinancial = {
  financialColumns: [
    { label: '2026/Q9', currencyInfo: 'CNY', values: { '1': { value: '1825.08亿' }, '2': { value: '19.70' } } },
    { label: '2025/FY', currencyInfo: 'CNY', values: { '1': { value: '2000亿' } } },
  ],
  fieldDefinitions: [
    { id: '1', name: '净利润' },
    { id: '2', name: '基本每股收益' },
    { id: '3', name: '无数据字段' },
  ],
};
const isMatrix = core.financialStateToMatrix(fakeFinancial);
assert.strictEqual(isMatrix.length, 3, '无数据字段应过滤');
assert.deepStrictEqual(isMatrix[1], ['净利润', '亿CNY', '1825.08', '2000']);
const cfMatrix = [['指标', '单位', '2026/Q9', '2025/FY'],
  ['经营活动现金流量净额', '亿CNY', '1567.13', '3000']];
const merged = core.mergeStatementMatrices([
  { name: '利润表', matrix: isMatrix },
  { name: '现金流量表', matrix: cfMatrix },
]);
assert.deepStrictEqual(merged[0],
  ['期间', '利润表-净利润（亿CNY）', '利润表-基本每股收益', '现金流量表-经营活动现金流量净额（亿CNY）']);
assert.strictEqual(merged[1][0], '2025/FY', '合并底表期间正序');
assert.strictEqual(merged[2][0], '2026/Q9');
assert.strictEqual(merged[2][1], '1825.08');
assert.strictEqual(merged[1][2], '', '缺失期为空');
const extracted = core.extractInitialState(
  '<script>window.__INITIAL_STATE__={"a":{"b":"}not end"},"financial":{"x":1}};</script>');
assert.strictEqual(extracted.financial.x, 1, '初始状态提取应处理字符串内花括号');
const extracted2 = core.extractInitialState(
  'var x="__INITIAL_STATE__";<script>window.__INITIAL_STATE__={"stock_info":{"a":1}};</script>');
assert.strictEqual(extracted2.stock_info.a, 1, '应跳过字符串里的假标记');
console.log('三表合并: OK');

console.log('全部测试通过');
