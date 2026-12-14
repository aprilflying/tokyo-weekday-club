/** Browser regression tests. All booking writes and tracking are intercepted. */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
const root = process.cwd();
const live = process.env.TWC_CHECK_LIVE === '1';
const MARKER = 'TWC_BOOKING_HISTORY_V2';
const START = new Date('2026-10-12T09:00:00+09:00');
const reactDir = path.dirname(require.resolve('react/package.json'));
const domDir = path.dirname(require.resolve('react-dom/package.json'));
const scriptRE = /<script\b[^>]*\bdata-dc-script\b[^>]*>([\s\S]*?)<\/script>/i;
const originalHtml = fs.readFileSync('index.html', 'utf8');
const source = originalHtml.match(scriptRE)[1];
// Negative control recreates the previous replacement-token bug in memory only.
const brokenHtml = originalHtml.replace(source, source);
assert.notEqual(brokenHtml.match(scriptRE)[1], source, 'Regression fixture must reproduce script truncation');

async function waitForProduction() {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const r = await fetch('https://www.tokyoweekdayclub.com/?booking-release=' + Date.now(), { signal: AbortSignal.timeout(15000) });
      const html = await r.text();
      if (r.ok && html.includes(MARKER) && html.includes('/assets/landing.js') && html.includes('/assets/hero.css') && html.includes('Bookings open through February 2027') && html.includes('booking-venue') && html.includes('Single days: Monday–Sunday') && html.includes('this.dayDate(i, 6)')) {
        const styles = await fetch(new URL('/assets/program/collage.css', r.url));
        if (styles.ok && (await styles.text()).includes('.session-summary')) return;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 10000));
  }
  throw new Error('Updated production HTML not observed within deployment wait window');
}

async function checkSchedule(page) {
  const original = page.viewportSize();
  const note = page.locator('.session-summary');
  for (const width of [320, 390, 768, 1024, 1365]) {
    await page.setViewportSize({ ...original, width });
    const { sideBySide, stacked, fits, labels } = await note.evaluate(el => {
      const list = el.previousElementSibling.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return {
        sideBySide: box.left >= list.right && Math.abs(list.top - box.top) < 1,
        stacked: box.top >= list.bottom,
        fits: [el.parentElement, el.previousElementSibling, el].every(n => n.scrollWidth <= n.clientWidth + 1),
        labels: Array.from(el.children, row => row.firstElementChild.getBoundingClientRect().height)
      };
    });
    assert.ok(width >= 1024 ? sideBySide : stacked, 'Session note placement at ' + width);
    assert.ok(fits, 'Timetable and session note fit at ' + width);
    assert.ok(labels.every(height => Math.abs(height - labels[0]) < 1), 'Consistent session labels at ' + width);
  }
  await page.setViewportSize(original);
}

async function isolateNetwork(page, origins, holdRequests) {
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname === '/api/hold') {
      holdRequests.push(request.postData());
      return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'week_closed' }) });
    }
    // Even a failing test must never create a booking, send an email or charge.
    if (!['GET', 'HEAD'].includes(request.method())) return route.fulfill({ status: 400, body: 'Test blocked a write' });
    if (url.hostname === 'unpkg.com' && url.pathname.includes('react-dom@18.3.1/')) return route.fulfill({ path: path.join(domDir, 'umd/react-dom.production.min.js'), contentType: 'text/javascript' });
    if (url.hostname === 'unpkg.com' && url.pathname.includes('react@18.3.1/')) return route.fulfill({ path: path.join(reactDir, 'umd/react.production.min.js'), contentType: 'text/javascript' });
    if (url.pathname === '/api/availability' || url.hostname === 'script.google.com' || url.hostname === 'script.googleusercontent.com') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ bookingVersion: 9, max: 6, min: 3, sessions: {}, classes: {}, confirmed: {}, W1AM: 6, W1PM: 6 }) });
    if (origins.includes(url.origin) || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    return route.fulfill({ status: 200, contentType: request.resourceType() === 'stylesheet' ? 'text/css' : 'text/javascript', body: '' });
  });
}

(async () => {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/_broken-control') { res.setHeader('Content-Type', 'text/html'); return res.end(brokenHtml); }
    const filename = pathname === '/' ? 'index.html' : pathname === '/hk' ? 'hk.html' : pathname.slice(1);
    const target = path.resolve(root, filename);
    if (!target.startsWith(root + path.sep) || !/\.(html|js|css|png|jpg|ico)$/.test(filename) || !fs.existsSync(target)) { res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', filename.endsWith('.js') ? 'text/javascript' : filename.endsWith('.css') ? 'text/css' : filename.endsWith('.html') ? 'text/html' : 'application/octet-stream');
    res.end(fs.readFileSync(target));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const local = 'http://127.0.0.1:' + server.address().port;
  const base = live ? 'https://www.tokyoweekdayclub.com' : local;
  try {
    if (live) await waitForProduction();
    for (const [engine, browserType] of [['Chromium', chromium], ['WebKit', webkit]]) {
      const browser = await browserType.launch();
      try {
        for (const pagePath of ['/', '/hk']) {
          console.log(`${engine} ${pagePath}: loading ${live ? 'production' : 'generated HTML'}`);
          const page = await browser.newPage({ viewport: { width: 1365, height: 900 }, timezoneId: 'America/Los_Angeles', reducedMotion: 'reduce' });
          const errors = [], holdRequests = [];
          page.on('pageerror', error => errors.push(error.message));
          page.setDefaultTimeout(15000);
          // Keep timers running while React mounts; freeze only after rendering.
          await page.clock.install({ time: new Date(START.getTime() - 60000) });
          await isolateNetwork(page, [base, local], holdRequests);
          const response = await page.goto(base + pagePath + '#book', { waitUntil: 'domcontentloaded', timeout: 45000 });
          assert.equal(response.status(), 200);
          await page.waitForFunction(() => window.__dcRegistry && Object.values(window.__dcRegistry).some(r => r.Logic));
          assert.equal(await page.locator('.sc-logic-error').count(), 0, 'No template runtime error');
          assert.equal(await page.locator('#top .twc-sunbox').count(), 1, 'The circles remain inside the hero alongside the headline and buttons');
          assert.equal(await page.locator('#top + #program + #how').count(), 1, 'The learning section immediately follows the hero');
          const greeting = page.locator('#top .twc-sunbox > div');
          assert.deepEqual(await greeting.locator('span').allTextContents(), ['こん', 'に', 'ち', 'は']);
          assert.ok(await greeting.evaluateAll(bubbles => bubbles.every((bubble, i) =>
            getComputedStyle(bubble).animationName === 'none' &&
            (!i || bubble.getBoundingClientRect().left > bubbles[i - 1].getBoundingClientRect().left)
          )), 'The greeting stays still and in reading order with reduced motion');
          assert.equal(await page.evaluate(marker => document.querySelector('script[data-dc-script]').textContent.includes(marker), MARKER), true);
          await checkSchedule(page);
          const zh = pagePath === '/hk';
          const label = i => zh ? ['10月5–8日', '10月12–15日', '10月19–22日'][i] : ['Oct 5–8', 'Oct 12–15', 'Oct 19–22'][i];
          const tile = i => page.locator('#book').getByText(label(i), { exact: true });
          await page.clock.runFor(700);
          assert.equal(await page.evaluate(() => window.scrollY),0,'Fresh visit lands at the top');
          assert.equal(await page.locator('#book button').filter({hasText:'Single Day'}).getAttribute('aria-pressed'),'true');
          await page.locator('#book button').filter({hasText:zh?'4 日整週':'4-day week'}).click();
          await tile(0).waitFor({ state: 'visible' });
          await tile(1).waitFor({ state: 'visible' });
          await page.getByText('¥48,000', { exact: true }).first().waitFor({ state: 'visible' });
          await page.waitForFunction(() => document.querySelector('#book').textContent.includes('fully booked'));
          await page.clock.runFor(700);
          assert.equal(new URL(page.url()).hash, '', 'Previously shared booking anchors are removed on entry');
          await page.locator('#top a[href="#book"]').click();
          await page.waitForFunction(() => window.scrollY > 1000);
          // Daily and weekly modes use one form without navigating away.
          const initialUrl = page.url();
          await page.locator('#book button').filter({ hasText: 'Single Day' }).click();
          await page.locator('#daily-week').selectOption('7');
          await page.locator('#book button[aria-label]').filter({ hasText: '09:00–12:00' }).nth(0).click();
          await page.locator('#book button[aria-label]').filter({ hasText: '14:00–17:00' }).nth(1).click();
          await page.locator('#booking-venue').selectOption('kaminoge');
          assert.equal(await page.locator('#book').getByText('¥0', {exact:true}).count(),1,'Changing venue clears date selections');
          await page.locator('#daily-week').selectOption('20');
          assert.equal(await page.locator('#daily-week option').last().textContent().then(t=>t.includes(zh?'2月':'Feb')),true);
          assert.equal(await page.locator('#book button[aria-label]').filter({hasText:'09:00–12:00'}).count(),7);
          await page.locator('#book button[aria-label]').filter({hasText:'09:00–12:00'}).nth(4).click();
          await page.locator('#book button[aria-label]').filter({hasText:'14:00–17:00'}).nth(6).click();
          await page.locator('select[name="kids"]').selectOption('2');
          assert.equal(await page.locator('#book').getByText('¥50,400', { exact: true }).count(), 1);
          const fields = { firstname: 'Test', lastname: 'Parent', email: 'parent@example.invalid', whatsapp: '00000000' };
          for (const [name, value] of Object.entries(fields)) await page.locator(`input[name="${name}"]`).fill(value);
          await page.locator('select[name="dial"]').selectOption('+852');
          for (let child = 0; child < 2; child++) {
            await page.locator('input[name="kidfirst"]').nth(child).fill('Child' + child);
            await page.locator('input[name="kidlast"]').nth(child).fill('Test');
            await page.locator('select[name="kidage"]').nth(child).selectOption('8');
          }
          await page.locator('input[name="terms"]').check();
          await page.locator('#book button[type="submit"]').click();
          await page.locator('#book button').filter({ hasText: zh ? '返回修改' : 'Go back' }).waitFor({ state: 'visible' });
          assert.equal(await page.locator('#book').innerText().then(t => t.includes('¥50,400')), true);
          await page.locator('#book button').filter({ hasText: zh ? '返回修改' : 'Go back' }).click();
          assert.equal(await page.locator('input[name="firstname"]').inputValue(), 'Test', 'Keep entered details on review back');
          assert.equal(await page.locator('select[name="kids"]').inputValue(), '2');
          assert.equal(page.url(), initialUrl);
          await page.locator('#book button').filter({ hasText: zh ? '4 日整週' : '4-day week' }).click();
          assert.equal(await page.locator('#daily-week').isVisible(), false);
          assert.equal(await page.locator('input[name="firstname"]').inputValue(), 'Test', 'Keep details when changing booking type');
          await page.locator('#booking-venue').selectOption('musashi-koyama');
          await page.clock.pauseAt(START);
          await tile(0).click();
          assert.equal(await page.locator('#book').getByText('fully booked · 已滿', { exact: true }).count(), 1);
          assert.equal(await page.evaluate(() => document.querySelector('#book').textContent.includes('NaN')), false);
          // Keep two closed weeks on second Tuesday. The third removes the oldest.
          await page.clock.setSystemTime(new Date('2026-10-13T00:00:00+09:00'));
          await page.evaluate(() => window.dispatchEvent(new Event('focus')));
          await page.clock.runFor(50);
          await page.locator('#book').getByText(zh ? '預約已截止' : 'Bookings closed', { exact: true }).waitFor({ state: 'visible' });
          assert.equal(await tile(0).count(), 1); assert.equal(await tile(1).count(), 1);
          await page.clock.setSystemTime(new Date('2026-10-19T23:59:59.990+09:00'));
          await page.evaluate(() => window.dispatchEvent(new Event('focus')));
          // No focus event here: the scheduled timer must remove the old tile.
          await page.clock.runFor(50);
          await tile(0).waitFor({ state: 'detached' });
          await tile(1).waitFor({ state: 'visible' }); await tile(2).waitFor({ state: 'visible' });
          await page.clock.setSystemTime(new Date('2027-03-09T00:00:00+09:00'));
          await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
          await page.clock.runFor(50);
          const emptyEn = 'New dates will be announced soon. Please contact us about future weeks.';
          const emptyZh = '新一期日期將會公布，歡迎聯絡我們查詢。';
          await page.locator('#book').getByText(zh ? emptyZh : emptyEn, { exact: true }).waitFor({ state: 'visible' });
          // Language controls may navigate. Allow mounting on the destination and
          // await visible content rather than taking a snapshot during navigation.
          await page.clock.resume();
          await page.getByRole('button', { name: zh ? 'EN' : '繁體中文', exact: true }).click();
          await page.getByText('¥48,000', { exact: true }).first().waitFor({ state: 'visible' });
          await page.locator('#book button').filter({hasText:zh?'4-day week':'4 日整週'}).click();
          await page.locator('#book').getByText(zh ? emptyEn : emptyZh, { exact: true }).waitFor({ state: 'visible' });
          assert.equal(await page.locator('.sc-logic-error').count(), 0);
          assert.equal(await page.locator('body').innerText().then(t => t.includes('48,000')), true);
          assert.deepEqual(errors, []); assert.equal(holdRequests.length, 0);
          console.log(`${live ? 'PRODUCTION' : 'BUILT HTML'} ${engine} ${pagePath}: render, prices, language, capacity, 2-week history and timer rollover passed`);
          await page.close();
        }
        const dailyLanding = await browser.newPage();
        await isolateNetwork(dailyLanding, [base, local], []);
        await dailyLanding.goto(base + (live ? '/daily?lang=zh' : '/daily.html?lang=zh'), { waitUntil: 'domcontentloaded' });
        await dailyLanding.locator('#daily-week').waitFor({ state: 'visible' });
        assert.equal(new URL(dailyLanding.url()).pathname, '/hk');
        assert.equal(new URL(dailyLanding.url()).hash, '');
        assert.equal(await dailyLanding.evaluate(() => window.scrollY), 0, 'Legacy daily links land at the introduction');
        await dailyLanding.close();
        if (!live) {
          const page = await browser.newPage();
          page.setDefaultTimeout(15000);
          await isolateNetwork(page, [local], []);
          await page.goto(local + '/_broken-control', { waitUntil: 'domcontentloaded' });
          await page.locator('.sc-logic-error').waitFor({ state: 'visible' });
          console.log(`${engine}: negative control detected the original truncated-script failure`);
          await page.close();
        }
      } finally { await browser.close(); }
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
