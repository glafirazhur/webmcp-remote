/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// End-to-end test: loads the unpacked extension in a WebMCP-enabled Chrome
// and drives the sidebar UI, custom imperative tools, video controls,
// closed-panel background execution, and phone remote UI.
//
// Usage: npm install && npm test
// (run npm install in the repo root first so js-genai.js, js-peer.js, js-qrcode.js exist)

import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(__dirname, '..');
const PROFILE = path.join(__dirname, '.profile');

for (const bundle of ['js-genai.js', 'js-peer.js', 'js-qrcode.js']) {
  if (!fs.existsSync(path.join(EXT, bundle))) {
    console.error(`${bundle} is missing; run npm install in the repo root first.`);
    process.exit(1);
  }
}

async function getChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const browsers = await import('@puppeteer/browsers');
  const cacheDir = path.join(__dirname, '.cache');
  let buildId;
  try {
    buildId = await browsers.resolveBuildId('chrome', browsers.detectBrowserPlatform(), 'stable');
  } catch {
    const cached = new browsers.Cache(cacheDir)
      .getInstalledBrowsers()
      .filter((b) => b.browser === 'chrome')
      .sort((a, b) => a.buildId.localeCompare(b.buildId, undefined, { numeric: true }));
    if (!cached.length) {
      throw new Error('cannot resolve a chrome build and none is cached; set CHROME_PATH');
    }
    buildId = cached.at(-1).buildId;
  }
  let loggedMB = 0;
  await browsers.install({
    browser: 'chrome',
    buildId,
    cacheDir,
    downloadProgressCallback(downloaded, total) {
      if (downloaded - loggedMB >= 26214400 || downloaded === total) {
        loggedMB = downloaded;
        console.log(
          `downloading chrome ${buildId}: ${Math.round(downloaded / 1048576)}/${Math.round(total / 1048576)}MB`,
        );
      }
    },
  });
  return browsers.computeExecutablePath({ browser: 'chrome', buildId, cacheDir });
}

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
};

const server = http.createServer((req, res) => {
  const reqPath = req.url.split('?')[0];
  if (reqPath.startsWith('/favicon')) {
    res.writeHead(204);
    res.end();
    return;
  }
  if (reqPath === '/test-media.wav') {
    const sampleRate = 8000;
    const dataSize = sampleRate * 60; // 60 seconds, 8-bit mono PCM
    const wav = Buffer.alloc(44 + dataSize, 128);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + dataSize, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); // PCM
    wav.writeUInt16LE(1, 22); // mono
    wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate, 28);
    wav.writeUInt16LE(1, 32);
    wav.writeUInt16LE(8, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(dataSize, 40);
    const range = req.headers.range;
    if (range) {
      const [s, e] = range.replace(/bytes=/, '').split('-');
      const start = parseInt(s, 10);
      const end = e ? parseInt(e, 10) : wav.length - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${wav.length}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': 'audio/wav',
      });
      res.end(wav.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, {
      'Accept-Ranges': 'bytes',
      'Content-Type': 'audio/wav',
      'Content-Length': wav.length,
    });
    res.end(wav);
    return;
  }
  let file;
  if (reqPath.startsWith('/remote/')) {
    const rel = reqPath === '/remote/' ? 'index.html' : reqPath.slice('/remote/'.length);
    file = path.join(EXT, 'remote', rel);
  } else {
    file = path.join(__dirname, 'site', reqPath === '/' ? 'page1.html' : reqPath);
  }
  try {
    const body = fs.readFileSync(file);
    const ext = path.extname(file);
    res.writeHead(200, { 'content-type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

fs.rmSync(PROFILE, { recursive: true, force: true });

const failures = [];
const passes = [];
function check(name, cond, detail = '') {
  (cond ? passes : failures).push(name);
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

const context = await chromium.launchPersistentContext(PROFILE, {
  executablePath: await getChrome(),
  headless: true,
  args: [
    `--disable-extensions-except=${EXT}`,
    `--load-extension=${EXT}`,
    '--enable-features=WebMCP,WebMCPTesting',
    '--no-sandbox',
  ],
});

let [sw] = context.serviceWorkers();
if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
const extensionId = new URL(sw.url()).host;

const consoleErrors = [];
function watch(page, label) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`[${label}] console.error: ${msg.text()}`);
  });
  page.on('pageerror', (err) => consoleErrors.push(`[${label}] pageerror: ${err.message}`));
}
context.on('page', (p) => watch(p, 'spawned'));

const demo = context.pages()[0];
watch(demo, 'demo');
await demo.goto(`${BASE}/page1.html`);
await demo.waitForLoadState('load');

const demoTabId = await sw.evaluate(
  async (url) => (await chrome.tabs.query({ url }))[0].id,
  `${BASE}/page1.html`,
);
const sidebar = await context.newPage();
await sidebar.addInitScript(`
  if (location.protocol === 'chrome-extension:') {
    const realQuery = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = (q, cb) => {
      if (q && q.active && q.currentWindow) {
        const p = chrome.tabs.get(${demoTabId}).then((t) => [t]);
        if (cb) { p.then(cb); return; }
        return p;
      }
      return realQuery(q, cb);
    };
  }
`);
watch(sidebar, 'sidebar');
await sidebar.goto(`chrome-extension://${extensionId}/sidebar.html`);
await sidebar.waitForLoadState('load');

const waitSidebar = (fn, timeout = 10000) =>
  sidebar.waitForFunction(fn, null, { timeout, polling: 120 });
const toolResults = () => sidebar.$eval('#toolResults', (el) => el.textContent);
const toolMeta = () => sidebar.$eval('#toolTestMeta', (el) => el.textContent);

async function runTool(name, args) {
  await sidebar.selectOption('#toolNames', { value: name });
  await sidebar.fill('#inputArgsText', JSON.stringify(args));
  await sidebar.click('#executeBtn');
}

async function backToPage1() {
  await waitSidebar(() => document.body.textContent.includes('No tools registered yet'));
  await demo.bringToFront();
  await demo.goto(`${BASE}/page1.html`);
  await waitSidebar(() => document.querySelectorAll('#toolNames option').length >= 6);
}

// 1. All six tools listed (5 top-level + 1 in the iframe)
await waitSidebar(() => document.querySelectorAll('#toolNames option').length >= 6);
const optionText = await sidebar.$$eval('#toolNames option', (els) => els.map((e) => e.textContent));
for (const name of ['add_numbers', 'go_checkout', 'submit_order', 'open_report', 'frame_order']) {
  check(`lists ${name}`, optionText.some((t) => t.includes(name)));
}
check(
  'lists iframe tool with frameId',
  optionText.some((t) => t.includes('echo_frame') && /\(\d+\)/.test(t)),
  optionText.find((t) => t.includes('echo_frame')) || 'missing',
);

// 2. Badge shows the tool count on the demo tab
const badge = await sw.evaluate(async (tabId) => chrome.action.getBadgeText({ tabId }), demoTabId);
check('badge shows tool count', badge === '6', `badge="${badge}"`);

// 3. Script tool, fast path
await demo.bringToFront();
await runTool('add_numbers', { a: 2, b: 3 });
await waitSidebar(() => document.getElementById('toolResults').textContent !== '');
check('script tool fast path', (await toolResults()) === 'sum is 5', `result="${await toolResults()}"`);

// 4. Iframe script tool (exercises the frameId relay)
await runTool('echo_frame', {});
await waitSidebar(() => /iframe|Error/.test(document.getElementById('toolResults').textContent), 15000);
check(
  'iframe tool result',
  (await toolResults()) === 'hello from the iframe',
  `result="${await toolResults()}"`,
);

// 5. Declarative form tool targeting an inline frame
await runTool('frame_order', { qty: 2 });
await waitSidebar(() => /ORDER|Error/.test(document.getElementById('toolResults').textContent), 15000);
check(
  'form tool with iframe target',
  (await toolResults()).includes('ORDER-12345'),
  `result="${await toolResults()}"`,
);

// 6. Script tool that navigates the tab
await runTool('go_checkout', {});
await waitSidebar(() => /ORDER|Error/.test(document.getElementById('toolResults').textContent), 20000);
check(
  'cross-document result, script navigation',
  (await toolResults()).includes('ORDER-12345'),
  `result="${await toolResults()}"`,
);
await backToPage1();

// 7. Declarative form tool, same-tab navigation
await runTool('submit_order', { qty: 3 });
await waitSidebar(() => /ORDER|Error/.test(document.getElementById('toolResults').textContent), 20000);
check(
  'cross-document result, form navigation',
  (await toolResults()).includes('ORDER-12345'),
  `result="${await toolResults()}"`,
);
await backToPage1();

// 8. Declarative form tool with target=_blank
const newTabPromise = context.waitForEvent('page', { timeout: 15000 });
await runTool('open_report', { kind: 'full' });
const newTab = await newTabPromise;
await waitSidebar(() => /ORDER|Error/.test(document.getElementById('toolResults').textContent), 20000);
check(
  'cross-document result from new tab',
  (await toolResults()).includes('ORDER-12345'),
  `result="${await toolResults()}"`,
);
await newTab.close();

// 9. Page without tools shows empty state
await demo.bringToFront();
await demo.goto(`${BASE}/page2.html`);
await waitSidebar(() => document.body.textContent.includes('No tools registered yet'));
check('no-tools page shows empty state', true);

// 10. Custom Imperative Tool registration, schema validation, and AbortController removal
await sidebar.locator('h2', { hasText: 'Custom Imperative Tools' }).click();
await sidebar.click('button[data-preset="mock_json"]');
await sidebar.click('#saveCustomToolBtn');
await waitSidebar(() =>
  Array.from(document.querySelectorAll('#toolNames option')).some((o) => o.value === 'echo_mock_tool'),
);
check('imperative mock tool registered on page2', true);

await runTool('echo_mock_tool', { message: 'hello webmcp' });
await waitSidebar(() => document.getElementById('toolResults').textContent.includes('hello webmcp'));
check(
  'imperative mock tool executes and passes outputSchema',
  (await toolResults()).includes('hello webmcp') && (await toolMeta()).includes('Output schema: PASS'),
  `${await toolMeta()} :: ${await toolResults()}`,
);

// Disable the custom tool and verify AbortController unregisters it
await sidebar.click('.custom-tool-item input[type="checkbox"]');
await waitSidebar(() => document.body.textContent.includes('No tools registered yet'));
check('disabling custom tool unregisters via AbortController', true);
await sidebar.click('.custom-tool-item .danger-btn');

// Add a custom click_element tool for video.html and verify it persists across navigation
await sidebar.click('button[data-preset="click_button"]');
await sidebar.fill('#customToolName', 'click_next_episode');
await sidebar.fill('#customToolSelector', '#nextEpisodeBtn');
await sidebar.fill('#customToolInputSchema', '{"type":"object","properties":{}}');
await sidebar.click('#saveCustomToolBtn');

// 11. Built-in Video Tools on video.html + closed-panel remote execution
await demo.bringToFront();
await demo.goto(`${BASE}/video.html`);
await demo.waitForLoadState('load');
await demo.waitForFunction(
  () => document.getElementById('player')?.readyState >= 1 && document.getElementById('player').currentTime >= 10,
);
await demo.click('h1');
await waitSidebar(() =>
  Array.from(document.querySelectorAll('#toolNames option')).some((o) => o.value === 'video_play_pause'),
);
const videoToolNames = await sidebar.$$eval('#toolNames option', (els) => els.map((e) => e.value));
for (const vt of ['video_get_state', 'video_play_pause', 'video_seek', 'video_audio', 'video_speed']) {
  check(`auto-registers ${vt}`, videoToolNames.includes(vt));
}
check('custom click_next_episode persisted onto video.html', videoToolNames.includes('click_next_episode'));

// Close the side panel completely and keep controlling the video through background.js
await sidebar.close();
await demo.bringToFront();

// Use an extension helper page (simulating offscreen.js messaging background.js while sidebar is closed)
const offscreenSim = await context.newPage();
watch(offscreenSim, 'offscreenSim');
await offscreenSim.goto(`chrome-extension://${extensionId}/offscreen.html`);
await offscreenSim.waitForLoadState('domcontentloaded');
await demo.bringToFront();

const playRes = await offscreenSim.evaluate(() =>
  chrome.runtime.sendMessage({
    target: 'background',
    type: 'remote-execute-tool',
    name: 'video_play_pause',
    inputArgs: { action: 'play' },
  }),
);
check('closed-panel video play succeeds', playRes?.ok === true && playRes?.result?.includes('Playing'), JSON.stringify(playRes));

const seekPromptRes = await offscreenSim.evaluate(() =>
  chrome.runtime.sendMessage({
    target: 'background',
    type: 'remote-prompt',
    text: 'skip forward 30 seconds',
  }),
);
check(
  'closed-panel 4B prompt executes video_seek via WebMCP',
  seekPromptRes?.ok === true && seekPromptRes?.via === 'backup' && seekPromptRes?.toolCalls?.[0]?.name === 'video_seek',
  JSON.stringify(seekPromptRes),
);

const speedPromptRes = await offscreenSim.evaluate(() =>
  chrome.runtime.sendMessage({
    target: 'background',
    type: 'remote-prompt',
    text: 'set speed to 1.5x',
  }),
);
check(
  'closed-panel 4B prompt executes video_speed via WebMCP',
  speedPromptRes?.ok === true && speedPromptRes?.toolCalls?.[0]?.name === 'video_speed',
  JSON.stringify(speedPromptRes),
);

const clickCustomRes = await offscreenSim.evaluate(() =>
  chrome.runtime.sendMessage({
    target: 'background',
    type: 'remote-execute-tool',
    name: 'click_next_episode',
    inputArgs: {},
  }),
);
check('closed-panel custom click_element executes', clickCustomRes?.ok === true, JSON.stringify(clickCustomRes));

const videoDomState = await demo.evaluate(() => ({
  paused: document.getElementById('player').paused,
  currentTime: document.getElementById('player').currentTime,
  playbackRate: document.getElementById('player').playbackRate,
  statusMsg: document.getElementById('statusMsg').textContent,
}));
check(
  'video DOM updated from closed-panel WebMCP commands',
  videoDomState.paused === false &&
    videoDomState.currentTime >= 39 &&
    videoDomState.currentTime <= 45 &&
    videoDomState.playbackRate === 1.5 &&
    videoDomState.statusMsg === 'Clicked Next Episode',
  JSON.stringify(videoDomState),
);
await offscreenSim.close();

// 12. Verify static phone remote web app loads cleanly
const phonePage = await context.newPage();
watch(phonePage, 'phone');
await phonePage.goto(`${BASE}/remote/#room=testroom&token=testtoken`);
await phonePage.waitForLoadState('load');
const phoneTitle = await phonePage.title();
check('phone remote page loads cleanly', phoneTitle === 'WebMCP Phone Remote', phoneTitle);
await phonePage.close();

// 13. No console errors anywhere
const relevantErrors = consoleErrors.filter((e) => !e.includes('net::'));
check('no console errors', relevantErrors.length === 0, relevantErrors.join(' | ') || 'clean');

await context.close();
server.close();

console.log(`\n${passes.length} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
