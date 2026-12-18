(function () {
  'use strict';

  var DEFAULT_TOPIC = '/msg_v_position';
  var AUX_TOPIC = '/msg_decision_path';
  var GEAR_TOPIC = '/msg_v_prep';
  var DEFAULT_FIELD = 'spd';
  var COLOR_MAIN = '#4c9aff';
  var COLOR_AUX = '#ffa657';

  var el = {
    pickBtn: document.getElementById('pickBtn'),
    fileInput: document.getElementById('fileInput'),
    dropZone: document.getElementById('dropZone'),
    urlInput: document.getElementById('urlInput'),
    urlBtn: document.getElementById('urlBtn'),
    topicSelect: document.getElementById('topicSelect'),
    fieldSelect: document.getElementById('fieldSelect'),
    resetBtn: document.getElementById('resetViewBtn'),
    exportBtn: document.getElementById('exportBtn'),
    auxToggle: document.getElementById('auxToggle'),
    auxCheckbox: document.getElementById('auxCheckbox'),
    legend: document.getElementById('legend'),
    fileInfo: document.getElementById('fileInfo'),
    status: document.getElementById('status'),
    progressBar: document.getElementById('progressBar'),
    progressInner: document.getElementById('progressInner'),
    chartTitle: document.getElementById('chartTitle'),
    stats: document.getElementById('stats'),
    tooltip: document.getElementById('tooltip'),
    gearWrap: document.getElementById('gearWrap'),
    gearBar: document.getElementById('gearBar')
  };

  var state = {
    blob: null,
    fileName: '',
    result: null,
    expected: null,   // { values: Float64Array, dists: Float64Array }
    topic: DEFAULT_TOPIC,
    field: DEFAULT_FIELD,
    showAux: true,
    busy: false
  };

  var chart = new window.BagChart(document.getElementById('chart'), el.tooltip, {
    yLabel: '速度',
    axisTitle: '时间',
    formatTick: function (t, step) { return clockOf(t, step < 1); },
    formatTime: function (t) { return clockOf(t, true); },
    formatValue: function (v) { return v.toFixed(4); },
    formatClock: function (rel) { return '相对起点 +' + rel.toFixed(3) + ' s'; },
    onViewChange: function (view) {
      gearBar.setView(view);
    }
  });

  var gearBar = new window.GearBar(el.gearBar, {
    formatTime: function (t) { return clockOf(t, true); }
  });

  function pad2(n, w) {
    var s = String(n);
    while (s.length < (w || 2)) s = '0' + s;
    return s;
  }

  // 相对 bag 起点的秒数 -> 时分秒（可带毫秒）
  function clockOf(rel, withMs) {
    if (!state.result) return '';
    var d = new Date((state.result.t0 + rel) * 1000);
    var base = pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    return withMs ? base + '.' + pad2(d.getMilliseconds(), 3) : base;
  }

  function formatSize(bytes) {
    var units = ['B', 'KB', 'MB', 'GB'];
    var v = bytes;
    var i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return v.toFixed(v >= 100 ? 0 : 1) + ' ' + units[i];
  }

  function setStatus(text, type) {
    el.status.textContent = text || '';
    el.status.className = 'status' + (type ? ' ' + type : '');
  }

  function setProgress(ratio) {
    if (ratio == null) {
      el.progressBar.classList.add('indeterminate');
      el.progressBar.style.display = 'block';
      el.progressInner.style.width = '100%';
      return;
    }
    el.progressBar.classList.remove('indeterminate');
    el.progressBar.style.display = ratio >= 1 ? 'none' : 'block';
    el.progressInner.style.width = Math.max(0, Math.min(1, ratio)) * 100 + '%';
  }

  function setBusy(busy) {
    state.busy = busy;
    el.pickBtn.disabled = busy;
    el.urlBtn.disabled = busy;
    el.topicSelect.disabled = busy;
    el.fieldSelect.disabled = busy;
    el.auxCheckbox.disabled = busy;
    el.exportBtn.disabled = busy || !state.result;
  }

  function blobSource(blob) {
    return {
      size: blob.size,
      read: function (offset, length) {
        return blob.slice(offset, offset + length).arrayBuffer().then(function (buf) {
          return new Uint8Array(buf);
        });
      }
    };
  }

  async function loadBlob(blob, name, fromUrl) {
    if (state.busy) return;
    // 本地选择/拖入的文件不占用右侧 URL 输入框，避免与文件来源混淆
    if (!fromUrl) el.urlInput.value = '';
    state.blob = blob;
    state.fileName = name || 'bag';
    state.result = null;
    state.expected = null;
    state.topic = DEFAULT_TOPIC;
    el.fileInfo.textContent = name + ' · ' + formatSize(blob.size);
    el.topicSelect.innerHTML = '';
    el.fieldSelect.innerHTML = '';
    el.stats.innerHTML = '';
    el.legend.innerHTML = '';
    el.chartTitle.textContent = '速度 - 时间';
    chart.setSeries(new Float64Array(0), []);
    el.gearWrap.style.display = 'none';
    gearBar.setData(null, null, null);
    el.exportBtn.disabled = true;
    await runParse(DEFAULT_TOPIC);
  }

  async function runParse(topic) {
    if (!state.blob) return;
    setBusy(true);
    setStatus('正在解析 ' + topic + ' …');
    setProgress(0.01);
    var started = Date.now();
    try {
      var result = await window.RosBag.parse(blobSource(state.blob), {
        topic: topic,
        auxTopic: AUX_TOPIC,
        gearTopic: GEAR_TOPIC,
        gearField: 'gear_num'
      }, function (p) {
        setProgress(p.ratio);
        if (p.phase === 'scan') {
          setStatus('正在解析 ' + topic + ' … ' + Math.round(p.ratio * 100) + '%');
        } else if (p.phase === 'index') {
          setStatus('读取 bag 索引 …');
        }
      });
      state.result = result;
      state.topic = result.topic.name;
      state.expected = computeExpected(result);
      fillSelectors(result);
      var auxInfo = state.expected
        ? ' · 期望速度来自 ' + AUX_TOPIC + '（' + result.aux.count + ' 帧轨迹）'
        : '';
      var gearInfo = result.gear && result.gear.count
        ? ' · 档位来自 ' + GEAR_TOPIC + '（gear_num=2 记为反向）'
        : '';
      setStatus('解析完成：' + result.topic.name + ' · ' + result.topic.count + ' 条消息 · 用时 ' +
        ((Date.now() - started) / 1000).toFixed(2) + ' s' + auxInfo + gearInfo, 'ok');
      el.auxToggle.style.display = state.expected ? 'inline-flex' : 'none';
      var field = result.values[DEFAULT_FIELD] ? DEFAULT_FIELD : result.fields[0];
      el.fieldSelect.value = field;
      renderField(field);
      updateGearBar(result);
      el.exportBtn.disabled = false;
      setProgress(1);
    } catch (err) {
      console.error(err);
      setStatus('解析失败：' + (err && err.message ? err.message : err), 'error');
      el.gearWrap.style.display = 'none';
      gearBar.setData(null, null, null);
      el.exportBtn.disabled = true;
      setProgress(1);
    } finally {
      setBusy(false);
    }
  }

  function updateGearBar(result) {
    var gear = result && result.gear;
    if (gear && gear.count) {
      el.gearWrap.style.display = 'block';
      gearBar.setData(gear.times, gear.values, chart.view);
      gearBar.resize();
    } else {
      el.gearWrap.style.display = 'none';
      gearBar.setData(null, null, null);
    }
  }

  function fillSelectors(result) {
    el.topicSelect.innerHTML = '';
    var withMessages = result.connections.filter(function (c) { return c.messageCount > 0; });
    withMessages.forEach(function (c) {
      var o = document.createElement('option');
      o.value = c.topic;
      o.textContent = c.topic + '  (' + c.type + ')';
      if (c.topic === result.topic.name) o.selected = true;
      el.topicSelect.appendChild(o);
    });
    el.fieldSelect.innerHTML = '';
    result.fields.forEach(function (f) {
      var o = document.createElement('option');
      o.value = f;
      o.textContent = f;
      el.fieldSelect.appendChild(o);
    });
  }

  /*
   * 期望速度：对每一帧定位 (x, y) 时刻，取时间上最近（最近的前一帧）的决策轨迹，
   * 在 way_point 中找欧氏距离最近的点，取其 speed；
   * 再结合档位符号：gear_num == 2（倒挡）时为负，其余为正。
   */
  function computeExpected(result) {
    var aux = result.aux;
    var x = result.values.x;
    var y = result.values.y;
    if (!aux || !aux.count || !x || !y) return null;
    var n = result.times.length;
    var expected = new Float64Array(n);
    var dists = new Float64Array(n);
    for (var i = 0; i < n; i++) { expected[i] = NaN; dists[i] = NaN; }

    var gear = result.gear;
    var gearTimes = gear && gear.count ? gear.times : null;
    var gearValues = gearTimes ? gear.values : null;
    var gi = -1;

    var fi = -1;
    var auxTimes = aux.times;
    var frames = aux.frames;
    for (var k = 0; k < n; k++) {
      var ti = result.times[k];
      while (fi + 1 < auxTimes.length && auxTimes[fi + 1] <= ti) fi++;
      if (gearTimes) {
        while (gi + 1 < gearTimes.length && gearTimes[gi + 1] <= ti) gi++;
      }
      if (fi < 0) continue;
      var f = frames[fi];
      var px = f.local ? 0 : x[k];
      var py = f.local ? 0 : y[k];
      var best = Infinity;
      var bj = -1;
      for (var j = 0; j < f.xs.length; j++) {
        var dx = f.xs[j] - px;
        var dy = f.ys[j] - py;
        var d2 = dx * dx + dy * dy;
        if (d2 < best) { best = d2; bj = j; }
      }
      if (bj >= 0) {
        var sign = (gi >= 0 && gearValues[gi] === 2) ? -1 : 1;
        expected[k] = sign * f.speeds[bj];
        dists[k] = Math.sqrt(best);
      }
    }
    return { values: expected, dists: dists };
  }

  function renderField(field) {
    var result = state.result;
    if (!result) return;
    var values = result.values[field];
    if (!values) return;
    state.field = field;

    var series = [{ values: values, color: COLOR_MAIN, label: field, fill: true }];
    if (state.showAux && state.expected) {
      series.push({ values: state.expected.values, color: COLOR_AUX, label: '期望速度（含档位符号）', fill: false });
    }
    chart.setSeries(result.times, series, { timeMode: result.timeMode });
    chart.setYLabel(series.length > 1 ? '速度' : field);

    el.legend.innerHTML = series.map(function (s) {
      return '<span class="legend-item"><span class="swatch" style="background:' + s.color + '"></span>' + s.label + '</span>';
    }).join('');

    var title = field + ' 与时间';
    if (series.length > 1) title += ' · 叠加期望速度（way_point 最近点 · 倒挡取负）';
    el.chartTitle.textContent = title + '  (' + result.topic.name + ')';
    renderStats(result, field, values);
  }

  function renderStats(result, field, values) {
    var n = values.length;
    var tFirst = result.times[0] || 0;
    var tLast = result.times[n - 1] || 0;
    var duration = tLast - tFirst;
    var hz = duration > 0 ? (n - 1) / duration : 0;

    function statOf(arr) {
      var min = Infinity;
      var max = -Infinity;
      var sum = 0;
      var cnt = 0;
      for (var i = 0; i < arr.length; i++) {
        var v = arr[i];
        if (!isFinite(v)) continue;
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
        cnt++;
      }
      return cnt ? { min: min, max: max, avg: sum / cnt, count: cnt } : null;
    }

    var main = statOf(values);
    var items = [
      ['采样点', n + ' 点'],
      ['时间范围', tFirst.toFixed(2) + ' – ' + tLast.toFixed(2) + ' s'],
      ['时长', duration.toFixed(2) + ' s'],
      ['采样率', hz.toFixed(1) + ' Hz'],
      ['最小值', main ? main.min.toFixed(4) : '—'],
      ['最大值', main ? main.max.toFixed(4) : '—'],
      ['平均值', main ? main.avg.toFixed(4) : '—'],
      ['时间基准', result.timeMode === 'header' ? 'header.stamp' : 'bag 记录时间']
    ];

    if (state.showAux && state.expected) {
      var exp = statOf(state.expected.values);
      var dist = statOf(state.expected.dists);
      if (exp) {
        items.push(['期望速度 均值', exp.avg.toFixed(4) + ' (m/s)']);
        items.push(['期望速度 范围', exp.min.toFixed(3) + ' – ' + exp.max.toFixed(3)]);
      }
      if (dist) {
        items.push(['最近点距离 均值', dist.avg.toFixed(3) + ' m']);
      }
      var gear = result.gear;
      if (gear && gear.count) {
        var rev = 0;
        for (var g = 0; g < gear.values.length; g++) {
          if (gear.values[g] === 2) rev++;
        }
        items.push(['倒挡样本（gear_num=2）', rev + ' / ' + gear.count + '（' + (rev / gear.count * 100).toFixed(1) + '%）']);
      }
    }

    el.stats.innerHTML = items.map(function (it) {
      return '<div class="stat"><span class="k">' + it[0] + '</span><span class="v">' + it[1] + '</span></div>';
    }).join('');
  }

  /* ---------- 事件 ---------- */

  el.pickBtn.addEventListener('click', function () { el.fileInput.click(); });

  el.fileInput.addEventListener('change', function () {
    var f = el.fileInput.files && el.fileInput.files[0];
    if (f) loadBlob(f, f.name);
  });

  ['dragenter', 'dragover'].forEach(function (evt) {
    el.dropZone.addEventListener(evt, function (e) {
      e.preventDefault();
      el.dropZone.classList.add('over');
    });
  });
  ['dragleave', 'drop'].forEach(function (evt) {
    el.dropZone.addEventListener(evt, function (e) {
      e.preventDefault();
      el.dropZone.classList.remove('over');
    });
  });
  el.dropZone.addEventListener('drop', function (e) {
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) loadBlob(f, f.name);
  });

  el.urlBtn.addEventListener('click', function () {
    var url = el.urlInput.value.trim();
    if (!url) return;
    loadFromUrl(url);
  });

  el.urlInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') el.urlBtn.click();
  });

  async function loadFromUrl(url) {
    if (state.busy) return;
    setBusy(true);
    setStatus('正在下载 ' + url + ' …');
    setProgress(null);
    try {
      var res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var blob = await res.blob();
      setBusy(false);
      setProgress(1);
      var name = url.split('/').pop() || 'bag';
      await loadBlob(blob, name, true);
    } catch (err) {
      console.error(err);
      setStatus('下载失败：' + (err && err.message ? err.message : err), 'error');
      setProgress(1);
      setBusy(false);
    }
  }

  el.topicSelect.addEventListener('change', function () {
    if (!state.blob || state.busy) return;
    runParse(el.topicSelect.value);
  });

  el.fieldSelect.addEventListener('change', function () {
    renderField(el.fieldSelect.value);
  });

  el.auxCheckbox.addEventListener('change', function () {
    state.showAux = el.auxCheckbox.checked;
    if (state.result) renderField(state.field);
  });

  el.resetBtn.addEventListener('click', function () {
    if (state.result) renderField(state.field);
  });

  el.exportBtn.addEventListener('click', function () {
    if (!state.result) return;
    var gear = null;
    if (state.result.gear && state.result.gear.count && el.gearWrap.style.display === 'block') {
      gear = { times: state.result.gear.times, values: state.result.gear.values };
    }
    var svg = chart.toSVG({ gear: gear });
    var now = new Date();
    var p = function (n) { return String(n).padStart(2, '0'); };
    var stamp = '' + now.getFullYear() + p(now.getMonth() + 1) + p(now.getDate()) + '-' +
      p(now.getHours()) + p(now.getMinutes()) + p(now.getSeconds());
    var base = (state.fileName || 'bag').replace(/\.bag$/i, '');
    var filename = 'FastAnalyse_' + base + '_' + state.field + '_' + stamp + '.svg';
    downloadSVG(svg, filename);
    setStatus('已导出 SVG：' + filename, 'ok');
  });

  function downloadSVG(svg, filename) {
    var blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }

  // 支持 ?bag=xxx 直接按 URL 加载（便于本地起服务后快速预览）
  var params = new URLSearchParams(location.search);
  if (params.get('bag')) {
    el.urlInput.value = params.get('bag');
    loadFromUrl(params.get('bag'));
  }
})();
