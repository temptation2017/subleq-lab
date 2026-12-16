// 用无头 Chrome 打开页面，逐个运行示例并检查输出和控制台错误
// 用法：node scripts/browser-check.mjs [页面地址]
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const pageUrl = process.argv[2] || pathToFileURL(resolve('index.html')).href;
const chrome = process.env.CHROME || 'google-chrome';
const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), 'subleq-chrome-'));
const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`, '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getTarget() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page;
    } catch {}
    await sleep(200);
  }
  throw new Error('无法连接无头 Chrome');
}

const target = await getTarget();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const pending = new Map();
const problems = [];
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  if (msg.method === 'Runtime.exceptionThrown') problems.push('未捕获异常：' + JSON.stringify(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
  if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) problems.push('控制台 ' + msg.params.type);
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') problems.push('日志错误：' + msg.params.entry.text + ' ' + (msg.params.entry.url || ''));
});
function send(method, params = {}) {
  return new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
}
async function evaluate(expr) {
  const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (res.result.exceptionDetails) throw new Error(res.result.exceptionDetails.text);
  return res.result.result.value;
}

await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');
await send('Page.navigate', { url: pageUrl });
await sleep(1500);

const cases = [
  ['hello', '', '你好，SUBLEQ！\n'],
  ['add', '12 30', '42'],
  ['add', '-7 3', '-4'],
  ['echo', '回显 abc', '回显 abc'],
  ['reverse', '你好，SUBLEQ', [...'你好，SUBLEQ'].reverse().join('')],
  ['reverse', 'abcd 你好', '好你 dcba'],
  ['multiply', '6 7', '42\n'],
  ['fibonacci', '', '0 1 1 2 3 5 8 13 21 34 55 89 144 233 377 \n'],
];

let failed = 0;
for (const [ex, input, expected] of cases) {
  await evaluate(`document.querySelector('[data-example="${ex}"]').click()`);
  await evaluate(`document.getElementById('input').value = ${JSON.stringify(input)}`);
  await evaluate(`document.getElementById('speed').value = 100; document.getElementById('btn-reset').click(); document.getElementById('limit').value = 10000000; document.getElementById('btn-run').click()`);
  let status = '';
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    status = await evaluate(`document.getElementById('status').textContent`);
    if (status.startsWith('已停机') || status.startsWith('运行出错')) break;
  }
  const out = await evaluate(`document.getElementById('output').textContent`);
  const ok = out === expected && status.startsWith('已停机');
  if (!ok) failed++;
  console.log(`${ok ? '通过' : '失败'} 示例 ${ex} 输入 ${JSON.stringify(input)} 输出 ${JSON.stringify(out)} 状态：${status}`);
}

// 错误提示带行号
await evaluate(`document.getElementById('source').value = 'loop: a b\\n  x y z\\nloop: 1 2 3'; document.getElementById('btn-load').click()`);
const errs = await evaluate(`document.getElementById('errors').textContent`);
console.log('错误提示：' + errs);
if (!/第 1 行/.test(errs) || !/第 3 行/.test(errs)) { failed++; console.log('失败 错误提示缺少行号'); }

// 单步后 IP 变化
await evaluate(`document.querySelector('[data-example="hello"]').click(); document.getElementById('btn-step').click()`);
const ip = await evaluate(`document.getElementById('ip').textContent`);
const steps = await evaluate(`document.getElementById('steps').textContent`);
console.log(`单步后 IP=${ip} 步数=${steps}`);
if (steps !== '1') { failed++; console.log('失败 单步计数不对'); }

// 死循环能被步数上限拦住
await evaluate(`document.getElementById('source').value = 'Z Z 0\\nZ: .word 0'; document.getElementById('speed').value = 100; document.getElementById('btn-load').click(); document.getElementById('limit').value = 200000; document.getElementById('btn-run').click()`);
for (let i = 0; i < 100; i++) {
  await sleep(200);
  if (!(await evaluate(`document.getElementById('status').textContent`)).startsWith('运行中')) break;
}
const loopStatus = await evaluate(`document.getElementById('status').textContent`);
console.log('死循环状态：' + loopStatus);
if (!loopStatus.includes('步数上限')) { failed++; console.log('失败 死循环未被上限拦住'); }

// 手机宽度下无横向溢出
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await sleep(300);
const overflow = await evaluate(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
console.log('手机宽度横向溢出像素：' + overflow);
if (overflow > 0) { failed++; console.log('失败 手机宽度出现横向滚动'); }

if (process.env.SCREENSHOT) {
  await send('Emulation.clearDeviceMetricsOverride');
  await evaluate(`document.querySelector('[data-example="reverse"]').click(); document.getElementById('speed').value = 100; document.getElementById('limit').value = 10000000; document.getElementById('btn-run').click()`);
  await sleep(1500);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  const { writeFileSync } = await import('node:fs');
  writeFileSync(process.env.SCREENSHOT, Buffer.from(shot.result.data, 'base64'));
  console.log('截图已保存：' + process.env.SCREENSHOT);
}

console.log('控制台问题：' + (problems.length ? problems.join(' | ') : '无'));
if (problems.length) failed++;
ws.close();
proc.kill();
console.log(failed ? `共 ${failed} 项失败` : '全部通过');
process.exit(failed ? 1 : 0);
