/*
 * 轻量 Canvas 曲线图：支持多条曲线、缩放、平移、悬停提示、按像素列降采样。
 */
(function (global) {
  'use strict';

  function niceStep(range, targetCount) {
    if (!(range > 0)) return 1;
    var raw = range / targetCount;
    var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var n = raw / pow;
    var mult = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
    return mult * pow;
  }

  function lowerBound(arr, value) {
    var lo = 0;
    var hi = arr.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (arr[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function Chart(canvas, tooltipEl, options) {
    options = options || {};
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.tooltip = tooltipEl;
    this.opt = {
      yLabel: options.yLabel || '',
      axisTitle: options.axisTitle || '时间 / s',
      formatTick: options.formatTick || null,
      formatTime: options.formatTime || function (t) { return t.toFixed(3) + ' s'; },
      formatValue: options.formatValue || function (v) { return v.toFixed(3); },
      formatClock: options.formatClock || null
    };
    this.pad = { left: 66, right: 20, top: 18, bottom: 44 };
    this.t = null;
    this.series = [];
    this.view = null;
    this.hover = -1;
    this.drag = null;
    this.width = 0;
    this.height = 0;
    this._bindEvents();

    var self = this;
    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(function () { self.resize(); });
      this.ro.observe(canvas.parentNode);
    }
    this.resize();
  }

  // series: [{ values: Float64Array, color, label, fill }]
  Chart.prototype.setSeries = function (t, series, meta) {
    this.t = t;
    this.series = series || [];
    this.meta = meta || {};
    var n = t ? t.length : 0;
    this.view = n > 0 ? { t0: t[0], t1: t[n - 1] } : null;
    if (this.view && this.view.t1 <= this.view.t0) this.view.t1 = this.view.t0 + 1;
    this.hover = -1;
    this.hideTooltip();
    this._notifyView();
    this.draw();
  };

  Chart.prototype._notifyView = function () {
    if (this.opt.onViewChange) this.opt.onViewChange(this.view);
  };

  Chart.prototype.setYLabel = function (label) {
    this.opt.yLabel = label;
    this.draw();
  };

  Chart.prototype.resize = function () {
    var parent = this.canvas.parentNode;
    var w = parent.clientWidth;
    var h = parent.clientHeight;
    if (!w || !h) return;
    var dpr = global.devicePixelRatio || 1;
    this.width = w;
    this.height = h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = w + 'px';
    this.canvas.style.height = h + 'px';
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  };

  Chart.prototype.plotBox = function () {
    return {
      x: this.pad.left,
      y: this.pad.top,
      w: Math.max(10, this.width - this.pad.left - this.pad.right),
      ht: Math.max(10, this.height - this.pad.top - this.pad.bottom)
    };
  };

  Chart.prototype.visibleRange = function () {
    if (!this.t || !this.t.length) return null;
    var box = this.plotBox();
    var start = lowerBound(this.t, this.view.t0);
    var end = lowerBound(this.t, this.view.t1 + 1e-9);
    if (start < 0) start = 0;
    if (end > this.t.length) end = this.t.length;
    if (end <= start) end = Math.min(this.t.length, start + 1);
    var min = Infinity;
    var max = -Infinity;
    for (var s = 0; s < this.series.length; s++) {
      var vals = this.series[s].values;
      for (var i = start; i < end; i++) {
        var v = vals[i];
        if (!isFinite(v)) continue;
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
    if (!isFinite(min)) { min = 0; max = 1; }
    if (min === max) { min -= 1; max += 1; }
    var padY = (max - min) * 0.08;
    return { start: start, end: end, min: min - padY, max: max + padY, box: box };
  };

  function drawSeries(ctx, s, t, r, sx, sy, box, cols) {
    var count = r.end - r.start;
    var linePath = [];
    var colBars = [];
    var i;

    if (count > cols * 3) {
      for (i = 0; i < cols; i++) {
        var a = r.start + Math.floor(i * count / cols);
        var b = r.start + Math.floor((i + 1) * count / cols);
        if (b <= a) b = a + 1;
        var mn = Infinity;
        var mx = -Infinity;
        var lastV = NaN;
        for (var j = a; j < b && j < r.end; j++) {
          var v = s.values[j];
          if (!isFinite(v)) continue;
          if (v < mn) mn = v;
          if (v > mx) mx = v;
          lastV = v;
        }
        if (isFinite(mn)) {
          var tt = t[Math.min(r.end - 1, b - 1)];
          colBars.push({ x: sx(tt), min: sy(mn), max: sy(mx) });
          linePath.push({ x: sx(tt), y: sy(lastV) });
        }
      }
    } else {
      for (var k = r.start; k < r.end; k++) {
        var vy = s.values[k];
        if (!isFinite(vy)) continue;
        linePath.push({ x: sx(t[k]), y: sy(vy) });
      }
    }
    return { linePath: linePath, colBars: colBars };
  }

  function fillPath(ctx, linePath, box, colorTop, colorBottom) {
    if (linePath.length < 2) return;
    ctx.beginPath();
    for (var i = 0; i < linePath.length; i++) {
      if (i === 0) ctx.moveTo(linePath[i].x, linePath[i].y);
      else ctx.lineTo(linePath[i].x, linePath[i].y);
    }
    ctx.lineTo(linePath[linePath.length - 1].x, box.y + box.ht);
    ctx.lineTo(linePath[0].x, box.y + box.ht);
    ctx.closePath();
    var grad = ctx.createLinearGradient(0, box.y, 0, box.y + box.ht);
    grad.addColorStop(0, colorTop);
    grad.addColorStop(1, colorBottom);
    ctx.fillStyle = grad;
    ctx.fill();
  }

  Chart.prototype.draw = function () {
    var ctx = this.ctx;
    if (!ctx) return;
    var w = this.width;
    var h = this.height;
    if (!w || !h) return;
    ctx.clearRect(0, 0, w, h);

    var box = this.plotBox();
    ctx.fillStyle = 'rgba(255,255,255,0.015)';
    ctx.fillRect(box.x, box.y, box.w, box.ht);

    if (!this.t || !this.t.length || !this.series.length) {
      ctx.fillStyle = '#7d8794';
      ctx.font = '13px system-ui, -apple-system, "PingFang SC", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('暂无可绘制的数据', box.x + box.w / 2, box.y + box.ht / 2);
      return;
    }

    var r = this.visibleRange();
    var self = this;
    var sx = function (t) { return box.x + (t - self.view.t0) / (self.view.t1 - self.view.t0) * box.w; };
    var sy = function (v) { return box.y + (1 - (v - r.min) / (r.max - r.min)) * box.ht; };

    // ---- 网格与坐标轴 ----
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = '#76818f';
    ctx.strokeStyle = 'rgba(255,255,255,0.07)';
    ctx.lineWidth = 1;

    var yStep = niceStep(r.max - r.min, 6);
    var yStart = Math.ceil(r.min / yStep) * yStep;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (var yv = yStart; yv <= r.max + 1e-9; yv += yStep) {
      var py = Math.round(sy(yv)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(box.x, py);
      ctx.lineTo(box.x + box.w, py);
      ctx.stroke();
      var digits = yStep < 1 ? Math.max(1, Math.ceil(-Math.log(yStep) / Math.LN10)) : 0;
      ctx.fillText(yv.toFixed(digits), box.x - 8, py);
    }

    var xStep = niceStep(this.view.t1 - this.view.t0, 7);
    var xStart = Math.ceil(this.view.t0 / xStep) * xStep;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (var xv = xStart; xv <= this.view.t1 + 1e-9; xv += xStep) {
      var px = Math.round(sx(xv)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(px, box.y);
      ctx.lineTo(px, box.y + box.ht);
      ctx.stroke();
      var xd = xStep < 1 ? Math.max(1, Math.ceil(-Math.log(xStep) / Math.LN10)) : 0;
      var xLabel = this.opt.formatTick ? this.opt.formatTick(xv, xStep) : xv.toFixed(xd);
      ctx.fillText(xLabel, px, box.y + box.ht + 8);
    }

    ctx.fillStyle = '#8b95a3';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.font = '12px system-ui, -apple-system, "PingFang SC", sans-serif';
    ctx.fillText(this.opt.axisTitle, box.x + box.w / 2, box.y + box.ht + 24);
    if (this.opt.yLabel) {
      ctx.save();
      ctx.translate(14, box.y + box.ht / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'center';
      ctx.fillText(this.opt.yLabel, 0, 0);
      ctx.restore();
    }

    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.strokeRect(box.x + 0.5, box.y + 0.5, box.w - 1, box.ht - 1);

    // ---- 曲线 ----
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.x, box.y, box.w, box.ht);
    ctx.clip();
    var cols = Math.max(1, Math.round(box.w));
    for (var si = 0; si < this.series.length; si++) {
      var s = this.series[si];
      var res = drawSeries(ctx, s, this.t, r, sx, sy, box, cols);
      if (s.fill && res.linePath.length > 1) {
        fillPath(ctx, res.linePath, box, 'rgba(76,154,255,0.26)', 'rgba(76,154,255,0.02)');
      }
      if (res.colBars.length) {
        ctx.strokeStyle = s.color + '99';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (var c = 0; c < res.colBars.length; c++) {
          ctx.moveTo(res.colBars[c].x, res.colBars[c].min);
          ctx.lineTo(res.colBars[c].x, res.colBars[c].max);
        }
        ctx.stroke();
      }
      if (res.linePath.length > 1) {
        ctx.beginPath();
        for (var q = 0; q < res.linePath.length; q++) {
          if (q === 0) ctx.moveTo(res.linePath[q].x, res.linePath[q].y);
          else ctx.lineTo(res.linePath[q].x, res.linePath[q].y);
        }
        ctx.strokeStyle = s.color;
        ctx.lineWidth = 1.6;
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
    }
    ctx.restore();

    // ---- 悬停 ----
    if (this.hover >= 0 && this.hover < this.t.length) {
      var hx = sx(this.t[this.hover]);
      ctx.strokeStyle = 'rgba(255,255,255,0.26)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(hx, box.y);
      ctx.lineTo(hx, box.y + box.ht);
      ctx.stroke();
      ctx.setLineDash([]);
      for (var mi = 0; mi < this.series.length; mi++) {
        var mv = this.series[mi].values[this.hover];
        if (!isFinite(mv)) continue;
        ctx.beginPath();
        ctx.arc(hx, sy(mv), 3.6, 0, Math.PI * 2);
        ctx.fillStyle = this.series[mi].color;
        ctx.fill();
        ctx.strokeStyle = '#e8eef7';
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
    }
  };

  Chart.prototype._bindEvents = function () {
    var self = this;
    var canvas = this.canvas;

    canvas.addEventListener('wheel', function (e) {
      if (!self.t || !self.t.length || !self.view) return;
      e.preventDefault();
      var rect = canvas.getBoundingClientRect();
      var mx = e.clientX - rect.left;
      var box = self.plotBox();
      var ratio = Math.min(1, Math.max(0, (mx - box.x) / box.w));
      var span = self.view.t1 - self.view.t0;
      var factor = Math.exp(e.deltaY * 0.0016);
      var n = self.t.length;
      var minSpan = Math.max(1e-3, (self.t[n - 1] - self.t[0]) / Math.max(1, n - 1)) * 4;
      var newSpan = Math.min(self.t[n - 1] - self.t[0], Math.max(minSpan, span * factor));
      var anchor = self.view.t0 + ratio * span;
      var t0 = anchor - ratio * newSpan;
      var t1 = t0 + newSpan;
      if (t0 < self.t[0]) { t0 = self.t[0]; t1 = t0 + newSpan; }
      if (t1 > self.t[n - 1]) { t1 = self.t[n - 1]; t0 = t1 - newSpan; }
      self.view = { t0: t0, t1: t1 };
      self._updateHover(e.clientX, e.clientY);
      self._notifyView();
      self.draw();
    }, { passive: false });

    canvas.addEventListener('pointerdown', function (e) {
      if (!self.view || !self.t) return;
      self.drag = { x: e.clientX, t0: self.view.t0, t1: self.view.t1 };
      canvas.setPointerCapture(e.pointerId);
      canvas.style.cursor = 'grabbing';
    });

    canvas.addEventListener('pointermove', function (e) {
      if (self.drag) {
        var boxW = canvas.getBoundingClientRect().width;
        var dt = -(e.clientX - self.drag.x) / boxW * (self.drag.t1 - self.drag.t0);
        var n = self.t.length;
        var span = self.drag.t1 - self.drag.t0;
        var t0 = self.drag.t0 + dt;
        var t1 = self.drag.t1 + dt;
        if (t0 < self.t[0]) { t0 = self.t[0]; t1 = t0 + span; }
        if (t1 > self.t[n - 1]) { t1 = self.t[n - 1]; t0 = t1 - span; }
        self.view = { t0: t0, t1: t1 };
      }
      self._updateHover(e.clientX, e.clientY);
      self._notifyView();
      self.draw();
    });

    var endDrag = function (e) {
      if (!self.drag) return;
      self.drag = null;
      canvas.style.cursor = 'crosshair';
      try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', function () {
      if (self.drag) return;
      self.hover = -1;
      self.hideTooltip();
      self.draw();
    });
    canvas.addEventListener('dblclick', function () {
      if (!self.t || !self.t.length) return;
      self.view = { t0: self.t[0], t1: self.t[self.t.length - 1] };
      self._notifyView();
      self.draw();
    });
  };

  Chart.prototype._updateHover = function (clientX, clientY) {
    if (!this.t || !this.t.length || !this.view) return;
    var rect = this.canvas.getBoundingClientRect();
    var mx = clientX - rect.left;
    var my = clientY - rect.top;
    var box = this.plotBox();
    if (mx < box.x || mx > box.x + box.w || my < box.y || my > box.y + box.ht) {
      this.hover = -1;
      this.hideTooltip();
      return;
    }
    var span = this.view.t1 - this.view.t0;
    var tv = this.view.t0 + (mx - box.x) / box.w * span;
    var idx = lowerBound(this.t, tv);
    if (idx > 0 && idx < this.t.length) {
      if (Math.abs(this.t[idx - 1] - tv) <= Math.abs(this.t[idx] - tv)) idx--;
    }
    if (idx >= this.t.length) idx = this.t.length - 1;
    this.hover = idx;

    var html = '<div class="tip-time">' + this.opt.formatTime(this.t[idx]) + '</div>';
    for (var i = 0; i < this.series.length; i++) {
      var s = this.series[i];
      var v = s.values[idx];
      html += '<div class="tip-value"><span class="dot" style="background:' + s.color + '"></span>' +
        s.label + '：' + (isFinite(v) ? this.opt.formatValue(v) : '—') + '</div>';
    }
    if (this.opt.formatClock) html += '<div class="tip-extra">' + this.opt.formatClock(this.t[idx]) + '</div>';
    this.tooltip.innerHTML = html;
    this.tooltip.style.display = 'block';
    var tw = this.tooltip.offsetWidth;
    var th = this.tooltip.offsetHeight;
    var left = mx + 16;
    if (left + tw > this.width - 6) left = mx - tw - 16;
    var top = my - th - 14;
    if (top < 4) top = my + 18;
    this.tooltip.style.left = Math.max(4, left) + 'px';
    this.tooltip.style.top = Math.max(4, top) + 'px';
  };

  Chart.prototype.hideTooltip = function () {
    if (this.tooltip) this.tooltip.style.display = 'none';
  };

  /* ---------- 档位状态条 ---------- */

  var GEAR_COLORS = {
    1: '#6b7787',
    2: '#f0645a',
    3: '#4d5b6e',
    4: '#2f9e63',
    5: '#2aa4a4'
  };
  var GEAR_NAMES = { 1: 'P 停车', 2: 'R 倒挡', 3: 'N 空挡', 4: 'D 前进', 5: 'D2' };
  var GEAR_TAGS = { 1: 'P', 2: 'R', 3: 'N', 4: 'D', 5: 'D2' };

  function GearBar(canvas, options) {
    options = options || {};
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opt = {
      colors: options.colors || GEAR_COLORS,
      names: options.names || GEAR_NAMES,
      tags: options.tags || GEAR_TAGS,
      formatTime: options.formatTime || function (t) { return t.toFixed(2) + ' s'; }
    };
    this.pad = { left: 66, right: 20, top: 3, bottom: 3 };
    this.t = null;
    this.gear = null;
    this.view = null;
    this.hoverT = null;
    this.width = 0;
    this.height = 0;
    this._bind();
    var self = this;
    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(function () { self.resize(); });
      this.ro.observe(canvas.parentNode);
    }
    this.resize();
  }

  GearBar.prototype.setData = function (t, gear, view) {
    this.t = t;
    this.gear = gear;
    this.view = view;
    this.hoverT = null;
    this.draw();
  };

  GearBar.prototype.setView = function (view) {
    this.view = view;
    this.draw();
  };

  GearBar.prototype.resize = function () {
    var parent = this.canvas.parentNode;
    var w = parent.clientWidth;
    var h = parent.clientHeight;
    if (!w || !h) return;
    var dpr = global.devicePixelRatio || 1;
    this.width = w;
    this.height = h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = w + 'px';
    this.canvas.style.height = h + 'px';
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  };

  GearBar.prototype._bind = function () {
    var self = this;
    this.canvas.addEventListener('pointermove', function (e) {
      if (!self.t || !self.t.length || !self.view) return;
      var rect = self.canvas.getBoundingClientRect();
      var mx = e.clientX - rect.left;
      var box = self._box();
      if (mx < box.x || mx > box.x + box.w) {
        if (self.hoverT !== null) { self.hoverT = null; self.draw(); }
        return;
      }
      var span = self.view.t1 - self.view.t0;
      self.hoverT = self.view.t0 + (mx - box.x) / box.w * span;
      self.draw();
    });
    this.canvas.addEventListener('pointerleave', function () {
      self.hoverT = null;
      self.draw();
    });
  };

  GearBar.prototype._box = function () {
    return {
      x: this.pad.left,
      y: this.pad.top,
      w: Math.max(10, this.width - this.pad.left - this.pad.right),
      ht: Math.max(6, this.height - this.pad.top - this.pad.bottom)
    };
  };

  GearBar.prototype.draw = function () {
    var ctx = this.ctx;
    if (!ctx || !this.width) return;
    var box = this._box();
    ctx.clearRect(0, 0, this.width, this.height);

    ctx.font = '11px system-ui, -apple-system, "PingFang SC", sans-serif';
    ctx.fillStyle = '#76818f';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText('档位', box.x - 8, box.y + box.ht / 2);

    ctx.fillStyle = 'rgba(255,255,255,0.04)';
    ctx.fillRect(box.x, box.y, box.w, box.ht);
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.strokeRect(box.x + 0.5, box.y + 0.5, box.w - 1, box.ht - 1);

    if (!this.t || !this.t.length || !this.view) return;

    var self = this;
    var span = this.view.t1 - this.view.t0;
    var sx = function (t) { return box.x + (t - self.view.t0) / span * box.w; };
    var start = Math.max(0, lowerBound(this.t, this.view.t0) - 1);
    var end = Math.min(this.t.length, lowerBound(this.t, this.view.t1 + 1e-9) + 1);

    ctx.save();
    ctx.beginPath();
    ctx.rect(box.x, box.y, box.w, box.ht);
    ctx.clip();

    var i = start;
    while (i < end) {
      var g = this.gear[i];
      var segT = this.t[i];
      var j = i + 1;
      while (j < end && this.gear[j] === g) j++;
      // 段末尾：优先取下一帧时间；已经是最后一帧时延伸到数据/视图末端
      var segEnd = j < this.t.length
        ? this.t[j]
        : Math.min(this.view.t1, this.t[this.t.length - 1]);
      if (!(segEnd > segT)) segEnd = Math.min(this.view.t1, segT + 0.001);
      var x1 = Math.max(box.x, sx(segT));
      var x2 = Math.min(box.x + box.w, sx(segEnd));
      if (x2 - x1 < 1.5) x2 = Math.min(box.x + box.w, x1 + 1.5);
      var color = this.opt.colors[g] || '#3a4452';
      if (x2 > x1) {
        ctx.fillStyle = color;
        ctx.fillRect(x1, box.y + 1, Math.max(1, x2 - x1), box.ht - 2);
        if (x2 - x1 > 18) {
          ctx.fillStyle = 'rgba(10,14,20,0.85)';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.fillText(this.opt.tags[g] || String(g), (x1 + x2) / 2, box.y + box.ht / 2 + 0.5);
        }
      }
      i = j;
    }
    ctx.restore();

    // 悬停：竖线 + 读数
    if (this.hoverT !== null) {
      var idx = lowerBound(this.t, this.hoverT);
      if (idx > 0 && idx < this.t.length && Math.abs(this.t[idx - 1] - this.hoverT) <= Math.abs(this.t[idx] - this.hoverT)) idx--;
      if (idx >= this.t.length) idx = this.t.length - 1;
      var gv = this.gear[idx];
      var hx = sx(this.t[idx]);
      ctx.strokeStyle = 'rgba(255,255,255,0.5)';
      ctx.beginPath();
      ctx.moveTo(hx, box.y);
      ctx.lineTo(hx, box.y + box.ht);
      ctx.stroke();

      var text = this.opt.formatTime(this.t[idx]) + ' · gear_num=' + gv +
        (this.opt.names[gv] ? '（' + this.opt.names[gv] + '）' : '');
      ctx.font = '10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
      var tw = ctx.measureText(text).width + 12;
      var tx = hx + 8;
      if (tx + tw > box.x + box.w) tx = hx - tw - 8;
      if (tx < box.x) tx = box.x;
      ctx.fillStyle = 'rgba(16,22,30,0.94)';
      ctx.strokeStyle = '#2c3648';
      ctx.beginPath();
      ctx.rect(tx, box.y, tw, box.ht);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#cfd9e6';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, tx + tw / 2, box.y + box.ht / 2 + 0.5);
    }
  };

  /* ---------- 导出 SVG ---------- */

  var SVG_MAX_POINTS = 40000;  // 超过后按 LTTB 保形抽稀（仅极大数据量才会触发）
  var SVG_SCALE = 2;           // 导出尺寸放大倍数，保证位图查看器/打印也清晰

  // LTTB（最大三角形三桶）抽稀：保留曲线形状，不按像素列聚合
  function simplifyLTTB(pts, threshold) {
    var n = pts.length;
    if (n <= threshold || threshold <= 2) return pts;
    var sampled = [pts[0]];
    var bucket = (n - 2) / (threshold - 2);
    var a = 0;
    for (var i = 0; i < threshold - 2; i++) {
      var s0 = Math.floor(i * bucket) + 1;
      var s1 = Math.min(Math.floor((i + 1) * bucket) + 1, n - 1);
      if (s1 <= s0) s1 = s0 + 1;
      var r0 = s1;
      var r1 = Math.min(Math.floor((i + 2) * bucket) + 1, n);
      if (r1 <= r0) r1 = r0 + 1;
      var ax = 0;
      var ay = 0;
      var cnt = 0;
      for (var j = r0; j < r1 && j < n; j++) {
        ax += pts[j][0];
        ay += pts[j][1];
        cnt++;
      }
      if (cnt) { ax /= cnt; ay /= cnt; } else { ax = pts[a][0]; ay = pts[a][1]; }
      var maxArea = -1;
      var chosen = Math.min(s0, n - 1);
      for (var k = s0; k < s1 && k < n; k++) {
        var area = Math.abs((pts[a][0] - ax) * (pts[k][1] - pts[a][1]) -
          (pts[a][0] - pts[k][0]) * (ay - pts[a][1]));
        if (area > maxArea) { maxArea = area; chosen = k; }
      }
      sampled.push(pts[chosen]);
      a = chosen;
    }
    sampled.push(pts[n - 1]);
    return sampled;
  }

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // 粗略估算文字宽度：中日韩字符按 1em，其余按 0.55em
  function estimateTextWidth(text, size) {
    var w = 0;
    var str = String(text);
    for (var i = 0; i < str.length; i++) {
      w += str.charCodeAt(i) > 0x2e80 ? size : size * 0.55;
    }
    return w;
  }

  // 纯函数：按当前视图生成矢量图，便于复用与测试
  function buildChartSVG(spec) {
    var t = spec.times;
    var series = spec.series || [];
    var view = spec.view;
    var pad = spec.pad;
    var W = Math.round(spec.width || 900);
    var chartH = Math.round(spec.height || 420);
    var gear = spec.gear || null;
    var H = chartH + (gear ? 32 : 0);
    var scale = spec.scale || SVG_SCALE;
    var box = { x: pad.left, y: pad.top, w: W - pad.left - pad.right, ht: chartH - pad.top - pad.bottom };
    var font = 'system-ui, -apple-system, Segoe UI, PingFang SC, sans-serif';
    var mono = 'ui-monospace, SFMono-Regular, Menlo, monospace';
    var out = [];
    var defs = [];

    out.push('<?xml version="1.0" encoding="UTF-8"?>');
    out.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + Math.round(W * scale) + '" height="' + Math.round(H * scale) +
      '" viewBox="0 0 ' + W + ' ' + H + '">');
    out.push('<rect width="' + W + '" height="' + H + '" fill="#0d1117"/>');
    out.push('<rect x="' + box.x + '" y="' + box.y + '" width="' + box.w + '" height="' + box.ht + '" fill="#ffffff" fill-opacity="0.015"/>');

    if (!t || !t.length || !view || !series.length) {
      out.push('<text x="' + (box.x + box.w / 2) + '" y="' + (box.y + box.ht / 2) + '" fill="#7d8794" font-size="13" text-anchor="middle" font-family="' + font + '">暂无可绘制的数据</text>');
      out.push('</svg>');
      return out.join('\n');
    }

    var start = Math.max(0, lowerBound(t, view.t0));
    var end = Math.min(t.length, lowerBound(t, view.t1 + 1e-9));
    if (end <= start) end = Math.min(t.length, start + 1);

    var min = Infinity;
    var max = -Infinity;
    for (var s0 = 0; s0 < series.length; s0++) {
      for (var i0 = start; i0 < end; i0++) {
        var v0 = series[s0].values[i0];
        if (!isFinite(v0)) continue;
        if (v0 < min) min = v0;
        if (v0 > max) max = v0;
      }
    }
    if (!isFinite(min)) { min = 0; max = 1; }
    if (min === max) { min -= 1; max += 1; }
    var padY = (max - min) * 0.08;
    min -= padY;
    max += padY;

    var span = view.t1 - view.t0;
    var sx = function (tt) { return box.x + (tt - view.t0) / span * box.w; };
    var sy = function (vv) { return box.y + (1 - (vv - min) / (max - min)) * box.ht; };

    defs.push('<clipPath id="plotClip"><rect x="' + box.x + '" y="' + box.y + '" width="' + box.w + '" height="' + box.ht + '"/></clipPath>');

    // 网格与刻度
    var grid = [];
    var yStep = niceStep(max - min, 6);
    var yStart = Math.ceil(min / yStep) * yStep;
    for (var yv = yStart; yv <= max + 1e-9; yv += yStep) {
      var py = Math.round(sy(yv)) + 0.5;
      grid.push('<line x1="' + box.x + '" y1="' + py + '" x2="' + (box.x + box.w) + '" y2="' + py + '" stroke="#ffffff" stroke-opacity="0.07"/>');
      var yd = yStep < 1 ? Math.max(1, Math.ceil(-Math.log(yStep) / Math.LN10)) : 0;
      grid.push('<text x="' + (box.x - 8) + '" y="' + py + '" fill="#76818f" font-size="11" font-family="' + mono + '" text-anchor="end" dominant-baseline="middle">' + yv.toFixed(yd) + '</text>');
    }
    var xStep = niceStep(span, 7);
    var xStart = Math.ceil(view.t0 / xStep) * xStep;
    for (var xv = xStart; xv <= view.t1 + 1e-9; xv += xStep) {
      var px = Math.round(sx(xv)) + 0.5;
      grid.push('<line x1="' + px + '" y1="' + box.y + '" x2="' + px + '" y2="' + (box.y + box.ht) + '" stroke="#ffffff" stroke-opacity="0.07"/>');
      var xd = xStep < 1 ? Math.max(1, Math.ceil(-Math.log(xStep) / Math.LN10)) : 0;
      var xLabel = spec.formatTick ? spec.formatTick(xv, xStep) : xv.toFixed(xd);
      grid.push('<text x="' + px + '" y="' + (box.y + box.ht + 8) + '" fill="#76818f" font-size="11" font-family="' + mono + '" text-anchor="middle" dominant-baseline="hanging">' + esc(xLabel) + '</text>');
    }

    out = out.concat(grid);
    out.push('<rect x="' + box.x + '" y="' + box.y + '" width="' + box.w + '" height="' + box.ht + '" fill="none" stroke="#ffffff" stroke-opacity="0.12"/>');

    out.push('<text x="' + (box.x + box.w / 2) + '" y="' + (box.y + box.ht + 30) + '" fill="#8b95a3" font-size="12" font-family="' + font + '" text-anchor="middle">' + esc(spec.axisTitle || '时间 / s') + '</text>');
    if (spec.yLabel) {
      out.push('<text x="14" y="' + (box.y + box.ht / 2) + '" fill="#8b95a3" font-size="12" font-family="' + font + '" text-anchor="middle" transform="rotate(-90 14 ' + (box.y + box.ht / 2) + ')">' + esc(spec.yLabel) + '</text>');
    }

    // 曲线：导出全部采样点（仅在极大数据量时用 LTTB 保形抽稀），保证放大后仍是真实折线
    var clip = [];
    for (var si = 0; si < series.length; si++) {
      var s = series[si];
      var pts = [];
      for (var k = start; k < end; k++) {
        var vk = s.values[k];
        if (!isFinite(vk)) continue;
        pts.push([sx(t[k]), sy(vk)]);
      }
      pts = simplifyLTTB(pts, SVG_MAX_POINTS);

      if (s.fill && pts.length > 1) {
        var gid = 'area' + si;
        defs.push('<linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">' +
          '<stop offset="0" stop-color="' + s.color + '" stop-opacity="0.26"/>' +
          '<stop offset="1" stop-color="' + s.color + '" stop-opacity="0.02"/></linearGradient>');
        var d = 'M' + pts[0][0].toFixed(2) + ' ' + pts[0][1].toFixed(2);
        for (var fp = 1; fp < pts.length; fp++) d += 'L' + pts[fp][0].toFixed(2) + ' ' + pts[fp][1].toFixed(2);
        d += 'L' + pts[pts.length - 1][0].toFixed(2) + ' ' + (box.y + box.ht) + 'L' + pts[0][0].toFixed(2) + ' ' + (box.y + box.ht) + 'Z';
        clip.push('<path d="' + d + '" fill="url(#' + gid + ')"/>');
      }
      if (pts.length > 1) {
        var pd = 'M' + pts[0][0].toFixed(2) + ' ' + pts[0][1].toFixed(2);
        for (var pp = 1; pp < pts.length; pp++) pd += 'L' + pts[pp][0].toFixed(2) + ' ' + pts[pp][1].toFixed(2);
        clip.push('<path d="' + pd + '" fill="none" stroke="' + s.color + '" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>');
      }
    }
    out.push('<g clip-path="url(#plotClip)">' + clip.join('') + '</g>');

    // 图例
    var legendY = box.y + 14;
    var legendRight = box.x + box.w - 8;
    for (var li = series.length - 1; li >= 0; li--) {
      var label = series[li].label || '';
      var textW = estimateTextWidth(label, 11.5) + 24;
      var lx = legendRight - textW;
      out.push('<rect x="' + lx.toFixed(1) + '" y="' + (legendY - 2) + '" width="14" height="3" rx="1.5" fill="' + series[li].color + '"/>');
      out.push('<text x="' + (lx + 20).toFixed(1) + '" y="' + (legendY + 2) + '" fill="#cfd9e6" font-size="11.5" font-family="' + font + '">' + esc(label) + '</text>');
      legendRight = lx - 14;
    }

    // 档位条
    if (gear && gear.times && gear.times.length) {
      var gy = chartH + 6;
      var gh = 20;
      out.push('<text x="' + (box.x - 8) + '" y="' + (gy + gh / 2) + '" fill="#76818f" font-size="11" font-family="' + font + '" text-anchor="end" dominant-baseline="middle">档位</text>');
      out.push('<rect x="' + box.x + '" y="' + gy + '" width="' + box.w + '" height="' + gh + '" fill="#ffffff" fill-opacity="0.04" stroke="#ffffff" stroke-opacity="0.12"/>');
      var gs = Math.max(0, lowerBound(gear.times, view.t0) - 1);
      var ge = Math.min(gear.times.length, lowerBound(gear.times, view.t1 + 1e-9) + 1);
      var gi = gs;
      var segs = [];
      while (gi < ge) {
        var gv = gear.values[gi];
        var segT = gear.times[gi];
        var gj = gi + 1;
        while (gj < ge && gear.values[gj] === gv) gj++;
        var segEnd = gj < gear.times.length ? gear.times[gj] : Math.min(view.t1, gear.times[gear.times.length - 1]);
        if (!(segEnd > segT)) segEnd = Math.min(view.t1, segT + 0.001);
        var x1 = Math.max(box.x, sx(segT));
        var x2 = Math.min(box.x + box.w, sx(segEnd));
        if (x2 - x1 < 1.5) x2 = Math.min(box.x + box.w, x1 + 1.5);
        if (x2 > x1) {
          var gcolor = GEAR_COLORS[gv] || '#3a4452';
          segs.push('<rect x="' + x1.toFixed(1) + '" y="' + (gy + 1) + '" width="' + (x2 - x1).toFixed(1) + '" height="' + (gh - 2) + '" fill="' + gcolor + '"/>');
          if (x2 - x1 > 18) {
            segs.push('<text x="' + ((x1 + x2) / 2).toFixed(1) + '" y="' + (gy + gh / 2) + '" fill="#0a0e14" fill-opacity="0.85" font-size="10" font-family="' + mono + '" text-anchor="middle" dominant-baseline="middle">' + esc(GEAR_TAGS[gv] || gv) + '</text>');
          }
        }
        gi = gj;
      }
      out.push('<g>' + segs.join('') + '</g>');
    }

    out.push('<defs>' + defs.join('') + '</defs>');
    out.push('</svg>');
    return out.join('\n');
  }

  Chart.prototype.toSVG = function (opts) {
    opts = opts || {};
    return buildChartSVG({
      width: this.width,
      height: this.height,
      pad: this.pad,
      view: this.view,
      times: this.t,
      series: this.series,
      yLabel: this.opt.yLabel,
      axisTitle: this.opt.axisTitle,
      formatTick: this.opt.formatTick,
      gear: opts.gear || null
    });
  };

  global.BagChart = Chart;
  global.GearBar = GearBar;
  global.BuildChartSVG = buildChartSVG;
})(typeof window !== 'undefined' ? window : (typeof global !== 'undefined' ? global : this));
