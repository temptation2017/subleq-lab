// SUBLEQ 汇编器与虚拟机核心，浏览器和 Node 共用。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Subleq = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var IO = -1; // 特殊地址：输入/输出
  var DEFAULT_MEMORY = 1024;
  var MAX_MEMORY = 65536;

  var ESCAPES = { n: 10, t: 9, r: 13, '0': 0, '\\': 92, "'": 39, '"': 34 };

  function err(line, message) {
    return { line: line, message: message };
  }

  // 把一行拆成记号，去掉注释，保留字符串/字符字面量
  function tokenize(text, lineNo, errors) {
    var tokens = [];
    var i = 0;
    var n = text.length;
    while (i < n) {
      var ch = text[i];
      if (ch === ' ' || ch === '\t' || ch === ',' || ch === '\r') { i++; continue; }
      if (ch === ';' || ch === '#') break;
      if (ch === '"' || ch === "'") {
        var quote = ch;
        var start = i;
        i++;
        var closed = false;
        while (i < n) {
          if (text[i] === '\\' && i + 1 < n) { i += 2; continue; }
          if (text[i] === quote) { closed = true; i++; break; }
          i++;
        }
        if (!closed) {
          errors.push(err(lineNo, (quote === '"' ? '字符串' : '字符') + '字面量没有结束的引号'));
          return tokens;
        }
        tokens.push({ text: text.slice(start, i), col: start });
        continue;
      }
      var s = i;
      while (i < n && ' \t,\r;#'.indexOf(text[i]) === -1 && text[i] !== '"' && text[i] !== "'") i++;
      tokens.push({ text: text.slice(s, i), col: s });
    }
    return tokens;
  }

  // 解析字符或字符串字面量内容，返回码点数组；出错返回字符串
  function parseLiteral(body) {
    var out = [];
    var chars = Array.from(body);
    for (var i = 0; i < chars.length; i++) {
      var c = chars[i];
      if (c === '\\') {
        if (i + 1 >= chars.length) return '反斜杠后面缺少转义字符';
        var e = chars[++i];
        if (Object.prototype.hasOwnProperty.call(ESCAPES, e)) { out.push(ESCAPES[e]); continue; }
        if (e === 'u') {
          var hex = chars.slice(i + 1, i + 5).join('');
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return '\\u 后面需要 4 位十六进制数';
          out.push(parseInt(hex, 16));
          i += 4;
          continue;
        }
        return '不支持的转义字符 \\' + e;
      }
      out.push(c.codePointAt(0));
    }
    return out;
  }

  function isIdent(s) {
    return /^[A-Za-z_.][A-Za-z0-9_.]*$/.test(s) && s !== '.' && s.charAt(0) !== '.';
  }

  function isNumber(s) {
    return /^[+-]?\d+$/.test(s) || /^[+-]?0[xX][0-9a-fA-F]+$/.test(s);
  }

  function parseNumber(s) {
    var neg = s.charAt(0) === '-';
    var body = /^[+-]/.test(s) ? s.slice(1) : s;
    var v = /^0[xX]/.test(body) ? parseInt(body.slice(2), 16) : parseInt(body, 10);
    return neg ? -v : v;
  }

  // 解析操作数：数字、字符、标签、标签±偏移、$、$±偏移，可整体加括号
  function parseOperand(tok, labels, currentAddr, lineNo, errors, allowString) {
    var t = tok.text;
    if (t.length >= 2 && t.charAt(0) === '(' && t.charAt(t.length - 1) === ')') {
      t = t.slice(1, -1).trim();
    }
    if (t.charAt(0) === '"' && t.charAt(t.length - 1) === '"' && t.length >= 2) {
      if (!allowString) {
        errors.push(err(lineNo, '字符串只能用在 .word 中'));
        return null;
      }
      var sv = parseLiteral(t.slice(1, -1));
      if (typeof sv === 'string') { errors.push(err(lineNo, sv)); return null; }
      return { kind: 'values', values: sv };
    }
    if (t.charAt(0) === "'" && t.charAt(t.length - 1) === "'" && t.length >= 2) {
      var cv = parseLiteral(t.slice(1, -1));
      if (typeof cv === 'string') { errors.push(err(lineNo, cv)); return null; }
      if (cv.length !== 1) {
        errors.push(err(lineNo, "字符字面量只能包含一个字符，多个字符请用双引号字符串"));
        return null;
      }
      return { kind: 'values', values: [cv[0]] };
    }
    if (isNumber(t)) {
      var num = parseNumber(t);
      if (!Number.isSafeInteger(num)) { errors.push(err(lineNo, '数字超出范围：' + t)); return null; }
      return { kind: 'values', values: [num] };
    }
    // 标签或 $ 加可选偏移
    var m = /^([^\s+-]+)\s*(?:([+-])\s*(\d+|0[xX][0-9a-fA-F]+))?$/.exec(t);
    if (!m) {
      errors.push(err(lineNo, '无法识别的操作数：' + tok.text));
      return null;
    }
    var base = m[1];
    var offset = 0;
    if (m[2]) offset = (m[2] === '-' ? -1 : 1) * parseNumber(m[3]);
    if (base === '$') return { kind: 'values', values: [currentAddr + offset] };
    if (!isIdent(base)) {
      errors.push(err(lineNo, '无法识别的操作数：' + tok.text));
      return null;
    }
    if (!Object.prototype.hasOwnProperty.call(labels, base)) {
      errors.push(err(lineNo, '未定义的标签：' + base));
      return null;
    }
    return { kind: 'values', values: [labels[base] + offset] };
  }

  /**
   * 汇编源代码。
   * 返回 { ok, memory, labels, lines, errors, wordLines }
   * lines: 每个源码行对应的 { line, addr, words }，用于列表展示
   */
  function assemble(source, options) {
    options = options || {};
    var memSize = options.memorySize || DEFAULT_MEMORY;
    var errors = [];
    var srcLines = String(source).replace(/^\uFEFF/, '').split('\n');
    var labels = Object.create(null);
    var labelLines = Object.create(null);
    var parsed = []; // 每行：{ line, labels:[], kind:'ins'|'word'|null, operands:[] }
    var addr = 0;

    // 第一遍：拆行、收集标签、计算地址
    for (var li = 0; li < srcLines.length; li++) {
      var lineNo = li + 1;
      var toks = tokenize(srcLines[li], lineNo, errors);
      var item = { line: lineNo, addr: addr, kind: null, operands: [], size: 0, labelNames: [] };
      while (toks.length) {
        var t = toks[0].text;
        if (t.length > 1 && t.charAt(t.length - 1) === ':') {
          var name = t.slice(0, -1);
          if (!isIdent(name)) {
            errors.push(err(lineNo, '标签名不合法：' + name));
          } else if (Object.prototype.hasOwnProperty.call(labels, name)) {
            errors.push(err(lineNo, '标签重复定义：' + name + '（第 ' + labelLines[name] + ' 行已定义）'));
          } else {
            labels[name] = addr;
            labelLines[name] = lineNo;
          }
          item.labelNames.push(name);
          toks.shift();
          continue;
        }
        break;
      }
      if (toks.length) {
        var head = toks[0].text;
        if (head.charAt(0) === '.') {
          if (head.toLowerCase() !== '.word') {
            errors.push(err(lineNo, '未知的伪指令：' + head + '，目前只支持 .word'));
          }
          toks.shift();
          item.kind = 'word';
          item.operands = toks;
          if (!toks.length) errors.push(err(lineNo, '.word 后面至少要有一个数据'));
          // 先估算大小，字符串长度在第二遍确定
          var size = 0;
          for (var k = 0; k < toks.length; k++) {
            var tx = toks[k].text;
            if (tx.charAt(0) === '"') {
              var lit = parseLiteral(tx.slice(1, -1));
              size += typeof lit === 'string' ? 0 : lit.length;
            } else size += 1;
          }
          item.size = size;
        } else {
          item.kind = 'ins';
          item.operands = toks;
          item.size = 3;
          if (toks.length < 2) {
            errors.push(err(lineNo, '指令至少需要 2 个操作数 a b（第三个 c 可省略）'));
          } else if (toks.length > 3) {
            errors.push(err(lineNo, '指令最多 3 个操作数，实际有 ' + toks.length + ' 个'));
          }
        }
      }
      addr += item.size;
      parsed.push(item);
    }

    var programLength = addr;
    if (programLength > memSize) {
      if (programLength > MAX_MEMORY) {
        errors.push(err(srcLines.length, '程序太长（' + programLength + ' 个字），超过上限 ' + MAX_MEMORY));
      }
      memSize = Math.min(MAX_MEMORY, Math.max(memSize, programLength));
    }

    // 第二遍：生成内存
    var memory = new Array(memSize).fill(0);
    var wordLines = new Array(memSize).fill(0);
    var lines = [];
    for (var pi = 0; pi < parsed.length; pi++) {
      var it = parsed[pi];
      var words = [];
      if (it.kind === 'ins') {
        if (it.operands.length >= 2 && it.operands.length <= 3) {
          for (var oi = 0; oi < it.operands.length; oi++) {
            var r = parseOperand(it.operands[oi], labels, it.addr + oi, it.line, errors, false);
            words.push(r ? r.values[0] : 0);
          }
          if (it.operands.length === 2) words.push(it.addr + 3);
        }
      } else if (it.kind === 'word') {
        var waddr = it.addr;
        for (var wi = 0; wi < it.operands.length; wi++) {
          var rw = parseOperand(it.operands[wi], labels, waddr, it.line, errors, true);
          if (rw) {
            for (var vi = 0; vi < rw.values.length; vi++) words.push(rw.values[vi]);
            waddr += rw.values.length;
          } else {
            words.push(0);
            waddr += 1;
          }
        }
      }
      for (var mi = 0; mi < words.length; mi++) {
        var a = it.addr + mi;
        if (a < memSize) {
          memory[a] = words[mi];
          wordLines[a] = it.line;
        }
      }
      if (it.kind || it.labelNames.length) {
        lines.push({ line: it.line, addr: it.addr, kind: it.kind, words: words, labels: it.labelNames });
      }
    }

    errors.sort(function (x, y) { return x.line - y.line; });
    return {
      ok: errors.length === 0,
      memory: memory,
      labels: labels,
      lines: lines,
      errors: errors,
      wordLines: wordLines,
      programLength: programLength,
      memorySize: memSize
    };
  }

  function toCodePoints(str) {
    return Array.from(String(str || '')).map(function (c) { return c.codePointAt(0); });
  }

  /**
   * 创建虚拟机。image 为汇编得到的内存数组。
   */
  function createVM(image, options) {
    options = options || {};
    var vm = {
      mem: image.slice(),
      image: image.slice(),
      ip: 0,
      steps: 0,
      halted: false,
      error: null,
      haltReason: '',
      input: toCodePoints(options.input),
      inputPos: 0,
      inputRaw: String(options.input || ''),
      output: [],       // 输出的码点序列
      outputKinds: [],  // 'char' 或 'num'
      lastIp: -1,
      reads: [],
      writes: [],
      trace: null
    };
    return vm;
  }

  function resetVM(vm, input) {
    vm.mem = vm.image.slice();
    vm.ip = 0;
    vm.steps = 0;
    vm.halted = false;
    vm.error = null;
    vm.haltReason = '';
    if (input !== undefined) vm.inputRaw = String(input);
    vm.input = toCodePoints(vm.inputRaw);
    vm.inputPos = 0;
    vm.output = [];
    vm.outputKinds = [];
    vm.lastIp = -1;
    vm.reads = [];
    vm.writes = [];
    vm.trace = null;
  }

  function fail(vm, msg) {
    vm.error = msg;
    vm.halted = true;
    vm.haltReason = msg;
    return false;
  }

  function halt(vm, reason) {
    vm.halted = true;
    vm.haltReason = reason;
    return true;
  }

  function checkAddr(vm, a, what) {
    if (a < 0 || a >= vm.mem.length) {
      fail(vm, '第 ' + (vm.steps + 1) + ' 步：' + what + '地址 ' + a + ' 超出内存范围 0～' + (vm.mem.length - 1));
      return false;
    }
    return true;
  }

  // 跳过空白，读取可选符号和连续数字；没有数字返回 -1
  function readNumber(vm) {
    var inp = vm.input;
    var i = vm.inputPos;
    while (i < inp.length && (inp[i] === 32 || inp[i] === 9 || inp[i] === 10 || inp[i] === 13)) i++;
    var sign = 1;
    if (i < inp.length && (inp[i] === 45 || inp[i] === 43)) {
      if (inp[i] === 45) sign = -1;
      i++;
    }
    if (i >= inp.length || inp[i] < 48 || inp[i] > 57) {
      vm.inputPos = i;
      return -1;
    }
    var val = 0;
    while (i < inp.length && inp[i] >= 48 && inp[i] <= 57) {
      val = val * 10 + (inp[i] - 48);
      i++;
    }
    vm.inputPos = i;
    return sign * val;
  }

  // 执行一条指令，返回是否继续
  function step(vm) {
    if (vm.halted) return false;
    vm.reads = [];
    vm.writes = [];
    var ip = vm.ip;
    if (ip < 0) return halt(vm, '跳转到负数地址，程序结束');
    if (ip + 2 >= vm.mem.length) return halt(vm, '指令指针超出内存末尾，程序结束');
    vm.lastIp = ip;
    var a = vm.mem[ip], b = vm.mem[ip + 1], c = vm.mem[ip + 2];
    vm.reads.push(ip, ip + 1, ip + 2);
    var next = ip + 3;
    var result;

    if (a === IO && b === IO) {
      vm.steps++;
      return halt(vm, 'a、b 同时为 -1，程序结束');
    }

    if (a === IO) {
      // 输入字符：读一个字符的码点写入 mem[b]，输入用完写 -1
      if (!checkAddr(vm, b, '输入目标')) { vm.steps++; return false; }
      var v = vm.inputPos < vm.input.length ? vm.input[vm.inputPos++] : -1;
      vm.mem[b] = v;
      vm.writes.push(b);
      result = v;
    } else if (a === -2) {
      // 输入数值：从输入中读一个十进制整数写入 mem[b]，读不到写 -1
      if (!checkAddr(vm, b, '输入目标')) { vm.steps++; return false; }
      var nv = readNumber(vm);
      vm.mem[b] = nv;
      vm.writes.push(b);
      result = nv;
    } else if (b === IO || b === -2) {
      // b = -1 按字符输出，b = -2 按十进制数值输出；之后总是顺序执行
      if (!checkAddr(vm, a, '输出源')) { vm.steps++; return false; }
      vm.reads.push(a);
      vm.output.push(vm.mem[a]);
      vm.outputKinds.push(b === IO ? 'char' : 'num');
      result = 1;
    } else {
      if (b < 0) {
        vm.steps++;
        return fail(vm, '第 ' + vm.steps + ' 步：b 操作数 ' + b + ' 不是合法地址（负数只能是 -1 或 -2）');
      }
      if (!checkAddr(vm, a, 'a 操作数') || !checkAddr(vm, b, 'b 操作数')) { vm.steps++; return false; }
      vm.reads.push(a, b);
      result = vm.mem[b] - vm.mem[a];
      vm.mem[b] = result;
      vm.writes.push(b);
    }

    vm.steps++;
    if (result <= 0) {
      if (c < 0) return halt(vm, '跳转到负数地址 ' + c + '，程序结束');
      if (c >= vm.mem.length) return halt(vm, '跳转地址 ' + c + ' 超出内存，程序结束');
      vm.ip = c;
    } else {
      vm.ip = next;
    }
    vm.trace = { ip: ip, a: a, b: b, c: c, result: result };
    return true;
  }

  // 连续执行至多 maxSteps 条，返回实际执行条数
  function run(vm, maxSteps) {
    var n = 0;
    while (n < maxSteps && !vm.halted) {
      step(vm);
      n++;
    }
    return n;
  }

  function outputText(vm) {
    var s = '';
    for (var i = 0; i < vm.output.length; i++) {
      var cp = vm.output[i];
      if (vm.outputKinds[i] === 'num') { s += String(cp); continue; }
      if (cp === 10 || cp === 9) { s += String.fromCodePoint(cp); continue; }
      if (cp < 32 || cp === 127 || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        s += '\\x{' + cp.toString(16) + '}';
        continue;
      }
      s += String.fromCodePoint(cp);
    }
    return s;
  }

  return {
    IO: IO,
    DEFAULT_MEMORY: DEFAULT_MEMORY,
    assemble: assemble,
    createVM: createVM,
    resetVM: resetVM,
    step: step,
    run: run,
    outputText: outputText,
    toCodePoints: toCodePoints
  };
});
