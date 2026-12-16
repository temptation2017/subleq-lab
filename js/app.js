// 页面交互：装载、单步、运行、暂停、重置，以及内存表渲染
(function () {
  'use strict';

  var S = window.Subleq;
  var examples = window.SUBLEQ_EXAMPLES || [];

  var $ = function (id) { return document.getElementById(id); };
  var sourceEl = $('source');
  var inputEl = $('input');
  var errorsEl = $('errors');
  var statusEl = $('status');
  var outputEl = $('output');
  var codesEl = $('codes');
  var memBody = $('mem').querySelector('tbody');
  var speedEl = $('speed');
  var limitEl = $('limit');
  var showAllEl = $('show-all');
  var btn = {
    load: $('btn-load'), step: $('btn-step'), run: $('btn-run'),
    pause: $('btn-pause'), reset: $('btn-reset')
  };

  var asm = null;          // 最近一次汇编结果
  var vm = null;
  var loadedSource = '';
  var running = false;
  var timer = null;
  var labelAt = {};        // 地址 -> 标签名
  var rows = [];           // 内存表行缓存
  var renderedCount = 0;
  var prevMem = [];
  var maxTouched = 0;

  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.className = 'status' + (kind ? ' ' + kind : '');
  }

  function showErrors(errors) {
    errorsEl.innerHTML = '';
    errors.forEach(function (e) {
      var li = document.createElement('li');
      li.textContent = '第 ' + e.line + ' 行：' + e.message;
      errorsEl.appendChild(li);
    });
  }

  // 速度 0～100 映射到每秒步数
  function stepsPerSecond() {
    var v = Number(speedEl.value);
    return Math.round(Math.pow(10, v / 25)); // 1 ～ 10000
  }

  function updateSpeedLabel() {
    var sps = stepsPerSecond();
    $('speed-label').textContent = sps >= 10000 ? '最快' : sps + ' 步/秒';
  }

  function stepLimit() {
    var n = parseInt(limitEl.value, 10);
    return n > 0 ? n : 10000000;
  }

  function charOf(v) {
    if (v === 10) return '\\n';
    if (v === 9) return '\\t';
    if (v === 13) return '\\r';
    if (v === 32) return '␣';
    if (v === 0) return '\\0';
    if (v < 32 || (v >= 127 && v < 160) || v > 0x10ffff || (v >= 0xd800 && v <= 0xdfff)) return '';
    return String.fromCodePoint(v);
  }

  function buildLabelMap() {
    labelAt = {};
    if (!asm) return;
    Object.keys(asm.labels).forEach(function (name) {
      var a = asm.labels[name];
      labelAt[a] = labelAt[a] ? labelAt[a] + ', ' + name : name;
    });
  }

  function visibleCount() {
    if (!vm) return 0;
    if (showAllEl.checked) return vm.mem.length;
    var end = Math.max(asm.programLength, maxTouched + 1) + 8;
    return Math.min(vm.mem.length, Math.max(end, 16));
  }

  function renderMemory(force) {
    if (!vm) { memBody.innerHTML = ''; rows = []; renderedCount = 0; return; }
    var count = visibleCount();
    if (force || count !== renderedCount) {
      memBody.innerHTML = '';
      rows = [];
      for (var i = 0; i < count; i++) {
        var tr = document.createElement('tr');
        var cells = [];
        for (var k = 0; k < 5; k++) {
          var td = document.createElement('td');
          tr.appendChild(td);
          cells.push(td);
        }
        cells[0].className = 'addr';
        cells[0].textContent = i;
        cells[2].className = 'num';
        memBody.appendChild(tr);
        rows.push({ tr: tr, cells: cells });
      }
      renderedCount = count;
      prevMem = [];
    }

    var ipStart = vm.halted ? -1 : vm.ip;
    var reads = vm.reads, writes = vm.writes;
    for (var r = 0; r < count; r++) {
      var row = rows[r];
      var v = vm.mem[r];
      if (prevMem[r] !== v || force) {
        row.cells[1].textContent = labelAt[r] || '';
        row.cells[2].textContent = v;
        row.cells[3].textContent = charOf(v);
        row.cells[4].textContent = asm.wordLines[r] ? asm.wordLines[r] : '';
        if (prevMem[r] !== undefined && prevMem[r] !== v) row.cells[2].classList.add('changed');
        prevMem[r] = v;
      }
      var cls = '';
      if (writes.indexOf(r) !== -1) cls = 'wr';
      else if (reads.indexOf(r) !== -1 && !(ipStart >= 0 && r >= ipStart && r < ipStart + 3)) cls = 'rd';
      if (ipStart >= 0 && r >= ipStart && r < ipStart + 3) cls = cls ? 'ip ' + cls : 'ip';
      if (vm.halted && r >= vm.lastIp && r < vm.lastIp + 3 && vm.lastIp >= 0) cls = cls ? cls + ' ip' : 'ip';
      if (row.tr.className !== cls) row.tr.className = cls;
    }
  }

  function renderIO() {
    if (!vm) { outputEl.textContent = ''; codesEl.textContent = ''; return; }
    outputEl.textContent = S.outputText(vm);
    outputEl.scrollTop = outputEl.scrollHeight;
    var codes = vm.output.map(function (v, i) {
      return vm.outputKinds[i] === 'num' ? v + '(数值)' : String(v);
    });
    if (codes.length > 200) codes = codes.slice(codes.length - 200);
    codesEl.textContent = codes.length ? '输出码点：' + codes.join(' ') : '';
    $('consumed').textContent = vm.inputPos + ' / ' + vm.input.length;
  }

  function renderStats() {
    $('steps').textContent = vm ? vm.steps : 0;
    if (!vm) $('ip').textContent = '-';
    else $('ip').textContent = vm.halted ? vm.ip + '（已停止，最后执行 ' + vm.lastIp + '）' : String(vm.ip);
  }

  function render(force) {
    renderMemory(force);
    renderIO();
    renderStats();
    updateButtons();
  }

  function updateButtons() {
    var loaded = !!vm;
    var stopped = !loaded || vm.halted;
    btn.step.disabled = stopped || running;
    btn.run.disabled = stopped || running;
    btn.pause.disabled = !running;
    btn.reset.disabled = !loaded;
    sourceEl.readOnly = running;
  }

  function noteTouched() {
    vm.reads.concat(vm.writes).forEach(function (a) { if (a > maxTouched) maxTouched = a; });
    if (vm.lastIp + 2 > maxTouched) maxTouched = vm.lastIp + 2;
  }

  function describeStop() {
    if (vm.error) return { text: '运行出错：' + vm.error, kind: 'error' };
    if (vm.halted) return { text: '已停机：' + vm.haltReason + '。共执行 ' + vm.steps + ' 步。', kind: 'halted' };
    return null;
  }

  function load() {
    pause(true);
    var result = S.assemble(sourceEl.value);
    showErrors(result.errors);
    if (!result.ok) {
      setStatus('汇编失败，共 ' + result.errors.length + ' 个错误，请按行号修改。', 'error');
      return false;
    }
    asm = result;
    loadedSource = sourceEl.value;
    vm = S.createVM(result.memory, { input: inputEl.value });
    maxTouched = result.programLength - 1;
    buildLabelMap();
    setStatus('汇编成功，已装载 ' + result.programLength + ' 个字，内存共 ' + result.memorySize + ' 个字。');
    render(true);
    return true;
  }

  // 源码改过后，单步或运行前自动重新汇编
  function ensureLoaded() {
    if (!vm || sourceEl.value !== loadedSource) return load();
    return true;
  }

  function stepOnce() {
    if (!ensureLoaded() || vm.halted) return;
    S.step(vm);
    noteTouched();
    var stop = describeStop();
    if (stop) setStatus(stop.text, stop.kind);
    else setStatus('已单步执行 1 条指令。');
    render();
  }

  function pause(silent) {
    if (timer) { clearTimeout(timer); timer = null; }
    if (running) {
      running = false;
      if (!silent && vm) setStatus('已暂停，共执行 ' + vm.steps + ' 步。');
    }
    updateButtons();
  }

  function runLoop() {
    if (!running || !vm) return;
    var sps = stepsPerSecond();
    // 每帧最多执行的步数：慢速时按时间间隔走一步，快速时批量执行
    var batch, delay;
    if (sps <= 20) { batch = 1; delay = Math.round(1000 / sps); }
    else { batch = Math.max(1, Math.round(sps / 30)); delay = 33; }

    var limit = stepLimit();
    var t0 = performance.now();
    var n = 0;
    while (n < batch && !vm.halted && vm.steps < limit) {
      S.step(vm);
      n++;
      // 批量执行时也限制单帧耗时，避免页面卡住
      if ((n & 1023) === 0 && performance.now() - t0 > 20) break;
    }
    noteTouched();

    var stop = describeStop();
    if (stop) {
      running = false;
      setStatus(stop.text, stop.kind);
      render();
      return;
    }
    if (vm.steps >= limit) {
      running = false;
      setStatus('已达到步数上限 ' + limit + '，自动暂停。可能是死循环，可调大上限或重置。', 'error');
      render();
      return;
    }
    render();
    timer = setTimeout(runLoop, delay);
  }

  function run() {
    if (!ensureLoaded() || vm.halted) return;
    running = true;
    setStatus('运行中……');
    updateButtons();
    runLoop();
  }

  function reset() {
    pause(true);
    if (!vm) return;
    if (sourceEl.value !== loadedSource) { load(); return; }
    S.resetVM(vm, inputEl.value);
    maxTouched = asm.programLength - 1;
    setStatus('已重置到装载时的状态。');
    render(true);
  }

  function loadExample(ex) {
    pause(true);
    sourceEl.value = ex.source;
    inputEl.value = ex.input;
    sourceEl.scrollTop = 0;
    load();
    setStatus('已载入示例「' + ex.title + '」，汇编成功。点“连续运行”或“单步”开始。');
  }

  examples.forEach(function (ex) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = ex.title;
    b.dataset.example = ex.id;
    b.addEventListener('click', function () { loadExample(ex); });
    $('examples').appendChild(b);
  });

  btn.load.addEventListener('click', load);
  btn.step.addEventListener('click', stepOnce);
  btn.run.addEventListener('click', run);
  btn.pause.addEventListener('click', function () { pause(false); render(); });
  btn.reset.addEventListener('click', reset);
  speedEl.addEventListener('input', updateSpeedLabel);
  showAllEl.addEventListener('change', function () { render(true); });
  sourceEl.addEventListener('keydown', function (e) {
    if (e.key === 'Tab') {
      e.preventDefault();
      var s = sourceEl.selectionStart, t = sourceEl.selectionEnd;
      sourceEl.setRangeText('    ', s, t, 'end');
    }
  });

  updateSpeedLabel();
  if (examples.length) loadExample(examples[0]);
  else updateButtons();
})();
