// ==UserScript==
// @name         富途牛牛财务表格导出
// @namespace    futunn-financial-exporter
// @version      0.4.2
// @description  把富途牛牛当前页面展示的财务表格（资产负债表/利润表/现金流量表等）导出为 CSV/TSV，并捕获页面 K 线数据（季K/月K/年K等）导出 CSV；口径、报表、公司均不写死，页面显示什么导什么。
// @homepageURL  https://github.com/askofcc/futunn-financial-exporter
// @supportURL   https://github.com/askofcc/futunn-financial-exporter/issues
// @downloadURL  https://raw.githubusercontent.com/askofcc/futunn-financial-exporter/main/futunn-financial-exporter.user.js
// @updateURL    https://raw.githubusercontent.com/askofcc/futunn-financial-exporter/main/futunn-financial-exporter.user.js
// @match        *://www.futunn.com/stock/*
// @match        *://www.futu.com/stock/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  /* ================= 纯逻辑核心（可在 Node 里单测） ================= */

  // 期间表头形如 2026/Q9、2025/FY、2026/H1、2026/Q1
  var PERIOD_RE = /^\d{4}\/(FY|Q[1-9]|H[12])$/;
  // 同比片段形如 +13.19% / -4.51%
  var YOY_RE = /^[+-]\d+(?:\.\d+)?%$/;
  var MISSING = { '--': 1, '-': 1, '—': 1, '': 1 };

  function median(nums) {
    if (!nums.length) return 0;
    var s = nums.slice().sort(function (a, b) { return a - b; });
    var m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function centerX(it) { return (it.left + it.right) / 2; }
  function centerY(it) { return (it.top + it.bottom) / 2; }

  // 在叶子文本元素里找期间表头：同排、数量最多的一组期间文本
  function findPeriodHeader(leaves) {
    var cands = leaves.filter(function (it) { return PERIOD_RE.test(it.text); });
    if (cands.length < 2) return null;
    // 按中心 Y 聚类
    var clusters = [];
    cands.slice().sort(function (a, b) { return centerY(a) - centerY(b); }).forEach(function (it) {
      var cy = centerY(it);
      var hit = null;
      for (var i = 0; i < clusters.length; i++) {
        if (Math.abs(clusters[i].cy - cy) <= 8) { hit = clusters[i]; break; }
      }
      if (hit) {
        hit.items.push(it);
        hit.cy = hit.items.reduce(function (s, x) { return s + centerY(x); }, 0) / hit.items.length;
      } else {
        clusters.push({ cy: cy, items: [it] });
      }
    });
    // 评分：期间个数为主，左侧同排有「币种」加分（主财务表的特征）
    var currencyLeaves = leaves.filter(function (it) { return it.text.indexOf('币种') >= 0; });
    var best = null;
    clusters.forEach(function (cl) {
      // 同一 x 附近的重复期间去重（粘性列等可能重复渲染）
      var items = cl.items.slice().sort(function (a, b) { return centerX(a) - centerX(b); });
      var dedup = [];
      items.forEach(function (it) {
        var last = dedup[dedup.length - 1];
        if (last && Math.abs(centerX(last) - centerX(it)) < 10) return;
        dedup.push(it);
      });
      var score = dedup.length * 10;
      var firstX = centerX(dedup[0]);
      currencyLeaves.forEach(function (c) {
        if (Math.abs(centerY(c) - cl.cy) <= 12 && centerX(c) < firstX) score += 5;
      });
      if (!best || score > best.score) best = { score: score, cy: cl.cy, items: dedup };
    });
    if (!best || best.items.length < 2) return null;
    var periods = best.items.map(function (it) { return it.text; });
    var centers = best.items.map(centerX);
    var diffs = [];
    for (var i = 1; i < centers.length; i++) diffs.push(centers[i] - centers[i - 1]);
    var spacing = median(diffs) || 120;
    // 表格左边缘：优先用同排「币种」元素的左边缘，否则按指标列宽估算
    var tableLeft = null;
    currencyLeaves.forEach(function (c) {
      if (Math.abs(centerY(c) - best.cy) <= 12 && centerX(c) < centers[0]) {
        if (tableLeft === null || c.left < tableLeft) tableLeft = c.left;
      }
    });
    if (tableLeft === null) tableLeft = best.items[0].left - 340;
    return {
      periods: periods,
      centers: centers,
      spacing: spacing,
      headerCy: best.cy,
      headerBottom: Math.max.apply(null, best.items.map(function (it) { return it.bottom; })),
      firstDataBoundary: centers[0] - spacing / 2,
      lastDataBoundary: centers[centers.length - 1] + spacing / 2,
      tableLeft: tableLeft
    };
  }

  // 一个数据格内的文本片段 -> { yoy, value }
  // 显示同比时每格两个片段：同比在前、数值在后；缺失为 --
  function parseCellTokens(tokens) {
    // 数值与单位、百分比与 % 可能被拆成两个片段，先合并
    var texts = [];
    tokens.forEach(function (t) {
      if (/^(%|万亿|亿|千万|百万|万|千|元|倍)$/.test(t.text) && texts.length) {
        texts[texts.length - 1] += t.text;
      } else {
        texts.push(t.text);
      }
    });
    if (!texts.length) return { yoy: '', value: '' };
    if (texts.length >= 2 && (YOY_RE.test(texts[0]) || texts[0] === '--')) {
      return { yoy: texts[0], value: texts.slice(1).join(' ') };
    }
    return { yoy: '', value: texts.join(' ') };
  }

  // 以指标列的叶子元素为行锚点，把数据区叶子按列归位
  // 这样无论同比与数值是左右排还是上下排，都能归到同一行
  function buildGrid(leaves, header) {
    var below = leaves.filter(function (it) { return centerY(it) > header.headerCy + 8; });
    var labelCands = below.filter(function (it) {
      return centerX(it) < header.firstDataBoundary &&
        it.left >= header.tableLeft - 12 &&
        !PERIOD_RE.test(it.text);
    }).sort(function (a, b) { return centerY(a) - centerY(b); });
    var dataLeaves = below.filter(function (it) {
      var cx = centerX(it);
      return cx >= header.firstDataBoundary && cx <= header.lastDataBoundary;
    });
    if (!labelCands.length) return null;

    // 合并同一指标名被拆成的多个片段（纵向相距很近的标签片段）
    var labelRows = [];
    labelCands.forEach(function (it) {
      var last = labelRows[labelRows.length - 1];
      if (last && Math.abs(centerY(it) - last.cy) <= 7) {
        if (last.parts.indexOf(it.text) < 0) last.parts.push(it.text);
        last.cy = (last.cy + centerY(it)) / 2;
      } else {
        labelRows.push({ cy: centerY(it), parts: [it.text] });
      }
    });
    var gaps = [];
    for (var i = 1; i < labelRows.length; i++) gaps.push(labelRows[i].cy - labelRows[i - 1].cy);
    var rowSpacing = median(gaps.filter(function (g) { return g > 12; })) || 40;

    var rows = labelRows.map(function (lr) {
      return { label: lr.parts.join(''), cy: lr.cy, cells: header.periods.map(function () { return []; }) };
    });
    dataLeaves.forEach(function (it) {
      // 归到最近的行锚点
      var bestRow = -1, bestDy = Infinity;
      for (var r = 0; r < rows.length; r++) {
        var dy = Math.abs(centerY(it) - rows[r].cy);
        if (dy < bestDy) { bestDy = dy; bestRow = r; }
      }
      if (bestRow < 0 || bestDy > Math.max(rowSpacing * 0.62, 18)) return;
      // 归到最近的期间列
      var cx = centerX(it), bestCol = -1, bestDx = Infinity;
      for (var c = 0; c < header.centers.length; c++) {
        var dx = Math.abs(cx - header.centers[c]);
        if (dx < bestDx) { bestDx = dx; bestCol = c; }
      }
      if (bestCol < 0 || bestDx > header.spacing * 0.75) return;
      var cell = rows[bestRow].cells[bestCol];
      var dup = cell.some(function (t) {
        return t.text === it.text && Math.abs(centerX(t) - cx) < 6 && Math.abs(centerY(t) - centerY(it)) < 6;
      });
      if (!dup) cell.push(it);
    });
    rows.forEach(function (row) {
      row.cells = row.cells.map(function (tokens) {
        tokens.sort(function (a, b) {
          var dy = centerY(a) - centerY(b);
          if (Math.abs(dy) > 7) return dy; // 上下排：同比在上、数值在下
          return centerX(a) - centerX(b);  // 左右排：同比在左、数值在右
        });
        return parseCellTokens(tokens);
      });
      row.filledCols = row.cells.filter(function (c) { return c.value !== '' || c.yoy !== ''; }).length;
    });

    // 主表行：绝大多数期间列有内容（含 --）。表尾注释等不满足，会被截断
    var need = Math.max(1, Math.ceil(header.periods.length * 0.6));
    var first = -1, last = -1;
    rows.forEach(function (row, idx) {
      if (row.filledCols >= need) { if (first < 0) first = idx; last = idx; }
    });
    if (first < 0) return null;
    // 从首行起连续取行；与上一有效行纵向断开太远就停（避免吃进表下注释/页脚）
    var kept = [];
    var prevCy = null;
    for (var k = first; k <= last; k++) {
      var row = rows[k];
      if (prevCy !== null && row.cy - prevCy > rowSpacing * 2.6) break;
      if (row.filledCols >= need) {
        kept.push(row);
        prevCy = row.cy;
      } else if (prevCy !== null && row.cy - prevCy <= rowSpacing * 1.6) {
        // 表内分组标题行（无数据）：保留为空行，保持结构
        kept.push(row);
        prevCy = row.cy;
      }
    }
    if (!kept.length) return null;
    return { periods: header.periods, rows: kept, rowSpacing: rowSpacing };
  }

  /* ---- 数值清洗 ---- */

  var MAGNITUDE = { '万亿': 10000, '亿': 1, '千万': 0.1, '百万': 0.01, '万': 0.0001, '千': 0.00001 };

  function formatNumber(n) {
    if (!isFinite(n)) return '';
    var r = Math.round(n * 1e6) / 1e6;
    var s = String(r);
    return s;
  }

  // 原始显示值 -> { value: 纯数字或原文, unit }
  // 金额量级统一换算到「亿」（万亿×10000、万÷10000），单位列标注亿+币种
  function cleanValue(raw, currency) {
    var s = String(raw == null ? '' : raw).trim().replace(/,/g, '').replace(/\s+/g, '');
    if (MISSING[s]) return { value: '', unit: '' };
    var m = s.match(/^([+-]?\d+(?:\.\d+)?)(.*)$/);
    if (!m) return { value: String(raw).trim(), unit: '' }; // 日期、会计准则等原文保留
    var num = parseFloat(m[1]);
    var suffix = m[2] || '';
    // 后缀含数字或斜杠的是日期等文本（如 2026/09/30），不是数值+单位
    if (/[\d/]/.test(suffix)) return { value: String(raw).trim(), unit: '' };
    var magKey = null;
    Object.keys(MAGNITUDE).forEach(function (k) {
      if (suffix === k || suffix === k + '元') magKey = k;
    });
    if (magKey) {
      return { value: formatNumber(num * MAGNITUDE[magKey]), unit: '亿' + (currency || '') };
    }
    if (suffix === '%') return { value: formatNumber(num), unit: '%' };
    if (suffix === '') return { value: formatNumber(num), unit: '' };
    return { value: formatNumber(num), unit: suffix };
  }

  function cleanYoY(raw) {
    var s = String(raw || '').trim();
    if (MISSING[s]) return '';
    var m = s.match(/^([+-]?\d+(?:\.\d+)?)%$/);
    return m ? formatNumber(parseFloat(m[1])) : '';
  }

  // 网格 -> 二维表（首行表头：指标 | 单位 | 各期间）
  function buildMatrix(grid, opts) {
    opts = opts || {};
    var matrix = [['指标', '单位'].concat(grid.periods)];
    grid.rows.forEach(function (row) {
      var cleaned = row.cells.map(function (c) { return cleanValue(c.value, opts.currency); });
      var units = {};
      cleaned.forEach(function (c) { if (c.unit) units[c.unit] = 1; });
      var unitList = Object.keys(units);
      var unit = unitList.length === 1 ? unitList[0] : (unitList.length > 1 ? '混合' : '');
      var values = cleaned.map(function (c, idx) {
        if (unit === '混合' && c.unit && c.value !== '') {
          // 一行内单位不一致且无法统一时，保留原始显示，避免数值失真
          return String(row.cells[idx].value).replace(/,/g, '');
        }
        return c.value;
      });
      matrix.push([row.label, unit].concat(values));
      if (opts.includeYoY) {
        var yoys = row.cells.map(function (c) { return cleanYoY(c.yoy); });
        if (yoys.some(function (y) { return y !== ''; })) {
          matrix.push([row.label + '（同比）', '%'].concat(yoys));
        }
      }
    });
    return matrix;
  }

  // 期间排序键：2026/Q1 < 2026/H1 < 2026/Q9 < 2026/FY；日期类标签按字符串
  function periodKey(p) {
    var m = String(p).match(/(\d{4})\s*[/\-]\s*(Q1|H1|Q9|Q3|FY|TTM)/i);
    if (m) {
      var rank = { Q1: 1, H1: 2, Q9: 3, Q3: 3, FY: 4, TTM: 5 }[m[2].toUpperCase()];
      return parseInt(m[1], 10) * 10 + rank;
    }
    var d = String(p).match(/(\d{4})[-\/](\d{1,2})/);
    if (d) return parseInt(d[1], 10) * 100 + parseInt(d[2], 10);
    return null;
  }

  // 转置：期间做行、指标做列（单位并入列名）
  // chronological=true 时期间按从旧到新排（飞书图表横轴按表内顺序画）
  function transposeMatrix(matrix, chronological) {
    var periods = matrix[0].slice(2);
    var names = [];
    var seen = {};
    for (var r = 1; r < matrix.length; r++) {
      var name = matrix[r][0] + (matrix[r][1] ? '（' + matrix[r][1] + '）' : '');
      if (seen[name]) { seen[name]++; name = name + '#' + seen[name]; }
      else seen[name] = 1;
      names.push(name);
    }
    var order = periods.map(function (p, ci) { return ci; });
    if (chronological && periods.length > 1) {
      var k0 = periodKey(periods[0]);
      var k1 = periodKey(periods[periods.length - 1]);
      if (k0 != null && k1 != null && k0 > k1) order.reverse();
    }
    var out = [['期间'].concat(names)];
    order.forEach(function (ci) {
      var p = periods[ci];
      var row = [p];
      for (var r = 1; r < matrix.length; r++) row.push(matrix[r][ci + 2] == null ? '' : matrix[r][ci + 2]);
      out.push(row);
    });
    return out;
  }

  function csvEscape(v) {
    var s = String(v == null ? '' : v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function toCSV(matrix) {
    return '\ufeff' + matrix.map(function (row) { return row.map(csvEscape).join(','); }).join('\r\n') + '\r\n';
  }
  function toTSV(matrix) {
    return matrix.map(function (row) {
      return row.map(function (v) { return String(v == null ? '' : v).replace(/[\t\r\n]+/g, ' '); }).join('\t');
    }).join('\n');
  }

  function sanitizeFilename(s) {
    return String(s || '').replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, '').slice(0, 80);
  }

  /* ---- K 线数据识别（从页面数据请求响应里通用提取，不写死接口） ---- */

  function toNum(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'string') {
      var s = v.trim().replace(/,/g, '').replace(/%$/, '');
      if (!/^[+-]?\d+(?:\.\d+)?$/.test(s)) return null;
      return parseFloat(s);
    }
    return null;
  }

  // 时间值 -> 毫秒时间戳。支持秒/毫秒时间戳、YYYYMMDD、YYYY-MM-DD、YYYY/MM/DD HH:mm
  // 只接受 1980-2100 年的合理时间，避免把成交额等大数字误当时间戳
  function plausibleTime(ms) {
    if (ms === null || !isFinite(ms)) return null;
    var y = new Date(ms).getFullYear();
    return y >= 1980 && y <= 2100 ? ms : null;
  }
  function parseTimeValueRaw(v) {
    if (typeof v === 'number' && isFinite(v)) {
      if (v >= 10000000 && v <= 99999999) { // YYYYMMDD
        var y = Math.floor(v / 10000), mo = Math.floor(v / 100) % 100, d = v % 100;
        if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return new Date(y, mo - 1, d).getTime();
        return null;
      }
      if (v >= 1e12 && v < 1e14) return v;          // 毫秒
      if (v >= 1e9 && v < 1e11) return v * 1000;    // 秒
      return null;
    }
    if (typeof v === 'string') {
      var m = v.trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
      if (m) {
        return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime();
      }
      var n = toNum(v);
      return n === null ? null : parseTimeValueRaw(n);
    }
    return null;
  }
  function parseTimeValue(v) {
    return plausibleTime(parseTimeValueRaw(v));
  }

  var KLINE_FIELDS = {
    time: ['time', 'timestamp', 'date', 'trade_date', 'kline_time', 'time_key', 'datetime', 'trade_time', 'k'],
    open: ['open', 'open_price', 'opening_price', 'o'],
    close: ['close', 'close_price', 'closing_price', 'c'],
    high: ['high', 'high_price', 'highest_price', 'h'],
    low: ['low', 'low_price', 'lowest_price', 'l'],
    volume: ['volume', 'vol', 'trade_volume', 'turnover_volume', 'v'],
    amount: ['amount', 'turnover', 'turnover_amount', 'trade_amount', 'money', 't'],
    turnoverRate: ['turnover_rate', 'turnover_ratio', 'turn_rate', 'r'],
    change: ['cp', 'change_price', 'change_amount'],
    lastClose: ['lc', 'last_close', 'prev_close', 'pre_close']
  };

  function pickField(obj, aliases) {
    var keys = Object.keys(obj);
    for (var i = 0; i < aliases.length; i++) {
      for (var j = 0; j < keys.length; j++) {
        if (keys[j].toLowerCase() === aliases[i]) return obj[keys[j]];
      }
    }
    return undefined;
  }

  function pickFieldWithAlias(obj, aliases) {
    var keys = Object.keys(obj);
    for (var i = 0; i < aliases.length; i++) {
      for (var j = 0; j < keys.length; j++) {
        if (keys[j].toLowerCase() === aliases[i]) return { value: obj[keys[j]], alias: aliases[i] };
      }
    }
    return { value: undefined, alias: null };
  }

  function normalizeCandleObject(obj, fallbackTime) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    var time = parseTimeValue(pickField(obj, KLINE_FIELDS.time));
    if (time === null && fallbackTime != null) time = fallbackTime;
    var open = toNum(pickField(obj, KLINE_FIELDS.open));
    var close = toNum(pickField(obj, KLINE_FIELDS.close));
    if (time === null || open === null || close === null) return null;
    var high = toNum(pickField(obj, KLINE_FIELDS.high));
    var low = toNum(pickField(obj, KLINE_FIELDS.low));
    var ratePick = pickFieldWithAlias(obj, KLINE_FIELDS.turnoverRate);
    var rate = toNum(ratePick.value);
    if (rate !== null && ratePick.alias === 'r') rate = rate * 100; // 富途 r 是小数，导出为 %
    var change = toNum(pickField(obj, KLINE_FIELDS.change));
    var lastClose = toNum(pickField(obj, KLINE_FIELDS.lastClose));
    var changePct = null;
    if (lastClose) changePct = (close - lastClose) / Math.abs(lastClose) * 100;
    else if (change !== null && close - change !== 0) changePct = change / Math.abs(close - change) * 100;
    return {
      time: time, open: open, close: close,
      high: high === null ? Math.max(open, close) : high,
      low: low === null ? Math.min(open, close) : low,
      change: change, changePct: changePct,
      volume: toNum(pickField(obj, KLINE_FIELDS.volume)),
      amount: toNum(pickField(obj, KLINE_FIELDS.amount)),
      turnoverRate: rate
    };
  }

  // 数组元组形态：[时间, 价格×4, 量, 额, ...] 或 [价格×4, 量, 额, 时间]，价格顺序按高/低约束推断
  function normalizeCandleTuples(arr) {
    var tuples = arr.filter(function (r) { return Array.isArray(r) && r.length >= 5; });
    if (tuples.length < 4 || tuples.length < arr.length * 0.8) return null;
    var timeFirst = tuples.filter(function (r) { return parseTimeValue(r[0]) !== null; }).length;
    var timeLast = tuples.filter(function (r) { return parseTimeValue(r[r.length - 1]) !== null; }).length;
    var base; // 价格字段起始下标
    if (timeFirst >= tuples.length * 0.8) base = 1;
    else if (timeLast >= tuples.length * 0.8) base = 0;
    else return null;
    var rows = tuples.filter(function (r) {
      return [0, 1, 2, 3].every(function (i) { return toNum(r[base + i]) !== null; });
    });
    if (rows.length < 4 || rows.length < arr.length * 0.8) return null;
    var orders = [
      { open: 0, close: 1, high: 2, low: 3 }, // 富途常见顺序
      { open: 0, high: 1, low: 2, close: 3 },
      { open: 0, high: 1, close: 2, low: 3 }
    ];
    var best = null;
    orders.forEach(function (ord) {
      var ok = 0;
      rows.forEach(function (r) {
        var o = toNum(r[base + ord.open]), c = toNum(r[base + ord.close]);
        var h = toNum(r[base + ord.high]), l = toNum(r[base + ord.low]);
        if (h >= Math.max(o, c) - 1e-9 && l <= Math.min(o, c) + 1e-9 && h >= l) ok++;
      });
      if (!best || ok > best.ok) best = { ord: ord, ok: ok };
    });
    if (!best || best.ok < rows.length * 0.8) return null;
    var ord = best.ord;
    return rows.map(function (r) {
      var volIdx = base + 4, amtIdx = base + 5, rateIdx = base + 6;
      var timeIdx = base === 1 ? 0 : r.length - 1;
      return {
        time: parseTimeValue(r[timeIdx]),
        open: toNum(r[base + ord.open]), close: toNum(r[base + ord.close]),
        high: toNum(r[base + ord.high]), low: toNum(r[base + ord.low]),
        volume: volIdx < r.length && volIdx !== timeIdx ? toNum(r[volIdx]) : null,
        amount: amtIdx < r.length && amtIdx !== timeIdx ? toNum(r[amtIdx]) : null,
        turnoverRate: rateIdx < r.length && rateIdx !== timeIdx ? toNum(r[rateIdx]) : null
      };
    });
  }

  // 平行数组形态：{times:[...], opens:[...], closes:[...]}
  function normalizeParallelArrays(obj) {
    var cols = {};
    Object.keys(KLINE_FIELDS).forEach(function (name) {
      var v = pickField(obj, KLINE_FIELDS[name].concat([name + 's']));
      if (Array.isArray(v)) cols[name] = v;
    });
    if (!cols.time || !cols.open || !cols.close) return null;
    var n = cols.time.length;
    if (n < 4 || cols.open.length !== n || cols.close.length !== n) return null;
    var candles = [];
    for (var i = 0; i < n; i++) {
      var time = parseTimeValue(cols.time[i]);
      var open = toNum(cols.open[i]), close = toNum(cols.close[i]);
      if (time === null || open === null || close === null) return null;
      candles.push({
        time: time, open: open, close: close,
        high: cols.high ? toNum(cols.high[i]) : Math.max(open, close),
        low: cols.low ? toNum(cols.low[i]) : Math.min(open, close),
        volume: cols.volume ? toNum(cols.volume[i]) : null,
        amount: cols.amount ? toNum(cols.amount[i]) : null,
        turnoverRate: cols.turnoverRate ? toNum(cols.turnoverRate[i]) : null
      });
    }
    return candles;
  }

  function inferKlinePeriod(candles) {
    if (candles.length < 2) return 'K线';
    var diffs = [];
    for (var i = 1; i < candles.length; i++) diffs.push((candles[i].time - candles[i - 1].time) / 86400000);
    var d = median(diffs.filter(function (x) { return x > 0; }));
    if (d < 0.9) return '分时';
    if (d < 2) return '日K';
    if (d >= 5 && d <= 9) return '周K';
    if (d >= 25 && d <= 35) return '月K';
    if (d >= 80 && d <= 100) return '季K';
    if (d >= 350 && d <= 380) return '年K';
    return 'K线';
  }

  function finalizeCandles(candles, sampleKeys) {
    if (!candles || candles.length < 4) return null;
    // 原始顺序里时间应基本单调（升序或降序）；成交额等字段误当时间时顺序是乱的，拒绝
    var asc = 0, desc = 0, pairs = 0;
    for (var i = 1; i < candles.length; i++) {
      if (candles[i].time > candles[i - 1].time) asc++;
      else if (candles[i].time < candles[i - 1].time) desc++;
      pairs++;
    }
    if (pairs && Math.max(asc, desc) < pairs * 0.9) return null;
    var byTime = {};
    candles.forEach(function (c) { byTime[c.time] = c; });
    var sorted = Object.keys(byTime).map(function (k) { return byTime[k]; })
      .sort(function (a, b) { return a.time - b.time; });
    if (sorted.length < 4) return null;
    var dayMs = 86400000;
    var first = sorted[0].time, last = sorted[sorted.length - 1].time;
    if (last - first > 70 * 365.25 * dayMs) return null;      // 跨度不合理
    if (last > Date.now() + 370 * dayMs) return null;          // 未来时间不合理
    var diffs = [];
    for (var j = 1; j < sorted.length; j++) diffs.push((sorted[j].time - sorted[j - 1].time) / dayMs);
    var spacing = median(diffs.filter(function (x) { return x > 0; }));
    if (!spacing || spacing > 400) return null;                // 间隔不像 K 线周期
    return { period: inferKlinePeriod(sorted), kind: 'kline', candles: sorted, sampleKeys: sampleKeys || null };
  }

  function normalizeMinuteObject(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    var time = parseTimeValue(pickField(obj, ['time', 'timestamp', 'datetime']));
    var price = toNum(pickField(obj, ['cc_price', 'price_nominal']));
    if (price === null) {
      var raw = toNum(pickField(obj, ['price']));
      if (raw !== null) price = raw / 1000; // 富途分时 price 是毫单位
    }
    if (time === null || price === null) return null;
    // 必须带量/额字段，避免把普通报价列表误认成分时
    var volume = toNum(pickField(obj, ['volume', 'vol', 'v']));
    var amount = toNum(pickField(obj, ['turnover', 'amount', 't']));
    if (volume === null && amount === null) return null;
    return {
      time: time, price: price,
      change: toNum(pickField(obj, ['change_price', 'cp', 'change_amount'])),
      changePct: toNum(pickField(obj, ['ratio', 'change_ratio', 'change_pct'])),
      volume: volume, amount: amount
    };
  }

  function finalizeMinute(rows, sampleKeys) {
    if (!rows || rows.length < 4) return null;
    var asc = 0, desc = 0, pairs = 0;
    for (var i = 1; i < rows.length; i++) {
      if (rows[i].time > rows[i - 1].time) asc++;
      else if (rows[i].time < rows[i - 1].time) desc++;
      pairs++;
    }
    if (pairs && Math.max(asc, desc) < pairs * 0.9) return null;
    var sorted = rows.slice().sort(function (a, b) { return a.time - b.time; });
    var spanDays = (sorted[sorted.length - 1].time - sorted[0].time) / 86400000;
    if (spanDays > 10) return null;
    var diffs = [];
    for (var j = 1; j < sorted.length; j++) diffs.push((sorted[j].time - sorted[j - 1].time) / 60000);
    var spacingMin = median(diffs.filter(function (x) { return x > 0; }));
    if (!spacingMin || spacingMin > 30) return null;
    return {
      period: spanDays > 1 ? '5日' : '分时', kind: 'minute',
      candles: sorted, sampleKeys: sampleKeys || null
    };
  }

  // 递归扫描任意 JSON，找出其中的 K 线数据集
  function extractKlineDatasets(json) {
    var found = [];
    var budget = { nodes: 30000 };
    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 7 || budget.nodes-- <= 0) return;
      if (Array.isArray(node)) {
        if (node.length >= 4) {
          var sample = node.slice(0, 8).map(function (item) { return normalizeCandleObject(item); });
          var okCount = sample.filter(Boolean).length;
          if (okCount >= Math.min(4, sample.length) && okCount >= sample.length * 0.8) {
            var keys = node[0] && typeof node[0] === 'object' ? Object.keys(node[0]) : null;
            var ds = finalizeCandles(
              node.map(function (item) { return normalizeCandleObject(item); }).filter(Boolean), keys);
            if (ds) { found.push(ds); return; }
          }
          var tuples = normalizeCandleTuples(node);
          if (tuples) {
            var ds2 = finalizeCandles(tuples, ['<tuple len=' + (node[0] ? node[0].length : '?') + '>']);
            if (ds2) { found.push(ds2); return; }
          }
          var minuteSample = node.slice(0, 8).map(function (item) { return normalizeMinuteObject(item); });
          var minuteOk = minuteSample.filter(Boolean).length;
          if (minuteOk >= Math.min(4, minuteSample.length) && minuteOk >= minuteSample.length * 0.8) {
            var mkeys = node[0] && typeof node[0] === 'object' ? Object.keys(node[0]) : null;
            var dsM = finalizeMinute(
              node.map(function (item) { return normalizeMinuteObject(item); }).filter(Boolean), mkeys);
            if (dsM) { found.push(dsM); return; }
          }
        }
        node.forEach(function (item) { walk(item, depth + 1); });
        return;
      }
      var parallel = normalizeParallelArrays(node);
      if (parallel) {
        var ds3 = finalizeCandles(parallel, Object.keys(node));
        if (ds3) { found.push(ds3); return; }
      }
      // 时间数组与 K 线对象数组并列的形态：{times:[...], list:[{o,c,h,l,v,t}, ...]}
      var dateArrays = [], candleArrays = [];
      Object.keys(node).forEach(function (k) {
        var v = node[k];
        if (!Array.isArray(v) || v.length < 4) return;
        var timeOk = v.slice(0, 8).filter(function (x) { return parseTimeValue(x) !== null; }).length;
        if (timeOk >= Math.min(4, v.length) && timeOk >= v.slice(0, 8).length * 0.8) dateArrays.push(v);
        var candleOk = v.slice(0, 8).filter(function (item) {
          return normalizeCandleObject(item, 1) !== null;
        }).length;
        if (candleOk >= Math.min(4, v.length) && candleOk >= v.slice(0, 8).length * 0.8) candleArrays.push(v);
      });
      for (var a = 0; a < dateArrays.length; a++) {
        for (var b = 0; b < candleArrays.length; b++) {
          if (dateArrays[a].length !== candleArrays[b].length) continue;
          var zipped = candleArrays[b].map(function (item, idx) {
            return normalizeCandleObject(item, parseTimeValue(dateArrays[a][idx]));
          }).filter(Boolean);
          var ds4 = finalizeCandles(zipped, Object.keys(node));
          if (ds4) { found.push(ds4); return; }
        }
      }
      Object.keys(node).forEach(function (k) { walk(node[k], depth + 1); });
    }
    walk(json, 0);
    return found;
  }

  // 季度起始时间 -> 财报期间名（与财务表期间列对齐：Q1/H1/Q9/FY 为累计口径命名）
  function fiscalPeriodLabel(timeMs) {
    var d = new Date(timeMs);
    var m = d.getMonth() + 1;
    var suffix = m <= 3 ? 'Q1' : m <= 6 ? 'H1' : m <= 9 ? 'Q9' : 'FY';
    return d.getFullYear() + '/' + suffix;
  }

  function formatCandleTime(timeMs, period) {
    var d = new Date(timeMs);
    var base = d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
    if (period === '分时' || period === '5日') {
      base += ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }
    return base;
  }

  function klineToMatrix(dataset) {
    if (dataset.kind === 'minute') {
      var mMatrix = [['时间', '价格', '涨跌额', '涨跌幅%', '成交量', '成交额']];
      dataset.candles.forEach(function (c) {
        mMatrix.push([
          formatCandleTime(c.time, dataset.period),
          formatNumber(c.price),
          c.change == null ? '' : formatNumber(c.change),
          c.changePct == null ? '' : formatNumber(c.changePct),
          c.volume == null ? '' : formatNumber(c.volume),
          c.amount == null ? '' : formatNumber(c.amount)
        ]);
      });
      return mMatrix;
    }
    var withFiscal = dataset.period === '季K' || dataset.period === '年K';
    var header = ['时间'];
    if (withFiscal) header.push('财报期间');
    header = header.concat(['开盘价', '收盘价', '最高价', '最低价', '涨跌额', '涨跌幅%', '成交量', '成交额', '换手率%']);
    var matrix = [header];
    dataset.candles.forEach(function (c) {
      var row = [formatCandleTime(c.time, dataset.period)];
      if (withFiscal) row.push(dataset.period === '年K' ? new Date(c.time).getFullYear() + '/FY' : fiscalPeriodLabel(c.time));
      row.push(
        formatNumber(c.open), formatNumber(c.close),
        formatNumber(c.high), formatNumber(c.low),
        c.change == null ? '' : formatNumber(c.change),
        c.changePct == null ? '' : formatNumber(c.changePct),
        c.volume == null ? '' : formatNumber(c.volume),
        c.amount == null ? '' : formatNumber(c.amount),
        c.turnoverRate == null ? '' : formatNumber(c.turnoverRate)
      );
      matrix.push(row);
    });
    return matrix;
  }

  /* ---- 三表合并底表：从页面服务端渲染的结构化数据拼宽表 ---- */

  // financial: __INITIAL_STATE__.financial（financialColumns + fieldDefinitions）
  // 输出与 buildMatrix 相同形态：[指标, 单位, 各期间...]
  function financialStateToMatrix(financial) {
    if (!financial || !financial.financialColumns || !financial.fieldDefinitions) return null;
    var cols = financial.financialColumns;
    var periods = cols.map(function (c) { return c.label; });
    var currency = cols.length ? cols[0].currencyInfo : '';
    var present = {};
    cols.forEach(function (c) {
      Object.keys(c.values || {}).forEach(function (id) { present[id] = 1; });
    });
    var matrix = [['指标', '单位'].concat(periods)];
    financial.fieldDefinitions.forEach(function (def) {
      if (!present[def.id]) return;
      var cells = cols.map(function (c) {
        var v = (c.values || {})[def.id];
        return v ? v.value : '--';
      });
      var cleaned = cells.map(function (v) { return cleanValue(v, currency); });
      var units = {};
      cleaned.forEach(function (c) { if (c.unit) units[c.unit] = 1; });
      var unitList = Object.keys(units);
      var unit = unitList.length === 1 ? unitList[0] : (unitList.length > 1 ? '混合' : '');
      var values = cleaned.map(function (c, idx) {
        if (unit === '混合' && c.unit && c.value !== '') return String(cells[idx]).replace(/,/g, '');
        return c.value;
      });
      var name = def.name || ('未命名' + def.id);
      matrix.push([name, unit].concat(values));
    });
    return matrix;
  }

  // statements: [{name:'利润表', matrix}, ...] -> 宽表：期间做行（正序）、字段带报表前缀做列
  function mergeStatementMatrices(statements) {
    var periodSet = {};
    statements.forEach(function (st) {
      st.matrix[0].slice(2).forEach(function (p) { periodSet[p] = 1; });
    });
    var periods = Object.keys(periodSet).sort(function (a, b) {
      var ka = periodKey(a), kb = periodKey(b);
      if (ka != null && kb != null) return ka - kb;
      return String(a) < String(b) ? -1 : 1;
    });
    var header = ['期间'];
    var columns = []; // {valuesByPeriod}
    statements.forEach(function (st) {
      var stPeriods = st.matrix[0].slice(2);
      for (var r = 1; r < st.matrix.length; r++) {
        var row = st.matrix[r];
        header.push(st.name + '-' + row[0] + (row[1] ? '（' + row[1] + '）' : ''));
        var byPeriod = {};
        stPeriods.forEach(function (p, ci) { byPeriod[p] = row[ci + 2] == null ? '' : row[ci + 2]; });
        columns.push(byPeriod);
      }
    });
    var out = [header];
    periods.forEach(function (p) {
      out.push([p].concat(columns.map(function (c) { return c[p] == null ? '' : c[p]; })));
    });
    return out;
  }

  // 从页面 HTML 文本里提取 window.__INITIAL_STATE__ 的 JSON
  // 页面里可能多次出现该字符串，逐个尝试，取带 financial/stock_info 的那个
  function extractInitialState(html) {
    var marker = '__INITIAL_STATE__';
    var from = 0;
    while (true) {
      var i = html.indexOf(marker, from);
      if (i < 0) return null;
      var start = html.indexOf('{', i);
      if (start < 0) return null;
      var depth = 0, inStr = false, esc = false, parsed = null;
      for (var j = start; j < html.length; j++) {
        var c = html[j];
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === '"') inStr = false;
        } else {
          if (c === '"') inStr = true;
          else if (c === '{') depth++;
          else if (c === '}') {
            depth--;
            if (depth === 0) {
              try { parsed = JSON.parse(html.slice(start, j + 1)); } catch (e) { parsed = null; }
              break;
            }
          }
        }
      }
      if (parsed && (parsed.financial || parsed.stock_info)) return parsed;
      from = i + marker.length;
    }
  }

  var core = {
    PERIOD_RE: PERIOD_RE,
    findPeriodHeader: findPeriodHeader,
    buildGrid: buildGrid,
    parseCellTokens: parseCellTokens,
    cleanValue: cleanValue,
    cleanYoY: cleanYoY,
    buildMatrix: buildMatrix,
    transposeMatrix: transposeMatrix,
    periodKey: periodKey,
    financialStateToMatrix: financialStateToMatrix,
    mergeStatementMatrices: mergeStatementMatrices,
    extractInitialState: extractInitialState,
    toCSV: toCSV,
    toTSV: toTSV,
    sanitizeFilename: sanitizeFilename,
    parseTimeValue: parseTimeValue,
    extractKlineDatasets: extractKlineDatasets,
    inferKlinePeriod: inferKlinePeriod,
    fiscalPeriodLabel: fiscalPeriodLabel,
    klineToMatrix: klineToMatrix
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = core;
    return;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  window.__FUTU_EXPORTER__ = core;

  /* ================= 页面适配层 ================= */

  var PANEL_ID = 'futu-exporter-panel';

  /* ---- K 线请求捕获：挂钩 fetch/XHR，识别响应中的 K 线数据集 ---- */
  var capturedKline = {};   // period -> {period, kind, candles, urlPath}
  var currentKline = null;  // 用户当前正在看的周期（最近一次图表数据请求）
  var currentIsChart = false;
  var seenJsonUrls = [];    // 诊断用：只记路径与参数名，不记参数值

  function redactUrl(url) {
    try {
      var u = new URL(url, location.href);
      var names = [];
      u.searchParams.forEach(function (_, k) { if (names.indexOf(k) < 0) names.push(k); });
      return u.pathname + (names.length ? '?' + names.join('&') : '');
    } catch (e) {
      return String(url).split('?')[0];
    }
  }

  function ingestResponseText(url, text) {
    if (!text || text.length > 8000000) return;
    var trimmed = text.trim();
    if (trimmed[0] !== '{' && trimmed[0] !== '[') {
      var jsonp = trimmed.match(/^[A-Za-z_$][\w$]*\((.*)\)\s*;?$/s);
      if (!jsonp) return;
      trimmed = jsonp[1];
    }
    var json;
    try { json = JSON.parse(trimmed); } catch (e) { return; }
    var path = redactUrl(url);
    if (seenJsonUrls.indexOf(path) < 0 && seenJsonUrls.length < 60) seenJsonUrls.push(path);
    var datasets;
    try { datasets = extractKlineDatasets(json); } catch (e) { return; }
    var changed = false;
    // 图表接口（get-kline / get-quote-minute）的数据即用户当前所看周期，优先作为当前导出对象；
    // 其他接口里识别到的数据集只作兜底，不覆盖当前图表
    var isChartPath = /get-kline|get-quote-minute/.test(path);
    datasets.forEach(function (ds) {
      var entry = { period: ds.period, kind: ds.kind, candles: ds.candles, urlPath: path, sampleKeys: ds.sampleKeys };
      var prev = capturedKline[ds.period];
      if (!prev || ds.candles.length >= prev.candles.length) capturedKline[ds.period] = entry;
      if (isChartPath || !currentIsChart) {
        currentKline = entry;
        currentIsChart = isChartPath || currentIsChart;
        changed = true;
      }
    });
    if (changed) {
      var panel = document.getElementById(PANEL_ID);
      if (panel) refreshKlineSection(panel);
    }
  }

  var networkHooked = false;
  function hookNetwork() {
    if (networkHooked) return;
    networkHooked = true;
    if (window.fetch) {
      var origFetch = window.fetch;
      window.fetch = function () {
        var input = arguments[0];
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        var promise = origFetch.apply(this, arguments);
        promise.then(function (resp) {
          try {
            resp.clone().text().then(function (text) { ingestResponseText(url, text); }, function () {});
          } catch (e) { /* 忽略捕获失败，不影响页面 */ }
        }, function () {});
        return promise;
      };
    }
    if (window.XMLHttpRequest) {
      var origOpen = XMLHttpRequest.prototype.open;
      var origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (method, url) {
        this.__futuExporterUrl = url;
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function () {
        var xhr = this;
        xhr.addEventListener('load', function () {
          try {
            if (!xhr.responseType || xhr.responseType === 'text') {
              ingestResponseText(xhr.__futuExporterUrl || '', xhr.responseText);
            } else if (xhr.responseType === 'json' && xhr.response) {
              ingestResponseText(xhr.__futuExporterUrl || '', JSON.stringify(xhr.response));
            }
          } catch (e) { /* 忽略捕获失败，不影响页面 */ }
        });
        return origSend.apply(this, arguments);
      };
    }
  }

  function collectLeaves() {
    var panel = document.getElementById(PANEL_ID);
    var els = document.body ? document.body.querySelectorAll('*') : [];
    var leaves = [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (panel && panel.contains(el)) continue;
      // 叶子：无子元素，或子元素只有 <br>
      var leaf = true;
      for (var j = 0; j < el.children.length; j++) {
        if (el.children[j].tagName !== 'BR') { leaf = false; break; }
      }
      if (!leaf) continue;
      var text = (el.textContent || '').trim().replace(/\s+/g, ' ');
      if (!text) continue;
      var rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      var style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      leaves.push({
        text: text,
        left: rect.left + window.scrollX,
        right: rect.right + window.scrollX,
        top: rect.top + window.scrollY,
        bottom: rect.bottom + window.scrollY
      });
    }
    return leaves;
  }

  function detectCurrency(leaves) {
    for (var i = 0; i < leaves.length; i++) {
      var m = leaves[i].text.match(/币种[:：]?\s*([A-Za-z]{3}|人民币|港币|港元|美元|日元|欧元)/);
      if (m) return m[1];
    }
    // 「币种：」与币种代码是两个片段时，看同排右侧相邻片段
    for (var k = 0; k < leaves.length; k++) {
      if (leaves[k].text.indexOf('币种') < 0) continue;
      var cy = centerY(leaves[k]);
      var right = leaves.filter(function (it) {
        return Math.abs(centerY(it) - cy) <= 8 && it.left >= leaves[k].right - 2 && /^[A-Za-z]{3}$/.test(it.text);
      }).sort(function (a, b) { return a.left - b.left; });
      if (right.length) return right[0].text;
    }
    return '';
  }

  function detectMeta(leaves, header) {
    var meta = { code: '', name: '', report: '', caliber: '' };
    var h1s = document.querySelectorAll('h1');
    for (var i = 0; i < h1s.length; i++) {
      var t = (h1s[i].textContent || '').trim().replace(/\s+/g, ' ');
      var m = t.match(/^(.+?)\s*\(([0-9A-Za-z.]+)\)\s*(.+)$/);
      if (m) { meta.name = m[1]; meta.code = m[2]; meta.report = m[3]; break; }
    }
    if (!meta.code) {
      var um = location.pathname.match(/\/stock\/([^/]+)/);
      if (um) meta.code = um[1];
    }
    if (!meta.report) {
      var seg = location.pathname.split('/').pop() || '';
      meta.report = seg.replace(/^financials-?/, '') || '财务表格';
    }
    // 口径：表头上方最近的「累计季报·全部 / 年报 / TTM」之类片段
    if (header) {
      var cands = leaves.filter(function (it) {
        return centerY(it) < header.headerCy &&
          /^(累计季报|单季报|累计|单季|年报|季报|TTM|全部)(·.+)?$/.test(it.text);
      }).sort(function (a, b) { return centerY(b) - centerY(a); });
      if (cands.length) meta.caliber = cands[0].text;
    }
    return meta;
  }

  // 原生 <table> 兜底（主营构成等非期间表）
  function parseNativeTable() {
    var tables = document.querySelectorAll('table');
    var best = null;
    for (var i = 0; i < tables.length; i++) {
      var trs = tables[i].querySelectorAll('tr');
      if (trs.length < 3) continue;
      var matrix = [];
      var maxCols = 0;
      for (var r = 0; r < trs.length; r++) {
        var cells = trs[r].querySelectorAll('th,td');
        var row = [];
        for (var c = 0; c < cells.length; c++) {
          row.push((cells[c].textContent || '').trim().replace(/\s+/g, ' '));
        }
        if (row.length) { matrix.push(row); if (row.length > maxCols) maxCols = row.length; }
      }
      if (maxCols >= 3 && (!best || matrix.length > best.length)) best = matrix;
    }
    return best;
  }

  function parsePage() {
    var leaves = collectLeaves();
    var header = findPeriodHeader(leaves);
    var currency = detectCurrency(leaves);
    var meta = detectMeta(leaves, header);
    var grid = header ? buildGrid(leaves, header) : null;
    return { leaves: leaves, header: header, currency: currency, meta: meta, grid: grid };
  }

  function currentMatrix(includeYoY, transpose, chronological) {
    var parsed = parsePage();
    var matrix = null;
    var kind = '';
    if (parsed.grid) {
      matrix = buildMatrix(parsed.grid, { includeYoY: includeYoY, currency: parsed.currency });
      kind = 'financial';
    } else {
      matrix = parseNativeTable();
      kind = matrix ? 'native' : '';
    }
    if (!matrix) return { parsed: parsed, matrix: null, kind: '' };
    if (transpose && kind === 'financial') matrix = transposeMatrix(matrix, chronological);
    return { parsed: parsed, matrix: matrix, kind: kind };
  }

  function buildFilename(meta, transpose) {
    var d = new Date();
    var ymd = d.getFullYear() +
      String(d.getMonth() + 1).padStart(2, '0') +
      String(d.getDate()).padStart(2, '0');
    var parts = [meta.code, meta.name, meta.report, meta.caliber, transpose ? '转置' : '', ymd]
      .filter(Boolean).map(sanitizeFilename);
    return parts.join('-') + '.csv';
  }

  function downloadCSV(matrix, filename) {
    var blob = new Blob([toCSV(matrix)], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 3000);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy') ? resolve() : reject(new Error('copy failed'));
      } catch (e) { reject(e); }
      ta.remove();
    });
  }

  /* ================= 面板 UI ================= */

  function setStatus(panel, msg) {
    var el = panel.querySelector('[data-role="status"]');
    if (el) el.textContent = msg;
  }

  function refreshStatus(panel) {
    try {
      var parsed = parsePage();
      if (parsed.grid) {
        setStatus(panel, '已检测：' + parsed.grid.rows.length + ' 行 × ' +
          parsed.grid.periods.length + ' 期' +
          (parsed.meta.caliber ? '（' + parsed.meta.caliber + '）' : ''));
      } else if (parseNativeTable()) {
        setStatus(panel, '已检测到表格（通用模式）');
      } else {
        setStatus(panel, '未检测到财务表格');
      }
    } catch (e) {
      setStatus(panel, '检测出错：' + e.message);
    }
  }

  function refreshKlineSection(panel) {
    var statusEl = panel.querySelector('[data-role="kstatus"]');
    if (!statusEl) return;
    if (!currentKline) {
      statusEl.textContent = '尚未捕获：首屏数据未走请求，切到其他周期再切回即可捕获';
      return;
    }
    var last = currentKline.candles[currentKline.candles.length - 1];
    var lastText = '';
    if (last) {
      var lastPrice = currentKline.kind === 'minute' ? last.price : last.close;
      lastText = '，最新 ' + formatCandleTime(last.time, currentKline.period) + ' ' + formatNumber(lastPrice);
    }
    statusEl.textContent = '当前图表：' + currentKline.period + ' · ' +
      currentKline.candles.length + '根' + lastText;
  }

  function lightMeta() {
    var meta = { code: '', name: '' };
    var um = location.pathname.match(/\/stock\/([^/-]+)/);
    if (um) meta.code = um[1];
    var tm = document.title.match(/^(.+?)\s*\(([0-9A-Za-z.]+)\)/);
    if (tm) { meta.name = tm[1]; if (!meta.code) meta.code = tm[2]; }
    return meta;
  }

  function ensurePanel() {
    if (!document.body) return;
    if (document.getElementById(PANEL_ID)) return;
    var panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.style.cssText = [
      'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483647',
      'background:#fff', 'color:#222', 'border:1px solid #ddd', 'border-radius:10px',
      'box-shadow:0 4px 20px rgba(0,0,0,.15)', 'padding:10px 12px',
      'font:13px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif',
      'width:208px'
    ].join(';');
    panel.innerHTML =
      '<div style="font-weight:600;margin-bottom:2px">财务表格导出</div>' +
      '<div data-role="status" style="color:#888;font-size:12px;margin-bottom:8px">检测中…</div>' +
      '<label style="display:block;cursor:pointer"><input type="checkbox" data-role="yoy"> 包含同比（单独成行）</label>' +
      '<label style="display:block;cursor:pointer;margin-bottom:8px"><input type="checkbox" data-role="transpose"> 转置（期间做行）</label>' +
      '<div style="display:flex;gap:6px">' +
      '<button data-role="csv" style="flex:1;padding:6px 0;border:0;border-radius:6px;background:#ff6a00;color:#fff;cursor:pointer">下载 CSV</button>' +
      '<button data-role="tsv" style="flex:1;padding:6px 0;border:1px solid #ddd;border-radius:6px;background:#fff;cursor:pointer">复制 TSV</button>' +
      '</div>' +
      '<button data-role="chart-tsv" style="width:100%;margin-top:6px;padding:6px 0;border:1px solid #ff6a00;border-radius:6px;background:#fff7f0;color:#ff6a00;cursor:pointer">复制图表版 TSV（期间做行·正序）</button>' +
      '<button data-role="merge-tsv" style="width:100%;margin-top:6px;padding:6px 0;border:0;border-radius:6px;background:#222;color:#fff;cursor:pointer">复制三表合并底表 TSV</button>' +
      '<div style="border-top:1px solid #eee;margin-top:10px;padding-top:8px">' +
      '<div style="font-weight:600;margin-bottom:2px">K线导出 <span style="color:#bbb;font-weight:400;font-size:11px">v0.4.2</span></div>' +
      '<div data-role="kstatus" style="color:#888;font-size:12px;margin-bottom:6px">尚未捕获：首屏数据未走请求，切到其他周期再切回即可捕获</div>' +
      '<div style="display:flex;gap:6px">' +
      '<button data-role="kcsv" style="flex:1;padding:6px 0;border:0;border-radius:6px;background:#ff6a00;color:#fff;cursor:pointer">下载 CSV</button>' +
      '<button data-role="ktsv" style="flex:1;padding:6px 0;border:1px solid #ddd;border-radius:6px;background:#fff;cursor:pointer">复制 TSV</button>' +
      '</div></div>' +
      '<button data-role="diag" style="margin-top:6px;padding:0;border:0;background:none;color:#999;font-size:12px;cursor:pointer">复制诊断信息</button>';
    document.body.appendChild(panel);

    function opts() {
      return {
        includeYoY: panel.querySelector('[data-role="yoy"]').checked,
        transpose: panel.querySelector('[data-role="transpose"]').checked
      };
    }
    panel.querySelector('[data-role="csv"]').addEventListener('click', function () {
      var o = opts();
      var res = currentMatrix(o.includeYoY, o.transpose);
      if (!res.matrix) { setStatus(panel, '未检测到可导出的表格'); return; }
      var filename = buildFilename(res.parsed.meta, o.transpose);
      downloadCSV(res.matrix, filename);
      setStatus(panel, '已导出 ' + (res.matrix.length - 1) + ' 行：' + filename);
    });
    panel.querySelector('[data-role="tsv"]').addEventListener('click', function () {
      var o = opts();
      var res = currentMatrix(o.includeYoY, o.transpose);
      if (!res.matrix) { setStatus(panel, '未检测到可导出的表格'); return; }
      copyText(toTSV(res.matrix)).then(function () {
        setStatus(panel, '已复制 ' + (res.matrix.length - 1) + ' 行，可粘贴到飞书表格');
      }, function () {
        setStatus(panel, '复制失败，请改用下载 CSV');
      });
    });
    panel.querySelector('[data-role="chart-tsv"]').addEventListener('click', function () {
      var o = opts();
      var res = currentMatrix(o.includeYoY, true, true);
      if (!res.matrix || res.kind !== 'financial') { setStatus(panel, '未检测到可导出的财务表格'); return; }
      copyText(toTSV(res.matrix)).then(function () {
        setStatus(panel, '已复制图表版 ' + (res.matrix.length - 1) + ' 期 × ' +
          (res.matrix[0].length - 1) + ' 个指标，粘到飞书新表后按列选字段画图');
      }, function () {
        setStatus(panel, '复制失败，请勾选转置后用下载 CSV');
      });
    });

    var STATEMENTS = [
      { name: '利润表', seg: 'financials-income-statement' },
      { name: '资产负债表', seg: 'financials-balance-sheet' },
      { name: '现金流量表', seg: 'financials-cash-flow' }
    ];
    function fetchStatement(st) {
      var seg = st.seg;
      var isCurrent = location.pathname.indexOf(seg) >= 0;
      // 当前页这张表：优先页面结构化数据，其次 DOM 解析（面板已检测到的那张）
      if (isCurrent) {
        var state = window.__INITIAL_STATE__;
        if (state && state.financial) {
          var m = financialStateToMatrix(state.financial);
          if (m && m.length > 1) return Promise.resolve({ name: st.name, matrix: m, debug: 'state' });
        }
        var dom = currentMatrix(false, false);
        if (dom.matrix && dom.kind === 'financial') {
          // DOM 版含表尾元信息行（截止日期等），合并时剔除
          var rows = dom.matrix.filter(function (r, i) {
            return i === 0 || ['截止日期', '会计准则', '审计意见'].indexOf(r[0]) < 0;
          });
          return Promise.resolve({ name: st.name, matrix: rows, debug: 'dom' });
        }
      }
      var path = location.pathname.replace(/financials-[a-z-]+\/?$/, seg);
      if (path === location.pathname) path = location.pathname.replace(/\/?$/, '/' + seg);
      return fetch(path, { credentials: 'include', cache: 'no-store' })
        .then(function (r) {
          return r.text().then(function (html) { return { status: r.status, html: html }; });
        })
        .then(function (res) {
          var state = extractInitialState(res.html);
          var matrix = state && state.financial ? financialStateToMatrix(state.financial) : null;
          if (matrix && matrix.length <= 1) matrix = null;
          return {
            name: st.name, matrix: matrix,
            debug: 'http' + res.status + '/len' + res.html.length +
              '/marker' + (res.html.indexOf('__INITIAL_STATE__') >= 0 ? 1 : 0) +
              '/fin' + (state && state.financial ? 1 : 0)
          };
        })
        .catch(function (e) {
          return { name: st.name, matrix: null, debug: 'fetchError' };
        });
    }
    panel.querySelector('[data-role="merge-tsv"]').addEventListener('click', function () {
      setStatus(panel, '正在抓三张表合并…');
      Promise.all(STATEMENTS.map(fetchStatement)).then(function (statements) {
        var missing = statements.filter(function (st) { return !st.matrix; });
        if (missing.length) {
          setStatus(panel, '合并失败：' + missing.map(function (s) {
            return s.name + '(' + s.debug + ')';
          }).join('、'));
          return;
        }
        var merged = mergeStatementMatrices(statements);
        return copyText(toTSV(merged)).then(function () {
          setStatus(panel, '已复制合并底表 ' + (merged.length - 1) + ' 期 × ' +
            (merged[0].length - 1) + ' 个字段（累计季报口径），粘到飞书即可选字段画图');
        });
      }).catch(function () {
        setStatus(panel, '合并失败：抓取三张表时出错');
      });
    });
    function klineFilename(dataset) {
      var meta = lightMeta();
      var d = new Date();
      var ymd = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') +
        String(d.getDate()).padStart(2, '0');
      return [meta.code, meta.name, dataset.period, ymd].filter(Boolean)
        .map(sanitizeFilename).join('-') + '.csv';
    }
    panel.querySelector('[data-role="kcsv"]').addEventListener('click', function () {
      if (!currentKline) {
        panel.querySelector('[data-role="kstatus"]').textContent =
          '尚未捕获到图表数据：等图表加载完成后再点导出';
        return;
      }
      var filename = klineFilename(currentKline);
      downloadCSV(klineToMatrix(currentKline), filename);
      panel.querySelector('[data-role="kstatus"]').textContent =
        '已导出 ' + currentKline.candles.length + ' 根' + currentKline.period + '：' + filename;
    });
    panel.querySelector('[data-role="ktsv"]').addEventListener('click', function () {
      if (!currentKline) {
        panel.querySelector('[data-role="kstatus"]').textContent =
          '尚未捕获到图表数据：等图表加载完成后再点导出';
        return;
      }
      var dataset = currentKline;
      copyText(toTSV(klineToMatrix(dataset))).then(function () {
        panel.querySelector('[data-role="kstatus"]').textContent =
          '已复制 ' + dataset.candles.length + ' 根' + dataset.period + '，可粘贴到飞书表格';
      }, function () {
        panel.querySelector('[data-role="kstatus"]').textContent = '复制失败，请改用下载 CSV';
      });
    });
    panel.querySelector('[data-role="diag"]').addEventListener('click', function () {
      var parsed = parsePage();
      var info = {
        url: location.href,
        leaves: parsed.leaves.length,
        currency: parsed.currency,
        meta: parsed.meta,
        periods: parsed.header ? parsed.header.periods : null,
        rows: parsed.grid ? parsed.grid.rows.length : null,
        firstLabels: parsed.grid ? parsed.grid.rows.slice(0, 5).map(function (r) { return r.label; }) : null,
        firstRowCells: parsed.grid ? parsed.grid.rows[0].cells.slice(0, 3) : null,
        klineCurrent: currentKline ? { period: currentKline.period, kind: currentKline.kind, candles: currentKline.candles.length, urlPath: currentKline.urlPath } : null,
        klineCaptured: Object.keys(capturedKline).map(function (p) {
          return { period: p, candles: capturedKline[p].candles.length, urlPath: capturedKline[p].urlPath, sampleKeys: capturedKline[p].sampleKeys };
        }),
        jsonUrlPaths: seenJsonUrls
      };
      copyText(JSON.stringify(info, null, 2)).then(function () {
        setStatus(panel, '诊断信息已复制');
      });
    });
    refreshStatus(panel);
    refreshKlineSection(panel);
  }

  var refreshTimer = null;
  function scheduleRefresh() {
    ensurePanel();
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () {
      var panel = document.getElementById(PANEL_ID);
      if (panel) refreshStatus(panel);
    }, 800);
  }

  function ingestInitialState() {
    try {
      if (currentKline) return;
      var state = window.__INITIAL_STATE__;
      if (!state || typeof state !== 'object') return;
      var datasets = extractKlineDatasets(state.stock_charts_data || state);
      if (!datasets.length && state.stock_charts_data) datasets = extractKlineDatasets(state);
      datasets.forEach(function (ds) {
        var entry = { period: ds.period, kind: ds.kind, candles: ds.candles, urlPath: '(initial-state)', sampleKeys: ds.sampleKeys };
        capturedKline[ds.period] = entry;
        if (!currentKline) { currentKline = entry; currentIsChart = true; }
      });
    } catch (e) { /* 忽略，不影响页面 */ }
  }

  // document-start 先挂钩网络请求，捕获 K 线数据；面板等 DOM 就绪后再建
  hookNetwork();
  // 单页应用切换报表/口径时页面不刷新，靠 DOM 变化重新检测、面板被清掉时自动恢复。
  // 但行情页报价等区域会频繁变动，全量重新检测（遍历全部叶子元素）很贵，
  // 所以只在变动涉及财务表特征文本、面板被清掉或 URL 变化时才重新检测。
  var TABLE_HINT_RE = /\d{4}\/(FY|Q[1-9]|H[12])|币种|资产负债表|利润表|现金流量表|财务指标|累计季报|单季报|年报|TTM|实时股价|季K|月K|年K/;
  var lastUrl = location.href;
  function mutationTouchesTable(mutations) {
    for (var i = 0; i < mutations.length; i++) {
      var nodes = [];
      mutations[i].addedNodes.forEach(function (n) { nodes.push(n); });
      mutations[i].removedNodes.forEach(function (n) { nodes.push(n); });
      for (var j = 0; j < nodes.length; j++) {
        var t = nodes[j].textContent || '';
        if (t && TABLE_HINT_RE.test(t)) return true;
      }
    }
    return false;
  }
  var observer = new MutationObserver(function (mutations) {
    var panel = document.getElementById(PANEL_ID);
    if (!panel) { scheduleRefresh(); return; }
    var onlyPanel = mutations.every(function (m) { return panel.contains(m.target); });
    if (onlyPanel) return;
    if (location.href !== lastUrl) { lastUrl = location.href; scheduleRefresh(); return; }
    if (mutationTouchesTable(mutations)) scheduleRefresh();
  });
  var domInited = false;
  function initDom() {
    if (domInited || !document.body) return;
    domInited = true;
    ingestInitialState();
    ensurePanel();
    [1000, 3000, 6000].forEach(function (ms) {
      setTimeout(function () {
        ingestInitialState();
        var panel = document.getElementById(PANEL_ID);
        if (panel) refreshKlineSection(panel);
      }, ms);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
  if (document.body) initDom();
  else document.addEventListener('DOMContentLoaded', initDom);
  window.addEventListener('popstate', scheduleRefresh);
})();
