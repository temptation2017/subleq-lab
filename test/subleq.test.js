'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const S = require('../js/subleq.js');
const examples = require('../js/examples.js');

function runSource(src, input = '', max = 1000000) {
  const r = S.assemble(src);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const vm = S.createVM(r.memory, { input });
  S.run(vm, max);
  return { r, vm, out: S.outputText(vm) };
}

function words(src) {
  const r = S.assemble(src);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return r.memory.slice(0, r.programLength);
}

test('汇编：指令、省略第三个操作数、逗号分隔', () => {
  assert.deepEqual(words('3 4 6\n7, 7, 7\n3 4 0'), [3, 4, 6, 7, 7, 7, 3, 4, 0]);
  assert.deepEqual(words('1 2\n3 4'), [1, 2, 3, 3, 4, 6]);
});

test('汇编：标签、前向引用、标签偏移、$', () => {
  const r = S.assemble('Z Z end\nloop: Z Z loop\nend: .word loop+1, loop-1, $\nZ: .word 0');
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.memory.slice(0, 9), [9, 9, 6, 9, 9, 3, 4, 2, 8]);
  assert.equal(r.labels.loop, 3);
  assert.equal(r.labels.end, 6);
});

test('汇编：注释、字符、字符串、转义、十六进制、括号', () => {
  assert.deepEqual(words('; 注释\n# 注释\n.word \'A\' "Hi\\n" 0x10 (-1) ; 行尾注释'), [65, 72, 105, 10, 16, -1]);
  assert.deepEqual(words('.word "a;b#c"'), [97, 59, 98, 35, 99]);
  assert.deepEqual(words('.word "\\u4f60"'), [0x4f60]);
});

test('汇编错误：带行号的中文提示', () => {
  const r = S.assemble([
    'loop: 1 2 3',
    'foo bar',
    '1 2 3 4',
    '5',
    '.word',
    '.byte 1',
    'loop: 0 0 0',
    '.word "未闭合',
    'x: 1%2 3',
  ].join('\n'));
  assert.equal(r.ok, false);
  const byLine = (n) => r.errors.filter((e) => e.line === n).map((e) => e.message).join('|');
  assert.match(byLine(2), /未定义的标签：foo/);
  assert.match(byLine(3), /最多 3 个操作数/);
  assert.match(byLine(4), /至少需要 2 个操作数/);
  assert.match(byLine(5), /\.word 后面至少要有一个数据/);
  assert.match(byLine(6), /未知的伪指令：\.byte/);
  assert.match(byLine(7), /标签重复定义：loop（第 1 行已定义）/);
  assert.match(byLine(8), /没有结束的引号/);
  assert.match(byLine(9), /无法识别的操作数/);
});

test('执行语义：减法结果为正时顺序执行下一条', () => {
  const src = [
    'a b',        // mem[b] = 10 - 3 = 7 > 0，顺序执行下一条
    'p -1',       // 输出 'P'
    'Z Z -1',
    'a: .word 3',
    'b: .word 10',
    'p: .word 80',
    'Z: .word 0',
  ].join('\n');
  const { out, vm, r } = runSource(src);
  assert.equal(out, 'P');
  assert.equal(vm.mem[r.labels.b], 7);
  assert.equal(vm.halted, true);
});

test('执行语义：结果写回 mem[b]，并记录读写单元', () => {
  const r = S.assemble('a b -1\na: .word 4\nb: .word 10');
  const vm = S.createVM(r.memory);
  S.step(vm);
  assert.equal(vm.mem[4], 6);
  assert.deepEqual(vm.writes, [4]);
  assert.ok(vm.reads.includes(3) && vm.reads.includes(4));
  assert.equal(vm.lastIp, 0);
});

test('执行语义：结果小于等于零时跳转', () => {
  const src = [
    'a b eq',     // 5-5=0 <= 0 跳到 eq
    'x -1',
    'eq: y -1',
    'Z Z -1',
    'a: .word 5',
    'b: .word 5',
    'x: .word 88',
    'y: .word 89',
    'Z: .word 0',
  ].join('\n');
  const { out, vm } = runSource(src);
  assert.equal(out, 'Y');
  assert.equal(vm.steps, 3);
});

test('执行语义：结果为负时跳转，为正不跳', () => {
  const mk = (av, bv) => [
    'a b neg',
    'p -1',
    'Z Z -1',
    'neg: n -1',
    'Z Z -1',
    `a: .word ${av}`,
    `b: .word ${bv}`,
    'p: .word 80',
    'n: .word 78',
    'Z: .word 0',
  ].join('\n');
  assert.equal(runSource(mk(9, 3)).out, 'N');
  assert.equal(runSource(mk(3, 9)).out, 'P');
});

test('跳转：跳到 -1 停机，程序末尾自然结束', () => {
  const a = runSource('Z Z -1\nZ: .word 0');
  assert.equal(a.vm.halted, true);
  assert.match(a.vm.haltReason, /负数地址/);
  // 指令指针走到内存末尾时停止
  const rb = S.assemble('.word 7', { memorySize: 1 });
  const vb = S.createVM(rb.memory);
  S.run(vb, 100);
  const b = { vm: vb };
  assert.equal(b.vm.halted, true);
  assert.equal(b.vm.error, null);
  assert.match(b.vm.haltReason, /超出内存末尾/);
});

test('自修改代码：修改指令操作数实现指针移动', () => {
  const src = [
    'out: p -1',     // 输出 p 指向的字符
    'm1 out',        // 第一条指令的 a 操作数 +1
    'Z Z -1',
    'ptr: .word 0',
    'm1: .word -1',
    'Z: .word 0',
    'p: .word 66',
  ].join('\n');
  const r = S.assemble(src);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const vm = S.createVM(r.memory);
  S.step(vm);
  S.step(vm);
  assert.equal(S.outputText(vm), 'B');
  assert.equal(vm.mem[0], r.labels.p + 1);
});

test('输出：b = -1 按字符，b = -2 按数值，输出后顺序执行', () => {
  const { out, vm } = runSource('a -1 -1\nb -2\nc -1\nZ Z -1\na: .word 65\nb: .word 123\nc: .word 10\nZ: .word 0');
  assert.equal(out, 'A123\n');
  assert.deepEqual(vm.outputKinds, ['char', 'num', 'char']);
  assert.equal(vm.halted, true);
});

test('输入：a = -1 按字符读取，读完后为 -1 并跳转', () => {
  const src = [
    'loop: -1 ch done',
    'ch -1',
    'Z Z loop',
    'done: Z Z -1',
    'ch: .word 0',
    'Z: .word 0',
  ].join('\n');
  const { out, vm } = runSource(src, 'Hi 你');
  assert.equal(out, 'Hi 你');
  assert.equal(vm.inputPos, 4);
  assert.equal(runSource(src, '').out, '');
});

test('输入：a = -2 按数值读取，支持负数和多个空白分隔', () => {
  const src = '-2 x\n-2 y\nx -2\nsp -1\ny -2\nZ Z -1\nx: .word 0\ny: .word 0\nsp: .word 32\nZ: .word 0';
  assert.equal(runSource(src, '  12\t-30 ').out, '12 -30');
  assert.equal(runSource(src, '7').out, '7 -1');
});

test('运行错误：地址越界给出中文说明', () => {
  const { vm } = runSource('5000 1 -1');
  assert.equal(vm.halted, true);
  assert.match(vm.error, /超出内存范围/);
  const b = runSource('1 -3 -1');
  assert.match(b.vm.error, /不是合法地址/);
});

test('单步执行与重置', () => {
  const r = S.assemble('a -1\nb -1\nZ Z -1\na: .word 65\nb: .word 66\nZ: .word 0');
  const vm = S.createVM(r.memory, { input: '' });
  S.step(vm);
  assert.equal(vm.steps, 1);
  assert.equal(vm.ip, 3);
  assert.equal(S.outputText(vm), 'A');
  S.run(vm, 100);
  assert.equal(S.outputText(vm), 'AB');
  S.resetVM(vm);
  assert.equal(vm.steps, 0);
  assert.equal(vm.ip, 0);
  assert.equal(S.outputText(vm), '');
  assert.equal(vm.halted, false);
});

test('死循环：run 受步数限制，不会无限执行', () => {
  const r = S.assemble('Z Z 0\nZ: .word 0');
  const vm = S.createVM(r.memory);
  const n = S.run(vm, 5000);
  assert.equal(n, 5000);
  assert.equal(vm.halted, false);
});

const expected = {
  hello: [['', '你好，SUBLEQ！\n']],
  add: [['12 30', '42'], ['-7 3', '-4'], ['100 -100', '0']],
  echo: [['回显 abc', '回显 abc'], ['', '']],
  reverse: [['abcd 你好', '好你 dcba'], ['abc', 'cba'], ['', ''], ['a', 'a']],
  multiply: [['6 7', '42\n'], ['123 45', '5535\n'], ['-4 3', '-12\n'], ['9 0', '0\n']],
  fibonacci: [['', '0 1 1 2 3 5 8 13 21 34 55 89 144 233 377 \n']],
};

test('内置示例至少 4 个，且与 examples/ 目录文件一致', () => {
  assert.ok(examples.length >= 4);
  for (const ex of examples) {
    const file = path.join(__dirname, '..', 'examples', ex.id + '.sq');
    assert.equal(fs.readFileSync(file, 'utf8'), ex.source, ex.id);
  }
});

for (const ex of examples) {
  for (const [input, want] of expected[ex.id] || []) {
    test(`示例「${ex.title}」输入 ${JSON.stringify(input)} 输出正确`, () => {
      const { out, vm } = runSource(ex.source, input);
      assert.equal(vm.error, null);
      assert.equal(vm.halted, true);
      assert.equal(out, want);
    });
  }
}
