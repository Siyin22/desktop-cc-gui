const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

// This executable test must only run on a disposable Windows cloud runner.
if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
  throw new Error('Requires a disposable GitHub-hosted Windows runner');
}

const exe = path.resolve('bin/ccgui-next.exe');
const root = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'ccgui-smoke-'));
const appHome = path.join(root, 'data');
// dirs::home_dir uses the Windows Known Folder API, not USERPROFILE.
// Portable mode is the supported way to redirect application settings.
const pointer = path.join(path.dirname(exe), 'portable-data.json');
const field = 'thinkingDefaultCollapsed';
let child;
let browser;
let stage = 'setup';
let uiWrites = 0;
let ipcWrites = 0;

function check(condition, message) {
  if (!condition) {
    console.error('Diagnostic:',message,child?.exitCode);
    console.log('App data initialized:', fs.existsSync(appHome), 'Webview initialized:', fs.existsSync(path.join(root,'webview')));
    if (child?.pid) spawnSync('powershell.exe',['-NoProfile','-Command',`
      Get-Process -Id ${child.pid} | Select-Object Name,MainWindowTitle,Responding
      Get-Process msedgewebview2 -ErrorAction SilentlyContinue | Measure-Object | Select-Object Count
      Add-Type -AssemblyName UIAutomationClient
      $u = [Windows.Automation.AutomationElement]
      $condition = New-Object Windows.Automation.PropertyCondition($u::ProcessIdProperty,[int]${child.pid})
      $u::RootElement.FindAll([Windows.Automation.TreeScope]::Children,$condition) | ForEach-Object {
        if ($_.Current.ClassName -eq '#32770') {
          $_.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name.Substring(0,[Math]::Min(200,$_.Current.Name.Length)) }
        }
      }
    `],{stdio:'inherit',timeout:10000,windowsHide:true});
    throw new Error(message);
  }
}

async function poll(fn, timeout) {
  const until = Date.now() + timeout;
  do {
    try { if (await fn()) return true; } catch { /* startup or transient reload */ }
    await delay(300);
  } while (Date.now() < until);
  return false;
}

async function port() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const result = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return result;
}

async function bounded(promise, ms = 10000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Operation timed out')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function start() {
  const profile = path.join(root, 'webview', String(await port()));
  child = spawn(exe, [], {
    cwd: root, windowsHide: true, stdio: 'ignore',
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=0 --disable-gpu',
      WEBVIEW2_USER_DATA_FOLDER: profile,
      CODEX_HOME: path.join(root, 'codex'),
      CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    },
  });
  let spawnFailed = false;
  child.once('error', () => { spawnFailed = true; });
  let endpoint;
  check(await poll(async () => {
    if (spawnFailed || child.exitCode !== null) return false;
    const active = fs.globSync('**/DevToolsActivePort', {cwd: profile})[0];
    if (!active) return false;
    const [number,ws] = fs.readFileSync(path.join(profile,active),'utf8').split(/\r?\n/);
    endpoint = 'ws://127.0.0.1:' + number + ws;
    return true;
  }, 35000), 'WebView2 CDP endpoint unavailable');
  browser = await chromium.connectOverCDP(endpoint, { timeout: 10000 });
  let page;
  check(await poll(async () => {
    for (const candidate of browser.contexts().flatMap(context => context.pages())) {
      if (!/^https?:\/\/tauri\.localhost(?:\/|$)|^tauri:\/\/localhost(?:\/|$)/.test(candidate.url())) continue;
      if (await bounded(candidate.evaluate(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function'), 2000)) {
        page = candidate;
        return true;
      }
    }
    return false;
  }, 20000), 'Tauri app page unavailable');
  page.setDefaultTimeout(5000);
  check(await poll(async () => typeof await read(page) === 'object', 10000), 'Settings IPC unavailable');
  return page;
}

async function read(page) {
  return bounded(page.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_app_settings')), 3000);
}

async function stop() {
  // The settings write and disk check happen before terminating the process.
  // Kill only the process tree launched by this script, not other WebViews.
  if (child?.pid && child.exitCode === null) {
    spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true, timeout: 15000,
    });
    check(await poll(() => child.exitCode !== null || child.signalCode !== null, 5000), 'App did not terminate');
  }
  if (browser) await bounded(browser.close(), 3000).catch(() => {});
  browser = undefined;
  child = undefined;
  await delay(500);
}

async function getSwitch(page) {
  const toggle = page.locator(`[data-setting-anchor="${field}"]`).getByRole('switch');
  try {
    if (!(await toggle.isVisible())) {
      const settings = page.getByRole('button', { name: /^(Settings|\u8bbe\u7f6e|\uc124\uc815)$/ });
      try { await settings.first().click({ timeout: 2500 }); }
      catch { await page.evaluate(() => { location.hash = '/settings'; }); }
    }
    await toggle.waitFor({ state: 'visible', timeout: 10000 });
    return toggle;
  } catch { return null; }
}

async function verify(page, expected, name) {
  const value = (await read(page))[field];
  check(expected === false && name === 'default' ? value == null || value === false : value === expected,
    `${name}: unexpected IPC setting`);
  const toggle = await getSwitch(page);
  if (toggle) {
    check(await toggle.isChecked() === expected, `${name}: unexpected UI switch state`);
    console.log(`${name}: IPC and UI confirmed ${expected}`);
  } else {
    console.log(`${name}: IPC confirmed ${expected}; UI unavailable`);
  }
  return toggle;
}

async function write(page, toggle, expected) {
  if (toggle) {
    // A visible control that fails to persist is a regression, not an IPC fallback.
    await toggle.locator('xpath=ancestor::label[1]').click();
    check(await poll(async () => (await read(page))[field] === expected, 10000), 'UI change did not persist');
    check(await toggle.isChecked() === expected, 'UI switch state after click is wrong');
    uiWrites++;
    console.log(`UI changed setting to ${expected}`);
  } else {
    await bounded(page.evaluate(async ({ field, expected }) => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      const settings = await invoke('get_app_settings');
      await invoke('update_app_settings', { settings: { ...settings, [field]: expected } });
    }, { field, expected }));
    ipcWrites++;
    console.log(`IPC fallback changed setting to ${expected}`);
  }
  check((await read(page))[field] === expected, 'IPC readback mismatch');
  check(await poll(() => JSON.parse(fs.readFileSync(path.join(appHome, 'settings.json'), 'utf8'))[field] === expected, 5000),
    'Isolated settings file did not persist');
}

async function main() {
  // Exclusive creation prevents accidentally replacing a pre-existing pointer.
  fs.writeFileSync(pointer, JSON.stringify({ appHome }), { flag: 'wx' });
  try {
    stage = 'first launch/default';
    let page = await start();
    const initial = await verify(page, false, 'default');
    stage = 'enable';
    await write(page, initial, true);
    await stop();
    stage = 'second launch/enabled';
    page = await start();
    const enabled = await verify(page, true, 'restart enabled');
    stage = 'disable';
    await write(page, enabled, false);
    await stop();
    stage = 'third launch/disabled';
    page = await start();
    await verify(page, false, 'restart disabled');
    console.log(`PASS: default, enable, restart, disable, restart; UI writes=${uiWrites}, IPC fallback writes=${ipcWrites}`);
  } finally {
    try { await stop(); }
    finally { fs.unlinkSync(pointer); }
  }
}

main().catch((error) => {
  console.log('Failure type',error?.name, String(error?.message).split('\n')[0].slice(0,95));
  // Never dump page text, settings, process output, or exception payloads.
  console.error(`FAIL: ${stage}`);
  process.exitCode = 1;
});
