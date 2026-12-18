/*
 * ROS1 bag (v2.0) 解析器 —— 纯前端、流式读取
 * 只解析指定 topic，避免把整个 bag 载入内存。
 *
 * source 接口: { size: number, read(offset, length) -> Promise<Uint8Array> }
 */
(function (global) {
  'use strict';

  var OP_MSG = 0x02;
  var OP_FILE_HEADER = 0x03;
  var OP_INDEX = 0x04;
  var OP_CHUNK = 0x05;
  var OP_CHUNK_INFO = 0x06;
  var OP_CONN = 0x07;

  var PRIMITIVE_SIZE = {
    bool: 1, int8: 1, uint8: 1, byte: 1, char: 1,
    int16: 2, uint16: 2,
    int32: 4, uint32: 4,
    int64: 8, uint64: 8,
    float32: 4, float64: 8,
    time: 8, duration: 8
  };

  function decodeAscii(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  function decodeUtf8(bytes) {
    var out = '';
    var i = 0;
    var n = bytes.length;
    while (i < n) {
      var c = bytes[i++];
      if (c < 0x80) {
        out += String.fromCharCode(c);
      } else if (c < 0xe0) {
        out += String.fromCharCode(((c & 0x1f) << 6) | (bytes[i++] & 0x3f));
      } else if (c < 0xf0) {
        out += String.fromCharCode(((c & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
      } else {
        var cp = ((c & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
        cp -= 0x10000;
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      }
    }
    return out;
  }

  function viewOf(bytes) {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  function getU32(bytes, offset) {
    return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
  }

  // uint64 -> Number（bag 文件偏移量不会超过 2^53）
  function getU64(bytes, offset) {
    var lo = getU32(bytes, offset);
    var hi = getU32(bytes, offset + 4);
    return hi * 4294967296 + lo;
  }

  // ros time (sec uint32 + nsec uint32) -> 秒
  function getTime(bytes, offset) {
    return getU32(bytes, offset) + getU32(bytes, offset + 4) * 1e-9;
  }

  /* ---------- 记录头解析 ---------- */

  function parseHeaderFields(bytes) {
    var fields = {};
    var i = 0;
    var n = bytes.length;
    while (i + 4 <= n) {
      var len = getU32(bytes, i);
      i += 4;
      if (len === 0 || i + len > n) break;
      var start = i;
      i += len;
      var eq = -1;
      for (var k = start; k < start + len; k++) {
        if (bytes[k] === 0x3d) { eq = k; break; }
      }
      if (eq < 0) continue;
      fields[decodeAscii(bytes.subarray(start, eq))] = bytes.subarray(eq + 1, start + len);
    }
    return fields;
  }

  /* ---------- 带缓冲的读取器 ---------- */

  function bufferedSource(source, blockSize) {
    var cache = null;
    var cacheStart = 0;
    var cacheEnd = 0;
    return {
      size: source.size,
      read: async function (offset, length) {
        if (length <= 0 || offset >= source.size) return new Uint8Array(0);
        if (!cache || offset < cacheStart || offset + length > cacheEnd) {
          var want = Math.max(blockSize, length);
          if (offset + want > source.size) want = source.size - offset;
          var raw = await source.read(offset, want);
          cache = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          cacheStart = offset;
          cacheEnd = offset + cache.length;
          if (length > cache.length) return cache;
        }
        var s = offset - cacheStart;
        return cache.subarray(s, Math.min(s + length, cache.length));
      }
    };
  }

  // 读取一条记录的头信息（不读数据体）
  async function readRecordHeader(src, offset) {
    var win = await src.read(offset, Math.min(4096, src.size - offset));
    if (win.length < 8) return null;
    var headLen = getU32(win, 0);
    if (4 + headLen + 4 > win.length) {
      win = await src.read(offset, 4 + headLen + 4);
      if (win.length < 4 + headLen + 4) return null;
    }
    var fields = parseHeaderFields(win.subarray(4, 4 + headLen));
    var dataLen = getU32(win, 4 + headLen);
    var dataOffset = offset + 8 + headLen;
    return {
      fields: fields,
      dataOffset: dataOffset,
      dataLength: dataLen,
      next: dataOffset + dataLen
    };
  }

  /* ---------- .msg 定义解析 ---------- */

  function parseDefinition(text, rootName) {
    var defs = {};
    var current = { name: rootName || '__root__', fields: [] };
    var order = [current];
    var lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var m = line.match(/^\s*MSG:\s*(\S+)\s*$/);
      if (m) {
        current = { name: m[1], fields: [] };
        order.push(current);
        continue;
      }
      var t = line;
      var hash = t.indexOf('#');
      if (hash >= 0) t = t.slice(0, hash);
      t = t.trim();
      if (!t) continue;
      if (/^=+$/.test(t)) continue;
      var parts = t.split(/\s+/);
      if (parts.length < 2) continue;
      var rawType = parts[0];
      var name = parts[1];
      if (name.indexOf('=') >= 0) continue; // 常量
      var arrayLen = null;
      var am = rawType.match(/^([^\[]+)\[(\d*)\]$/);
      if (am) {
        rawType = am[1];
        arrayLen = am[2] === '' ? -1 : parseInt(am[2], 10);
      }
      if (rawType === 'Header') rawType = 'std_msgs/Header';
      current.fields.push({ type: rawType, name: name, arrayLen: arrayLen });
    }
    order[0].name = order[0].name || '__root__';
    for (var j = 0; j < order.length; j++) {
      if (order[j].name) defs[order[j].name] = order[j].fields;
    }
    return defs;
  }

  function resolveType(defs, parentType, type) {
    if (defs[type]) return type;
    var pkg = parentType && parentType.indexOf('/') >= 0 ? parentType.slice(0, parentType.indexOf('/')) : '';
    var guess = pkg ? pkg + '/' + type : type;
    if (defs[guess]) return guess;
    for (var key in defs) {
      if (key.slice(key.indexOf('/') + 1) === type) return key;
    }
    return null;
  }

  // 解码一个结构体，返回新的偏移量；out 为 null 时只跳过
  function decodeStruct(defs, typeName, dv, pos, out) {
    var fields = defs[typeName];
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      var size = PRIMITIVE_SIZE[f.type];
      var r = null;
      if (size) {
        if (f.arrayLen === null) {
          r = readPrimitive(dv, pos, f.type);
          pos += size;
        } else {
          var count = f.arrayLen;
          if (count < 0) {
            count = dv.getUint32(pos, true);
            pos += 4;
          }
          if (out) r = new Array(count);
          for (var k = 0; k < count; k++) {
            var v = readPrimitive(dv, pos, f.type);
            pos += size;
            if (out) r[k] = v;
          }
        }
      } else if (f.type === 'string') {
        if (f.arrayLen === null) {
          var slen = dv.getUint32(pos, true);
          pos += 4;
          if (out) r = decodeUtf8(new Uint8Array(dv.buffer, dv.byteOffset + pos, slen));
          pos += slen;
        } else {
          var scount = f.arrayLen;
          if (scount < 0) {
            scount = dv.getUint32(pos, true);
            pos += 4;
          }
          if (out) r = new Array(scount);
          for (var s = 0; s < scount; s++) {
            var l2 = dv.getUint32(pos, true);
            pos += 4;
            if (out) r[s] = decodeUtf8(new Uint8Array(dv.buffer, dv.byteOffset + pos, l2));
            pos += l2;
          }
        }
      } else {
        var resolved = resolveType(defs, typeName, f.type);
        if (!resolved) throw new Error('未知的消息类型: ' + f.type);
        if (f.arrayLen === null) {
          if (out) {
            r = {};
            pos = decodeStruct(defs, resolved, dv, pos, r);
          } else {
            pos = decodeStruct(defs, resolved, dv, pos, null);
          }
        } else {
          var ncount = f.arrayLen;
          if (ncount < 0) {
            ncount = dv.getUint32(pos, true);
            pos += 4;
          }
          if (out) r = new Array(ncount);
          for (var n = 0; n < ncount; n++) {
            var obj = out ? {} : null;
            pos = decodeStruct(defs, resolved, dv, pos, obj);
            if (out) r[n] = obj;
          }
        }
      }
      if (out) out[f.name] = r;
    }
    return pos;
  }

  function readPrimitive(dv, pos, type) {
    switch (type) {
      case 'bool': return dv.getUint8(pos) !== 0;
      case 'int8': case 'byte': return dv.getInt8(pos);
      case 'char': case 'uint8': return dv.getUint8(pos);
      case 'int16': return dv.getInt16(pos, true);
      case 'uint16': return dv.getUint16(pos, true);
      case 'int32': return dv.getInt32(pos, true);
      case 'uint32': return dv.getUint32(pos, true);
      case 'int64': return Number(dv.getBigInt64 ? dv.getBigInt64(pos, true) : 0) || 0;
      case 'uint64': return Number(dv.getBigUint64 ? dv.getBigUint64(pos, true) : 0) || 0;
      case 'float32': return dv.getFloat32(pos, true);
      case 'float64': return dv.getFloat64(pos, true);
      case 'time': case 'duration': {
        var sec = dv.getUint32(pos, true);
        var nsec = dv.getUint32(pos + 4, true);
        return sec + nsec * 1e-9;
      }
      default: return 0;
    }
  }

  /* ---------- bag 解析主流程 ---------- */

  function collectNumericFields(value, prefix, out) {
    for (var key in value) {
      var v = value[key];
      var name = prefix ? prefix + '.' + key : key;
      if (typeof v === 'number') out.push(name);
      else if (typeof v === 'boolean') out.push(name);
    }
    return out;
  }

  /**
   * options: { topic: string|null }
   * onProgress: function({ phase, ratio })
   */
  async function parse(source, options, onProgress) {
    options = options || {};
    var report = onProgress || function () {};
    var src = bufferedSource(source, 8 * 1024 * 1024);

    var magicBytes = await src.read(0, 13);
    if (decodeAscii(magicBytes) !== '#ROSBAG V2.0\n') {
      throw new Error('不是 ROS1 bag 文件（文件头不是 "#ROSBAG V2.0"）');
    }

    var bagHeader = await readRecordHeader(src, 13);
    if (!bagHeader || !bagHeader.fields.index_pos) throw new Error('bag 文件头损坏');
    var indexPos = getU64(bagHeader.fields.index_pos, 0);
    var bodyStart = bagHeader.next;
    if (!(indexPos > bodyStart && indexPos <= src.size)) indexPos = src.size;

    report({ phase: 'index', ratio: 0.02 });

    // 读取尾部：chunk_info 记录 + connection 记录
    var tail = await src.read(indexPos, src.size - indexPos);
    var chunkIndex = {}; // chunk_pos -> [connId...]
    var connStats = {};  // connId -> { count, start, end }
    var connections = [];
    var tp = 0;
    while (tp + 8 <= tail.length) {
      var hl = getU32(tail, tp);
      var fields = parseHeaderFields(tail.subarray(tp + 4, tp + 4 + hl));
      var dl = getU32(tail, tp + 4 + hl);
      var dOff = tp + 8 + hl;
      if (dOff + dl > tail.length) break;
      var op = fields.op ? fields.op[0] : -1;
      if (op === OP_CHUNK_INFO) {
        var chunkPos = getU64(fields.chunk_pos, 0);
        var connsHere = [];
        for (var e = dOff; e + 8 <= dOff + dl; e += 8) {
          var cid = getU32(tail, e);
          var cnt = getU32(tail, e + 4);
          if (cnt > 0) connsHere.push(cid);
          var st = connStats[cid] || (connStats[cid] = { count: 0, start: Infinity, end: -Infinity });
          st.count += cnt;
          var cStart = getTime(fields.start_time, 0);
          var cEnd = getTime(fields.end_time, 0);
          if (cStart < st.start) st.start = cStart;
          if (cEnd > st.end) st.end = cEnd;
        }
        chunkIndex[chunkPos] = connsHere;
      } else if (op === OP_CONN) {
        var connId = getU32(fields.conn, 0);
        var ch = parseHeaderFields(tail.subarray(dOff, dOff + dl));
        connections.push({
          id: connId,
          topic: ch.topic ? decodeAscii(ch.topic) : '',
          type: ch.type ? decodeAscii(ch.type) : '',
          md5sum: ch.md5sum ? decodeAscii(ch.md5sum) : '',
          definition: ch.message_definition ? decodeUtf8(ch.message_definition) : ''
        });
      }
      tp = dOff + dl;
    }

    connections.sort(function (a, b) { return a.id - b.id; });
    var bagInfo = {
      size: src.size,
      connections: connections.length,
      chunks: Object.keys(chunkIndex).length
    };
    var startTime = Infinity;
    var endTime = -Infinity;
    for (var cid in connStats) {
      if (connStats[cid].start < startTime) startTime = connStats[cid].start;
      if (connStats[cid].end > endTime) endTime = connStats[cid].end;
    }
    if (!isFinite(startTime)) { startTime = 0; endTime = 0; }
    bagInfo.startTime = startTime;
    bagInfo.endTime = endTime;

    for (var ci = 0; ci < connections.length; ci++) {
      var cs = connStats[connections[ci].id];
      connections[ci].messageCount = cs ? cs.count : 0;
      connections[ci].startTime = cs ? cs.start : null;
      connections[ci].endTime = cs ? cs.end : null;
    }

    // 选择 topic
    var conn = null;
    if (options.topic) {
      for (var k2 = 0; k2 < connections.length; k2++) {
        if (connections[k2].topic === options.topic) { conn = connections[k2]; break; }
      }
      if (!conn) throw new Error('bag 中不存在 topic: ' + options.topic);
    } else {
      for (var k3 = 0; k3 < connections.length; k3++) {
        if (connections[k3].topic === '/msg_v_position') { conn = connections[k3]; break; }
      }
      if (!conn) {
        for (var k4 = 0; k4 < connections.length; k4++) {
          if (connections[k4].messageCount > 0) { conn = connections[k4]; break; }
        }
      }
    }
    if (!conn) throw new Error('bag 中没有可解析的 topic');
    if (!conn.definition) throw new Error('topic ' + conn.topic + ' 缺少消息定义，无法解析');

    // 可选的第二路 topic（例如 /msg_decision_path），在同一趟扫描中解析
    var auxConn = null;
    if (options.auxTopic) {
      for (var ka = 0; ka < connections.length; ka++) {
        if (connections[ka].topic === options.auxTopic) { auxConn = connections[ka]; break; }
      }
    }
    var auxDefs = null;
    var auxRoot = null;
    var auxFrames = [];
    var auxSpeedField = options.auxSpeedField || 'speed';
    var auxPathField = options.auxPathField || 'way_point';
    if (auxConn && auxConn.definition) {
      auxDefs = parseDefinition(auxConn.definition, auxConn.type);
      auxRoot = resolveType(auxDefs, auxConn.type, auxConn.type.split('/').pop()) || auxConn.type;
    }

    // 可选的档位 topic（例如 /msg_v_prep 的 gear_num）
    var gearConn = null;
    if (options.gearTopic) {
      for (var kg = 0; kg < connections.length; kg++) {
        if (connections[kg].topic === options.gearTopic) { gearConn = connections[kg]; break; }
      }
    }
    var gearDefs = null;
    var gearRoot = null;
    var gearField = options.gearField || 'gear_num';
    var gearSamples = [];
    if (gearConn && gearConn.definition) {
      gearDefs = parseDefinition(gearConn.definition, gearConn.type);
      gearRoot = resolveType(gearDefs, gearConn.type, gearConn.type.split('/').pop()) || gearConn.type;
    }

    var defs = parseDefinition(conn.definition, conn.type);
    var rootType = resolveType(defs, conn.type, conn.type.split('/').pop());
    if (!rootType) rootType = conn.type;
    if (!defs[rootType]) throw new Error('消息定义解析失败: ' + conn.type);

    report({ phase: 'scan', ratio: 0.05 });

    var times = [];
    var fieldNames = null;
    var series = null;
    var timeMode = 'header';
    var hasHeaderStamp = false;
    var pos = bodyStart;
    var decompressFail = false;
    var scanned = 0;
    var totalChunks = Object.keys(chunkIndex).length || 1;

    while (pos < indexPos) {
      var h = await readRecordHeader(src, pos);
      if (!h) break;
      var op2 = h.fields.op ? h.fields.op[0] : -1;
      if (op2 === OP_CHUNK) {
        var need = false;
        var list = chunkIndex[pos];
        if (list) {
          for (var li = 0; li < list.length; li++) {
            if (list[li] === conn.id ||
                (auxConn && list[li] === auxConn.id) ||
                (gearConn && list[li] === gearConn.id)) { need = true; break; }
          }
        }
        if (need) {
          var compression = h.fields.compression ? decodeAscii(h.fields.compression) : 'none';
          if (compression !== 'none') {
            throw new Error('该 bag 使用了 ' + compression + ' 压缩，当前版本只支持未压缩的 bag');
          }
          var chunkData = await src.read(h.dataOffset, h.dataLength);
          var cp = 0;
          var clen = chunkData.length;
          while (cp + 8 <= clen) {
            var ihl = getU32(chunkData, cp);
            if (cp + 8 + ihl > clen) break;
            var ifields = parseHeaderFields(chunkData.subarray(cp + 4, cp + 4 + ihl));
            var idl = getU32(chunkData, cp + 4 + ihl);
            var idOff = cp + 8 + ihl;
            if (idOff + idl > clen) break;
            if (ifields.op && ifields.op[0] === OP_MSG) {
              var mconn = getU32(ifields.conn, 0);
              if (mconn === conn.id) {
                var sec = getU32(ifields.time, 0);
                var nsec = getU32(ifields.time, 4);
                var bagTime = sec + nsec * 1e-9;
                var msgBytes = chunkData.subarray(idOff, idOff + idl);
                var dv = viewOf(msgBytes);
                var obj = {};
                decodeStruct(defs, rootType, dv, 0, obj);
                if (fieldNames === null) fieldNames = collectNumericFields(obj, '', []);
                if (!series) {
                  series = {};
                  for (var fi = 0; fi < fieldNames.length; fi++) series[fieldNames[fi]] = [];
                }
                var stamp = obj.header && typeof obj.header.stamp === 'number' ? obj.header.stamp : 0;
                if (stamp > 0) hasHeaderStamp = true;
                times.push(stamp > 0 ? stamp : bagTime);
                for (var fj = 0; fj < fieldNames.length; fj++) {
                  var fname = fieldNames[fj];
                  var fv = lookupPath(obj, fname);
                  series[fname].push(typeof fv === 'number' ? fv : (typeof fv === 'boolean' ? (fv ? 1 : 0) : NaN));
                }
              } else if (auxConn && mconn === auxConn.id && auxDefs) {
                var aBagTime = getU32(ifields.time, 0) + getU32(ifields.time, 4) * 1e-9;
                var aDv = viewOf(chunkData.subarray(idOff, idOff + idl));
                var aObj = {};
                decodeStruct(auxDefs, auxRoot, aDv, 0, aObj);
                var pts = lookupPath(aObj, auxPathField);
                if (pts && pts.length) {
                  var m = pts.length;
                  var xs = new Float64Array(m);
                  var ys = new Float64Array(m);
                  var sp = new Float64Array(m);
                  for (var pi = 0; pi < m; pi++) {
                    var wp = pts[pi];
                    xs[pi] = wp.x;
                    ys[pi] = wp.y;
                    var sv = wp[auxSpeedField];
                    if (sv === undefined) sv = wp.limiting_speed;
                    if (sv === undefined) sv = wp.speed;
                    sp[pi] = typeof sv === 'number' ? sv : NaN;
                  }
                  auxFrames.push({
                    t: aBagTime,
                    local: !!aObj.plan_in_vehicle_frame,
                    xs: xs,
                    ys: ys,
                    speeds: sp
                  });
                }
              } else if (gearConn && mconn === gearConn.id && gearDefs) {
                var gBagTime = getU32(ifields.time, 0) + getU32(ifields.time, 4) * 1e-9;
                var gDv = viewOf(chunkData.subarray(idOff, idOff + idl));
                var gObj = {};
                decodeStruct(gearDefs, gearRoot, gDv, 0, gObj);
                var gVal = lookupPath(gObj, gearField);
                var gStamp = gObj.header && typeof gObj.header.stamp === 'number' ? gObj.header.stamp : 0;
                gearSamples.push({
                  t: gStamp > 0 ? gStamp : gBagTime,
                  gear: typeof gVal === 'number' ? gVal : NaN
                });
              }
            }
            cp = idOff + idl;
          }
        }
        scanned++;
        if ((scanned & 7) === 0 || scanned === totalChunks) {
          report({ phase: 'scan', ratio: 0.05 + 0.9 * (pos - bodyStart) / (indexPos - bodyStart) });
        }
      }
      pos = h.next;
      if (pos > src.size) break;
    }

    if (!fieldNames) throw new Error('在 topic ' + conn.topic + ' 中未解析到消息');
    timeMode = hasHeaderStamp ? 'header' : 'bag';

    // 时间统一为相对 bag 起点的秒数
    var t0 = bagInfo.startTime || times[0];
    var n = times.length;
    var relTimes = new Float64Array(n);
    for (var ti = 0; ti < n; ti++) relTimes[ti] = times[ti] - t0;

    var outSeries = {};
    for (var fk in series) {
      var arr = series[fk];
      var fa = new Float64Array(n);
      for (var ai = 0; ai < n; ai++) fa[ai] = arr[ai];
      outSeries[fk] = fa;
    }

    report({ phase: 'done', ratio: 1 });

    var aux = null;
    if (auxConn) {
      auxFrames.sort(function (a, b) { return a.t - b.t; });
      var auxTimes = new Float64Array(auxFrames.length);
      for (var at = 0; at < auxFrames.length; at++) auxTimes[at] = auxFrames[at].t - t0;
      aux = {
        topic: auxConn.topic,
        type: auxConn.type,
        count: auxFrames.length,
        speedField: auxSpeedField,
        pathField: auxPathField,
        times: auxTimes,
        frames: auxFrames
      };
    }

    var gear = null;
    if (gearConn) {
      gearSamples.sort(function (a, b) { return a.t - b.t; });
      var gearTimes = new Float64Array(gearSamples.length);
      var gearValues = new Float64Array(gearSamples.length);
      for (var gt = 0; gt < gearSamples.length; gt++) {
        gearTimes[gt] = gearSamples[gt].t - t0;
        gearValues[gt] = gearSamples[gt].gear;
      }
      gear = {
        topic: gearConn.topic,
        type: gearConn.type,
        field: gearField,
        count: gearSamples.length,
        times: gearTimes,
        values: gearValues
      };
    }

    return {
      bag: bagInfo,
      connections: connections,
      topic: { id: conn.id, name: conn.topic, type: conn.type, count: n },
      fields: fieldNames,
      times: relTimes,
      values: outSeries,
      timeMode: timeMode,
      t0: t0,
      aux: aux,
      gear: gear
    };
  }

  function lookupPath(obj, path) {
    var parts = path.split('.');
    var cur = obj;
    for (var i = 0; i < parts.length; i++) {
      if (cur == null) return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }

  global.RosBag = {
    parse: parse,
    decodeAscii: decodeAscii
  };
})(typeof window !== 'undefined' ? window : (typeof global !== 'undefined' ? global : this));
