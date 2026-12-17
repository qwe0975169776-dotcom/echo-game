// Playwright 前端測試（第 2 版）：攔截 script.google.com 轉給模擬伺服器，測畫面不用捲動、完整流程
// 執行：NODE_PATH=/opt/npm-tools/node_modules node tests/ui-test.js
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { makeEnv, loadLoader, codeSrc, call } = require('./gas-mock');

const ROOT = path.join(__dirname, '..');
const SHOTS = process.env.SHOTS || path.join(__dirname, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

// 模擬 Apps Script
const env = makeEnv(); env.github.code = codeSrc();
const gas = loadLoader(env, 'SHEET_TEST', '1234');
gas['一次設定']();
const net = { online: true, dropAfter: 0, newerVersion: 0 };

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/echo-game\//, '/').replace(/\/$/, '/index.html'));
  if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  let body = fs.readFileSync(f);
  if (net.newerVersion && /vcheck=/.test(req.url)) body = Buffer.from(body.toString().replace(/const APP_VERSION = \d+;/, 'const APP_VERSION = ' + net.newerVersion + ';'));
  res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain' });
  res.end(body);
});

let failures = 0, passes = 0;
function check(cond, msg) { if (cond) { passes++; console.log('  ✓ ' + msg); } else { failures++; console.log('  ✗ ' + msg); } }

async function setupPage(browser, vp, opts = {}) {
  const context = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: !!opts.mobile });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/ERR_INTERNET_DISCONNECTED|ERR_FAILED|net::/.test(m.text())) errors.push(m.text()); });
  await page.route('https://script.google.com/**', async route => {
    if (!net.online) return route.abort('internetdisconnected');
    const req = route.request(), u = new URL(req.url());
    let out;
    if (req.method() === 'GET') { const p = {}; u.searchParams.forEach((v, k) => p[k] = v); out = call(gas, 'GET', p); }
    else out = call(gas, 'POST', JSON.parse(req.postData() || '{}'));
    if (net.dropAfter > 0 && req.method() === 'POST') { net.dropAfter--; return route.abort('timedout'); }   // 伺服器做完了，但回應沒送到
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(out) });
  });
  await page.addInitScript(o => {
    if (!localStorage.getItem('echo_url')) localStorage.setItem('echo_url', JSON.stringify('https://script.google.com/macros/s/TEST/exec'));
    if (o.quiet && !localStorage.getItem('echo_opts')) localStorage.setItem('echo_opts', JSON.stringify({ metro: true, low: false, voice: false }));
  }, { quiet: !!opts.quiet });
  await page.goto(`http://localhost:${PORT}/echo-game/`);
  return { page, context, errors };
}

// 檢查目前畫面：不能捲動、所有東西都在畫面內
async function fits(page, label) {
  const r = await page.evaluate(() => {
    const W = innerWidth, H = innerHeight, bad = [];
    const se = document.scrollingElement;
    if (se.scrollHeight > H + 1 || se.scrollWidth > W + 1) bad.push('頁面可以捲動 ' + se.scrollWidth + 'x' + se.scrollHeight);
    const root = document.querySelector('#teacher.on') || document.querySelector('.screen.active');
    root.querySelectorAll('*').forEach(el => {
      if (el.closest('.list,.setList,.tbody') && el.tagName !== 'svg') return;
      if (el.closest('.spark,.ring,.judge,.ball,svg') && !(el.tagName === 'svg' && !el.parentElement.closest('svg'))) return;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || (el.offsetParent === null && cs.position !== 'fixed' && el.tagName !== 'svg')) return;
      const b = el.getBoundingClientRect();
      if (b.width === 0 || b.height === 0) return;
      if (b.bottom > H + 1 || b.right > W + 1 || b.left < -1 || b.top < -1) bad.push((el.id || el.className.baseVal || el.className || el.tagName) + ' ' + Math.round(b.left) + ',' + Math.round(b.top) + ' ' + Math.round(b.right) + 'x' + Math.round(b.bottom));
    });
    return bad.slice(0, 5);
  });
  check(r.length === 0, label + (r.length ? ' → ' + r.join(' | ') : ''));
}

const waitPlay = page => page.waitForFunction(() => window.__echo.G.R && window.__echo.G.R.phase === 'play', null, { timeout: 40000 });
// 依照每個音符的時間自動拍（offsetMs 模擬偏早偏晚；skip 不拍；extraBeats 在第幾拍多拍一下；holdFrac 長音符按多久）
async function tapNotes(page, o = {}) {
  await waitPlay(page);
  await page.evaluate(({ offsetMs, skip, extraBeats, holdFrac }) => {
    const E = window.__echo, R = E.G.R;
    const sched = (T, cb) => { const now = performance.now(), hn = E.heardNow(now); const pt = now + (T + E.latSec() - hn) * 1000; setTimeout(() => cb(pt), Math.max(0, pt - performance.now())); };
    R.notes.forEach((n, i) => {
      if (skip.includes(i)) return;
      sched(n.T + offsetMs / 1000, pt => {
        E.press(pt);
        if (n.hold) { const rel = pt + n.D * 1000 * holdFrac - 20; setTimeout(() => E.release(rel), Math.max(0, rel - performance.now())); }
        else setTimeout(() => E.release(pt + 60), 50);
      });
    });
    extraBeats.forEach(b => sched(R.tP + b * R.beat, pt => { E.press(pt); setTimeout(() => E.release(pt + 60), 50); }));
  }, { offsetMs: o.offsetMs || 0, skip: o.skip || [], extraBeats: o.extraBeats || [], holdFrac: o.holdFrac == null ? 1 : o.holdFrac });
  await page.waitForSelector('#scrCompare.active', { timeout: 40000 });
}
const ev = (page, fn, arg) => page.evaluate(fn, arg);
const waitSynced = page => page.waitForFunction(() => { const p = window.__echo.pending(); return !Object.keys(p.dirty).length && !p.recs.length; }, null, { timeout: 30000 });
const userRow = name => env._sheets['Users']._data.find(r => r[0] === name);
const save = name => JSON.parse(userRow(name)[5]);

let PORT;
(async () => {
  await new Promise(r => server.listen(0, r)); PORT = server.address().port;
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  console.log('不分年級：登入直接進地圖');
  const { page, errors } = await setupPage(browser, { width: 375, height: 667 }, { mobile: true, quiet: true });
  await page.fill('#nameInput', '小華'); await page.click('#btnLogin');
  await page.waitForSelector('#scrHome.active');
  check(true, '登入後直接到主畫面（沒有選年級）');
  await page.click('[data-lv="1-1"]');
  await waitPlay(page);
  check(await page.locator('#cards.hide').count() === 0, '1-1：卡片看得到');
  check(await ev(page, () => window.__echo.G.qs.length) === 4, '每關 4 題');
  await tapNotes(page);
  check((await ev(page, () => window.__echo.G.results[0].acc)) === 100, '1-1 準確拍 100%');
  await ev(page, () => { const E = window.__echo, s = E.S.save; ['1-1','1-2'].forEach(k => s.progress[k] = 2); E.persist(); E.goHome(); });
  await page.waitForSelector('#scrHome.active');
  await page.click('[data-lv="1-3"]');
  await page.waitForSelector('.ncard.demo', { timeout: 15000 });
  check(await page.locator('#cards.hide').count() === 0, '1-3：示範時看得到');
  await waitPlay(page);
  check(await page.locator('#cards.hide').count() === 1, '1-3：拍的時候卡片蓋起來');
  await tapNotes(page);
  check(errors.length === 0, '沒有 JS 錯誤 ' + errors.join(' | '));

  console.log('老師測試帳號：每一區都試');
  const p3 = await setupPage(browser, { width: 375, height: 667 }, { mobile: true, quiet: true });
  const P = p3.page;
  await P.click('#btnTeacher1'); await P.fill('#tPin', '1234'); await P.click('#tPinOk');
  await P.waitForSelector('#tPing'); await P.click('[data-t="other"]'); await P.click('#oTestGo');
  await P.waitForSelector('#scrHome.active');
  check(await ev(P, () => window.__echo.S.save.coins) >= 9999, '測試帳號：金幣 9999');
  for (const id of ['2-5', '3-1', '3-2', '4-1', '4-3', '5-1', '5-2', '5-5', '5-B']) {
    await ev(P, id => { window.__echo.S.zone = Number(id[0]) - 1; window.__echo.goHome(); }, id);
    await P.waitForSelector('#scrHome.active');
    check(await P.locator(`[data-lv="${id}"]:not(.lock)`).count() === 1, id + ' 打開了');
    await P.click(`[data-lv="${id}"]`);
    await waitPlay(P);
    await P.screenshot({ path: `${SHOTS}/lv-${id}.png` });
    await tapNotes(P);
    const acc = await ev(P, () => window.__echo.G.results[0].acc);
    check(acc === 100, `${id}（${await ev(P, () => window.__echo.G.lvMode)}）準確拍 → ${acc}%：${await ev(P, () => window.__echo.G.qs[0].join(' '))}`);
    await P.click('#playBack').catch(() => {});
    await ev(P, () => window.__echo.goHome());
  }
  check(p3.errors.length === 0, '沒有 JS 錯誤 ' + p3.errors.join(' | '));
  console.log(`\n${passes} 通過、${failures} 失敗`);
  await browser.close(); server.close(); process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
