// Transmitada — processo principal (Electron)
"use strict";
const { app, BrowserWindow, ipcMain, desktopCapturer, screen, MessageChannelMain, Menu, shell, clipboard, session, globalShortcut, Notification } = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn, execFile } = require("child_process");
const os = require("os");

// Perfis separados (permite abrir 2 instâncias para teste: --profile=teste)
const profileArg = process.argv.find(a => a.startsWith("--profile="));
if (profileArg) app.setPath("userData", path.join(app.getPath("appData"), "Transmitada-" + profileArg.split("=")[1]));
else if (!app.requestSingleInstanceLock()) { app.quit(); }

// Qualidade máxima de captura/codificação
// TRANSMITADA_FEATURES / TRANSMITADA_DISABLE_FEATURES: liga/desliga recursos do Chromium (testes de captura)
app.commandLine.appendSwitch("enable-features", ["WebRtcAllowH264HardwareEncoding,MediaFoundationH264Encoding", process.env.TRANSMITADA_FEATURES].filter(Boolean).join(","));
// Captura de TELA pelo DXGI em vez do Windows Graphics Capture: o WGC trava em ~60 fps (e cai mais com jogo
// pesando na GPU); o DXGI chega a ~110 fps nos testes. Janelas continuam no WGC (o DXGI não captura janelas).
app.commandLine.appendSwitch("disable-features", ["AllowWgcScreenCapturer", process.env.TRANSMITADA_DISABLE_FEATURES].filter(Boolean).join(","));
app.commandLine.appendSwitch("force-fieldtrials", "WebRTC-Video-MinVideoBitrate/Enabled-bps:1000000/");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("disable-background-timer-throttling");

const SETTINGS_FILE = () => path.join(app.getPath("userData"), "settings.json");
function readSettings() { try { return JSON.parse(fs.readFileSync(SETTINGS_FILE(), "utf8")); } catch { return {}; } }
function writeSettings(s) { fs.mkdirSync(path.dirname(SETTINGS_FILE()), { recursive: true }); fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(s, null, 2)); }

// Log em arquivo (%APPDATA%\Transmitada\transmitada.log) para diagnosticar problemas
let logStream = null;
function setupFileLog() {
  try {
    const f = path.join(app.getPath("userData"), "transmitada.log");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (fs.existsSync(f) && fs.statSync(f).size > 2 * 1024 * 1024) fs.renameSync(f, f + ".old");
    logStream = fs.createWriteStream(f, { flags: "a" });
    for (const level of ["log", "warn", "error"]) {
      const orig = console[level].bind(console);
      console[level] = (...a) => {
        orig(...a);
        try { logStream.write(`${new Date().toISOString()} ${level.toUpperCase()} ${a.map(x => x instanceof Error ? x.stack : typeof x === "string" ? x : JSON.stringify(x)).join(" ")}\n`); } catch {}
      };
    }
    console.log(`==== Transmitada ${app.getVersion()} iniciado (Electron ${process.versions.electron}, ${os.release()})`);
  } catch {}
}
setupFileLog();
process.on("uncaughtException", (e) => console.error("uncaughtException", e));
process.on("unhandledRejection", (e) => console.error("unhandledRejection", e));

// Se o processo gráfico cair, o Chromium o reinicia; força a janela a se redesenhar.
app.on("child-process-gone", (_e, d) => {
  console.warn("processo filho caiu:", d.type, d.reason, d.exitCode, d.name || "");
  if (d.type === "GPU") setTimeout(() => { try { win?.webContents.invalidate(); } catch {} }, 1500);
});

const helperExe = () => app.isPackaged
  ? path.join(process.resourcesPath, "audio-helper", "AudioHelper.exe")
  : path.join(__dirname, "resources", "audio-helper", "AudioHelper.exe");

let win;
function createWindow() {
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 900, minHeight: 600,
    backgroundColor: "#111214", title: "Transmitada", autoHideMenuBar: true, icon: path.join(__dirname, "build", "icon.png"),
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false,
                      backgroundThrottling: false },
  });
  win.loadFile(path.join(__dirname, "renderer", "index.html"));
  win.webContents.setWindowOpenHandler(({ url }) => { if (url.startsWith("https://")) shell.openExternal(url); return { action: "deny" }; });
  if (process.env.TRANSMITADA_DEVTOOLS) win.webContents.openDevTools({ mode: "detach" });
  // Depuração: salva capturas da janela (TRANSMITADA_SHOT=pasta)
  if (process.env.TRANSMITADA_SHOT) {
    let n = 0;
    setInterval(async () => { if (!win) return; const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(process.env.TRANSMITADA_SHOT, `shot-${n++ % 4}.png`), img.toPNG()); }, 4000);
  }
  win.on("closed", () => { stopAllCaptures(); win = null; });
  // Interface travou/caiu: recarrega (o servidor hospedado continua de pé no processo principal)
  win.webContents.on("render-process-gone", (_e, d) => {
    console.error("interface caiu:", d.reason, d.exitCode);
    if (d.reason !== "clean-exit" && win) setTimeout(() => win?.reload(), 1000);
  });
  win.webContents.on("unresponsive", () => console.warn("interface sem resposta"));
  win.webContents.on("console-message", (e) => { if (e.level === "error" || e.level === 3) console.error("[renderer]", e.message); });
  // F5 / Ctrl+R recarrega a interface
  win.webContents.on("before-input-event", (e, input) => {
    if (input.type === "keyDown" && (input.key === "F5" || (input.control && input.key.toLowerCase() === "r"))) { e.preventDefault(); win.reload(); }
  });
  win.on("restore", () => win.webContents.invalidate());
  win.on("maximize", () => win.webContents.invalidate());
}

app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
if (process.platform === "win32") app.setAppUserModelId("br.transmitada.app");
app.whenReady().then(() => { setupDisplayMedia(); createWindow(); if (process.env.TRANSMITADA_ANIM) createAnimWindow(); });
app.on("window-all-closed", () => app.quit());

// ------------------------------------------------------------ IPC básicos
ipcMain.handle("settings:get", () => readSettings());
ipcMain.handle("settings:set", (_e, patch) => { const s = { ...readSettings(), ...patch }; writeSettings(s); return s; });
ipcMain.handle("app:info", () => ({ version: app.getVersion(), pid: process.pid, autotest: process.env.TRANSMITADA_AUTOTEST || "",
  autotestServer: process.env.TRANSMITADA_SERVER || "", autotestPassword: process.env.TRANSMITADA_PASSWORD || "", autotestSrc: process.env.TRANSMITADA_SRC || "screen" }));
ipcMain.on("log", (_e, ...a) => console.log("[renderer]", ...a));
ipcMain.handle("clipboard:write", (_e, text) => { clipboard.writeText(String(text)); return true; });

// ------------------------------------------------------------ Telas e janelas
async function getSourcesSafe() {
  const opts = { types: ["screen", "window"], thumbnailSize: { width: 400, height: 225 }, fetchWindowIcons: true };
  for (let i = 0; i < 3; i++) {
    try {
      const s = await Promise.race([desktopCapturer.getSources(opts), new Promise((_, rej) => setTimeout(() => rej(new Error("tempo esgotado")), 8000))]);
      if (s.length) return s;
      console.warn("getSources voltou vazio, tentativa", i + 1);
    } catch (e) { console.error("getSources falhou, tentativa", i + 1, e.message); }
    // sem miniaturas costuma funcionar mesmo com a GPU instável
    if (i === 1) opts.thumbnailSize = { width: 0, height: 0 };
    await new Promise(r => setTimeout(r, 600));
  }
  throw new Error("O Windows não devolveu as telas para captura");
}
ipcMain.handle("capture:sources", async () => {
  const sources = await getSourcesSafe();
  const displays = screen.getAllDisplays();
  return sources
    .filter(s => !s.name.startsWith("Transmitada"))
    .map(s => {
      const d = s.display_id ? displays.find(x => String(x.id) === String(s.display_id)) : null;
      return {
        id: s.id, name: s.name, type: s.id.startsWith("screen:") ? "screen" : "window",
        thumb: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(),
        icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
        width: d ? Math.round(d.size.width * d.scaleFactor) : null,
        height: d ? Math.round(d.size.height * d.scaleFactor) : null,
        refresh: d ? d.displayFrequency : null,
      };
    });
});

// ------------------------------------------------------------ Apps de áudio
const iconCache = new Map();
async function iconFor(p) {
  if (!p) return null;
  if (iconCache.has(p)) return iconCache.get(p);
  let url = null;
  try { url = (await app.getFileIcon(p, { size: "normal" })).toDataURL(); } catch {}
  iconCache.set(p, url);
  return url;
}
ipcMain.handle("audio:apps", () => new Promise((resolve) => {
  execFile(helperExe(), ["list", "--self", String(process.pid)], { windowsHide: true, timeout: 10000, maxBuffer: 4 << 20 }, async (err, out) => {
    if (err) { console.error("helper list", err.message); return resolve({ error: err.message, apps: [] }); }
    let apps = []; try { apps = JSON.parse(out); } catch {}
    for (const a of apps) a.icon = await iconFor(a.path);
    resolve({ apps });
  });
}));

// Capturas ativas: key -> { proc }
// Cada captura é um processo AudioHelper; o PCM vai para o renderer por um MessagePort.
const captures = new Map();
let audioPort = null;
ipcMain.handle("audio:port", () => {
  if (audioPort) try { audioPort.close(); } catch {}
  const { port1, port2 } = new MessageChannelMain();
  audioPort = port1;
  audioPort.start();
  win.webContents.postMessage("audio:port", null, [port2]);
  return true;
});
ipcMain.handle("audio:start", (_e, { key, pid, mode }) => {
  stopCapture(key);
  const proc = spawn(helperExe(), ["capture", String(pid), mode === "exclude" ? "exclude" : "include"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let rest = Buffer.alloc(0);
  proc.stdout.on("data", (chunk) => {
    let buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    const usable = buf.length - (buf.length % 8);
    rest = Buffer.from(buf.subarray(usable));
    if (!usable || !audioPort) return;
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + usable);
    audioPort.postMessage({ key, pcm: ab });
  });
  proc.stderr.on("data", d => console.log(`[audio ${key}]`, d.toString().trim()));
  proc.on("exit", (code) => {
    if (captures.get(key)?.proc === proc) { captures.delete(key); win?.webContents.send("audio:ended", { key, code }); }
  });
  captures.set(key, { proc });
  return true;
});
function stopCapture(key) {
  const c = captures.get(key); if (!c) return;
  captures.delete(key);
  try { c.proc.stdin.end(); } catch {}
  setTimeout(() => { try { c.proc.kill(); } catch {} }, 500);
}
function stopAllCaptures() { for (const k of [...captures.keys()]) stopCapture(k); }
ipcMain.handle("audio:stop", (_e, { key }) => { stopCapture(key); return true; });
ipcMain.handle("audio:stopAll", () => { stopAllCaptures(); return true; });
app.on("before-quit", stopAllCaptures);

// ------------------------------------------------------------ Servidor hospedado neste PC
// O servidor roda dentro do app. O UPnP abre as portas no roteador e o firewall do Windows
// ganha uma regra (pede permissão de administrador uma única vez).
const crypto = require("crypto");
let hosted = null;          // { srv, info }
let ipWatch = null;

function lanIp() {
  const cands = [];
  for (const [name, list] of Object.entries(os.networkInterfaces()))
    for (const i of list || []) if (i.family === "IPv4" && !i.internal && !/vEthernet|VirtualBox|VMware|WSL|Hyper-V/i.test(name)) cands.push(i.address);
  return cands.find(a => /^192\.168\./.test(a)) || cands.find(a => /^10\./.test(a)) || cands.find(a => /^172\.(1[6-9]|2\d|3[01])\./.test(a)) || cands[0] || "127.0.0.1";
}
async function publicIp() {
  for (const u of ["https://api.ipify.org", "https://ifconfig.me/ip", "https://icanhazip.com"]) {
    try { const r = await fetch(u, { signal: AbortSignal.timeout(6000) }); const t = (await r.text()).trim(); if (/^\d+\.\d+\.\d+\.\d+$/.test(t)) return t; } catch {}
  }
  return null;
}
function ps(script, elevated) {
  return new Promise((resolve) => {
    const enc = Buffer.from(script, "utf16le").toString("base64");
    const args = elevated
      ? ["-NoProfile", "-Command", `Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-EncodedCommand','${enc}'`]
      : ["-NoProfile", "-EncodedCommand", enc];
    execFile("powershell.exe", args, { windowsHide: true, timeout: 60000 }, (err, out) => resolve({ ok: !err, out: String(out || "").trim(), err: err?.message }));
  });
}
function hostPorts(port, rtcPort) { return [["TCP", port], ["TCP", rtcPort], ["UDP", rtcPort]]; }
async function upnpMap(lan, port, rtcPort) {
  const lines = hostPorts(port, rtcPort).map(([p, n]) => `try { $m.Remove(${n},'${p}') } catch {}; $m.Add(${n},'${p}',${n},'${lan}',$true,'Transmitada') | Out-Null`);
  const r = await ps(`$n = New-Object -ComObject HNetCfg.NATUPnP; $m = $n.StaticPortMappingCollection; if ($m -eq $null) { 'sem-upnp'; exit }; ${lines.join("; ")}; 'ok'`);
  return r.out.endsWith("ok");
}
async function upnpUnmap(port, rtcPort) {
  const lines = hostPorts(port, rtcPort).map(([p, n]) => `try { $m.Remove(${n},'${p}') } catch {}`);
  await ps(`$n = New-Object -ComObject HNetCfg.NATUPnP; $m = $n.StaticPortMappingCollection; if ($m -ne $null) { ${lines.join("; ")} }`);
}
const workerBin = () => path.join(__dirname.replace("app.asar", "app.asar.unpacked"), "node_modules", "mediasoup", "worker", "out", "Release", "mediasoup-worker.exe");

// Libera o app e o worker de mídia no firewall do Windows. Também apaga regras de BLOQUEIO
// criadas quando alguém clicou "Cancelar" no aviso do Windows (bloqueio vence liberação).
async function ensureFirewall() {
  const progs = [process.execPath, workerBin()].map(p => p.replace(/'/g, "''"));
  const list = progs.map(p => `'${p}'`).join(",");
  const checkScript = `$p = @(${list}); $f = Get-NetFirewallApplicationFilter | Where-Object { $p -contains $_.Program }; ` +
    `$rules = $f | Get-NetFirewallRule | Where-Object { $_.Direction -eq 'Inbound' -and $_.Enabled -eq 'True' }; ` +
    `$block = @($rules | Where-Object { $_.Action -eq 'Block' }).Count; $allow = @($rules | Where-Object { $_.Action -eq 'Allow' -and $_.DisplayName -like 'Transmitada*' }).Count; ` +
    `if ($block -eq 0 -and $allow -ge 2) { 'ok' } else { "faltando b=$block a=$allow" }`;
  const check = await ps(checkScript);
  if (check.out === "ok") return true;
  const fix = `$p = @(${list}); ` +
    `Get-NetFirewallApplicationFilter | Where-Object { $p -contains $_.Program } | Get-NetFirewallRule | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' } | Remove-NetFirewallRule; ` +
    `Get-NetFirewallRule -DisplayName 'Transmitada*' -ErrorAction SilentlyContinue | Remove-NetFirewallRule; ` +
    `New-NetFirewallRule -DisplayName 'Transmitada (app)' -Direction Inbound -Action Allow -Program '${progs[0]}' -Profile Any | Out-Null; ` +
    `New-NetFirewallRule -DisplayName 'Transmitada (midia)' -Direction Inbound -Action Allow -Program '${progs[1]}' -Profile Any | Out-Null`;
  await ps(fix, true);
  return (await ps(checkScript)).out === "ok";
}

async function startHosting({ password, port = 7000, rtcPort = 40000 } = {}) {
  if (hosted) return hosted.info;
  const s = readSettings();
  password = password || s.hostPassword || crypto.randomBytes(6).toString("base64url");
  const lan = lanIp();
  const [pub, firewall] = await Promise.all([publicIp(), ensureFirewall()]);
  const upnp = await upnpMap(lan, port, rtcPort);
  // O mediasoup precisa achar o worker fora do .asar
  process.env.MEDIASOUP_WORKER_BIN = workerBin();
  const { startServer } = require("./embedded-server.js");
  const srv = await startServer({ noConfigFile: true, password, port, rtcPort, publicIp: pub || lan, lanIp: lan,
    log: (...a) => console.log("[servidor]", ...a) });
  const info = { running: true, publicIp: pub, lanIp: lan, port, rtcPort, password, upnp, firewall };
  hosted = { srv, info };
  writeSettings({ ...readSettings(), hostEnabled: true, hostPassword: password });
  // Se a Vivo trocar o IP, reinicia anunciando o novo
  clearInterval(ipWatch);
  ipWatch = setInterval(async () => {
    const now = await publicIp();
    if (hosted && now && now !== hosted.info.publicIp) {
      console.log("[servidor] IP público mudou:", hosted.info.publicIp, "->", now);
      await stopHosting(true); const i = await startHosting({ password, port, rtcPort });
      win?.webContents.send("host:changed", i);
    }
  }, 5 * 60 * 1000);
  return info;
}
async function stopHosting(keepEnabled) {
  clearInterval(ipWatch);
  if (!hosted) return;
  const { srv, info } = hosted; hosted = null;
  try { await srv.stop(); } catch (e) { console.warn(e); }
  upnpUnmap(info.port, info.rtcPort);
  // o require fica em cache; limpa para poder iniciar de novo do zero
  delete require.cache[require.resolve("./embedded-server.js")];
  if (!keepEnabled) writeSettings({ ...readSettings(), hostEnabled: false });
}
ipcMain.handle("host:start", async (_e, opts) => { try { return await startHosting(opts); } catch (e) { console.error(e); return { error: e.message }; } });
ipcMain.handle("host:stop", async () => { await stopHosting(false); return true; });
ipcMain.handle("host:status", () => hosted ? hosted.info : { running: false });
app.on("before-quit", (e) => {
  if (hosted) { e.preventDefault(); stopHosting(true).finally(() => app.exit(0)); }
});

// ------------------------------------------------------------ Captura via getDisplayMedia
// O renderer escolhe a fonte (capture:select) e depois chama getDisplayMedia; aqui entregamos a fonte.
let nextDisplaySource = null;
ipcMain.handle("capture:select", (_e, id) => { nextDisplaySource = id; return true; });
function setupDisplayMedia() {
  session.defaultSession.setDisplayMediaRequestHandler(async (_req, cb) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 0, height: 0 } });
      const s = sources.find(x => x.id === nextDisplaySource) || sources.find(x => x.id.startsWith("screen:"));
      cb(s ? { video: s } : {});
    } catch (e) { console.error("displayMedia", e); cb({}); }
  });
}

// Teste de bancada: janela com animação na taxa máxima do monitor (TRANSMITADA_ANIM=1)
function createAnimWindow() {
  const w = new BrowserWindow({ x: 60, y: 60, width: 900, height: 500, alwaysOnTop: true, frame: false, webPreferences: { backgroundThrottling: false } });
  w.loadURL("data:text/html," + encodeURIComponent(`<body style="margin:0;background:#000;overflow:hidden"><canvas id=c width=900 height=500></canvas><script>
    const g=c.getContext('2d');let n=0,t0=performance.now(),fps=0;
    function f(t){n++;if(t-t0>1000){fps=n;n=0;t0=t;}g.fillStyle='#000';g.fillRect(0,0,900,500);
      const x=(t*0.9)%900;g.fillStyle='hsl('+(t/5%360)+',90%,55%)';g.fillRect(x,0,60,500);
      g.fillStyle='#fff';g.font='48px monospace';g.fillText('rAF '+fps+' fps  '+Math.floor(t),20,60);requestAnimationFrame(f);}
    requestAnimationFrame(f);</script></body>`));
}

// ------------------------------------------------------------ Atalho global (configurável)
// Funciona mesmo com outro programa (ex.: um jogo) em primeiro plano. Desligado por padrão.
let shortcutAccel = null;
function applyShortcut(accel) {
  if (shortcutAccel) { try { globalShortcut.unregister(shortcutAccel); } catch {} shortcutAccel = null; }
  if (!accel) return { ok: true };
  let ok = false;
  try { ok = globalShortcut.register(accel, () => win?.webContents.send("shortcut:fired")); } catch (e) { console.warn("atalho inválido", accel, e.message); }
  if (ok) shortcutAccel = accel;
  console.log("atalho global", accel, ok ? "registrado" : "NÃO registrado (em uso por outro programa?)");
  return { ok };
}
ipcMain.handle("shortcut:set", (_e, accel) => applyShortcut(accel || null));
app.on("will-quit", () => globalShortcut.unregisterAll());
// Aviso do Windows (o app pode estar atrás do jogo)
ipcMain.on("notify", (_e, { title, body }) => { try { new Notification({ title, body, silent: false }).show(); } catch {} });
