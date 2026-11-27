// Transmitada — interface
import { Device } from "mediasoup-client";

const T = window.transmitada;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const fmtBits = (b) => b >= 1e6 ? (b / 1e6).toFixed(1) + " Mbps" : Math.round(b / 1e3) + " kbps";
let toastT; function toast(msg, ms = 3500) { const t = $("toast"); t.textContent = msg; t.classList.remove("hidden"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.add("hidden"), ms); }

// Apps de voz ficam desmarcados por padrão (para não transmitir a call de volta)
const VOICE_APPS = /^(discord|discordptb|discordcanary|teamspeak|ts3client_win64|zoom|skype|ms-teams|teams|whatsapp|telegram|slack|guilded|element|signal|vesktop|transmitada|electron)\.exe$/i;

const DEFAULT_Q = { res: 0, fps: 60, codec: "video/H264", hint: "motion", br: 12, ab: 192 };
let settings = {};
// Garante os campos padrão sempre que as configurações são (re)carregadas do disco
function withDefaults(s) {
  s = s || {};
  s.q = { ...DEFAULT_Q, ...(s.q || {}) };
  // o Chromium não captura acima de 120 fps (acima disso ele cai para 30)
  if (!(s.q.fps > 0) || s.q.fps > 120) s.q.fps = s.q.fps > 120 ? 120 : 60;
  s.audioApps = s.audioApps || {};
  s.appVolume = s.appVolume || {};
  return s;
}
let appInfo = {};

// =====================================================================
//  Conexão com o servidor
// =====================================================================
const conn = {
  ws: null, seq: 0, reqs: new Map(), handlers: {}, url: "", pass: "", nick: "", wanted: false, me: null,
  on(n, f) { (this.handlers[n] ||= []).push(f); },
  emit(n, d) { (this.handlers[n] || []).forEach(f => { try { f(d); } catch (e) { console.error(e); } }); },
  req(method, data, timeout = 15000) {
    return new Promise((res, rej) => {
      if (!this.ws || this.ws.readyState !== 1) return rej(new Error("Sem conexão com o servidor"));
      const id = ++this.seq;
      const t = setTimeout(() => { this.reqs.delete(id); rej(new Error("O servidor não respondeu")); }, timeout);
      this.reqs.set(id, { res: (d) => { clearTimeout(t); res(d); }, rej: (e) => { clearTimeout(t); rej(e); } });
      this.ws.send(JSON.stringify({ id, method, data }));
    });
  },
  async open(server, pass, nick) {
    let url = server.trim();
    if (!/^wss?:\/\//.test(url)) url = "ws://" + url;
    if (!/:\d+(\/|$)/.test(url.replace(/^wss?:\/\//, ""))) url += ":7000";
    this.url = url; this.pass = pass; this.nick = nick;
    return this._connect();
  },
  _connect() {
    return new Promise((resolve, reject) => {
      let ws;
      try { ws = new WebSocket(this.url); } catch (e) { return reject(new Error("Endereço inválido")); }
      this.ws = ws;
      let done = false;
      const fail = (msg) => { if (!done) { done = true; reject(new Error(msg)); } };
      const timer = setTimeout(() => { fail("Não foi possível conectar ao servidor"); try { ws.close(); } catch {} }, 8000);
      ws.onmessage = async (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id) { const r = this.reqs.get(m.id); if (r) { this.reqs.delete(m.id); m.ok ? r.res(m.data) : r.rej(new Error(m.error)); } return; }
        if (m.notify === "challenge") {
          try {
            const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(this.pass), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
            const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(m.data.nonce)));
            const proof = [...sig].map(b => b.toString(16).padStart(2, "0")).join("");
            const r = await this.req("login", { nick: this.nick, proof, version: appInfo.version });
            clearTimeout(timer); done = true; this.me = r; this.wanted = true;
            resolve(r);
            this.emit("open", r);
          } catch (e) { clearTimeout(timer); fail(e.message); try { ws.close(); } catch {} }
          return;
        }
        if (m.notify) this.emit(m.notify, m.data);
      };
      ws.onerror = () => {};
      ws.onclose = () => {
        clearTimeout(timer);
        for (const r of this.reqs.values()) r.rej(new Error("Conexão perdida"));
        this.reqs.clear();
        if (!done) return fail("Não foi possível conectar ao servidor");
        if (this.ws === ws) this.emit("close");
      };
    });
  },
  async reconnectLoop() {
    let wait = 1000;
    while (this.wanted) {
      await sleep(wait);
      if (!this.wanted) return;
      try { await this._connect(); this.emit("reconnected"); return; }
      catch (e) { if (/senha/i.test(e.message)) { this.wanted = false; this.emit("kicked", e.message); return; } }
      wait = Math.min(wait * 1.6, 8000);
    }
  },
  close() { this.wanted = false; try { this.ws?.close(); } catch {} },
};

// =====================================================================
//  Login
// =====================================================================
async function init() {
  appInfo = await T.info();
  settings = withDefaults(await T.getSettings());
  $("lServer").value = settings.server || appInfo.autotestServer || "";
  $("lNick").value = settings.nick || "";
  $("lPass").value = settings.password || appInfo.autotestPassword || "";
  T.onHostChanged(renderHostBox);
  if (appInfo.autotest === "fpsbench") return fpsBench();
  if (appInfo.autotest === "hostserver") { $("lNick").value = "dono-" + Math.random().toString(36).slice(2, 5); return doHost(); }
  if (appInfo.autotest) { $("lNick").value = appInfo.autotest + "-" + Math.random().toString(36).slice(2, 5); doLogin(); }
  else if (settings.hostEnabled && settings.autoLogin && settings.nick) doHost();
  else if (settings.autoLogin && settings.server && settings.password && settings.nick) doLogin();
}

// Colar um convite no campo "Servidor" preenche servidor e senha
$("lServer").addEventListener("paste", (e) => {
  const t = e.clipboardData.getData("text");
  const s = t.match(/Servidor:\s*(\S+)/i), p = t.match(/Senha:\s*(\S+)/i);
  if (s) { e.preventDefault(); $("lServer").value = s[1]; if (p) $("lPass").value = p[1]; $("lNick").focus(); }
});

// ----- Hospedar o servidor neste PC
let hostInfo = null;
$("lHost").onclick = () => doHost();
async function doHost() {
  const nick = $("lNick").value.trim();
  $("lErr").textContent = "";
  if (!nick) { $("lErr").textContent = "Escolha um apelido primeiro."; $("lNick").focus(); return; }
  $("lHost").disabled = true; $("lHost").textContent = "Ligando servidor… (o Windows pode pedir permissão)";
  try {
    const info = await T.hostStart({});
    if (info.error) throw new Error(info.error);
    const r = await conn.open(`127.0.0.1:${info.port}`, info.password, nick);
    settings = withDefaults(await T.setSettings({ nick, autoLogin: true }));
    renderHostBox(info);
    enterApp(r);
  } catch (e) {
    $("lErr").textContent = "Não consegui ligar o servidor: " + e.message;
  } finally { $("lHost").disabled = false; $("lHost").textContent = "Hospedar servidor neste PC"; }
}
function inviteText(i) { return `Transmitada\nServidor: ${i.publicIp || i.lanIp}:${i.port}\nSenha: ${i.password}`; }
function renderHostBox(i) {
  hostInfo = i && i.running ? i : null;
  $("hostBox").classList.toggle("hidden", !hostInfo);
  if (!hostInfo) return;
  $("hostAddr").textContent = `${i.publicIp || "?"}:${i.port}`;
  const warn = [];
  if (!i.publicIp) warn.push("Não descobri seu IP público.");
  if (!i.upnp) warn.push(`O roteador não abriu as portas sozinho. Abra TCP ${i.port} e TCP/UDP ${i.rtcPort} para ${i.lanIp} no roteador.`);
  if (!i.firewall) warn.push("Firewall do Windows sem regra: se ele perguntar, clique em Permitir.");
  $("hostWarn").textContent = warn.join(" ");
  $("hostDot").className = "dot " + (warn.length ? "bad" : "ok");
  if (appInfo.autotest) T.log("HOSTINFO", JSON.stringify({ ...i, password: "***" }));
}
$("hostCopy").onclick = async () => { await T.copy(inviteText(hostInfo)); toast("Convite copiado! Cole no Discord/WhatsApp para os amigos."); };
$("hostStopBtn").onclick = async () => {
  if (!confirm("Desligar o servidor? Todo mundo conectado nele vai cair.")) return;
  if (live) await stopLive();
  if (watch) leaveWatch();
  conn.close();
  await T.hostStop();
  renderHostBox(null);
  settings = withDefaults(await T.setSettings({ autoLogin: false }));
  $("vApp").classList.add("hidden"); $("vLogin").classList.remove("hidden");
};

$("loginForm").onsubmit = (e) => { e.preventDefault(); doLogin(); };
async function doLogin() {
  const server = $("lServer").value, pass = $("lPass").value, nick = $("lNick").value.trim();
  $("lErr").textContent = ""; $("lBtn").disabled = true; $("lBtn").textContent = "Entrando…";
  try {
    const r = await conn.open(server, pass, nick);
    const remember = $("lRemember").checked;
    settings = withDefaults(await T.setSettings({ server, nick, password: remember ? pass : "", autoLogin: remember }));
    enterApp(r);
  } catch (e) {
    $("lErr").textContent = e.message;
  } finally { $("lBtn").disabled = false; $("lBtn").textContent = "Entrar"; }
}
$("btnLogout").onclick = async () => {
  if (live) await stopLive();
  if (watch) leaveWatch();
  conn.close();
  if (hostInfo) { await T.hostStop(); renderHostBox(null); }
  settings = withDefaults(await T.setSettings({ autoLogin: false }));
  $("vApp").classList.add("hidden"); $("vLogin").classList.remove("hidden");
};

function enterApp(r) {
  $("vLogin").classList.add("hidden"); $("vApp").classList.remove("hidden");
  $("meNick").textContent = conn.nick;
  renderLives(r.lives); renderUsers(r.users);
  showPanel("home");
  applyShortcutSetting(true);   // registra o atalho global salvo (se estiver ligado)
  autotest();
}

conn.on("close", () => {
  $("connDot").className = "dot bad";
  toast("Conexão com o servidor caiu. Reconectando…", 6000);
  if (live) { live.reconnecting = true; }
  conn.reconnectLoop();
});
conn.on("reconnected", async () => {
  $("connDot").className = "dot ok";
  toast("Reconectado!");
  renderLives(conn.me.lives); renderUsers(conn.me.users);
  if (live) { try { await restartLive(); } catch (e) { toast("Não consegui retomar a transmissão: " + e.message); } }
  if (watch) { const nick = watch.nick; leaveWatch(true); waitForNick(nick); }
});
conn.on("kicked", (msg) => { toast(msg); $("btnLogout").click(); });

// =====================================================================
//  Lista de transmissões / usuários
// =====================================================================
let lives = [];
// Sem miniaturas (economiza memória e CPU de quem transmite): só nome, quem assiste e a qualidade.
function renderLives(list) {
  lives = list || [];
  const others = lives.filter(l => !(live && l.id === live.liveId));
  $("livesList").innerHTML = others.map(l => `
    <div class="liveitem ${watch && watch.liveId === l.id ? "active" : ""}" data-id="${esc(l.id)}">
      <span class="badge">AO VIVO</span>
      <div class="grow"><b>${esc(l.nick)}</b><div class="muted tiny">${l.viewers} assistindo${l.height ? ` · ${l.height}p${l.fps ? l.fps : ""}` : ""}</div></div>
    </div>`).join("");
  $("noLives").classList.toggle("hidden", others.length > 0);
  $("homeGrid").innerHTML = others.map(l => `
    <div class="lcard" data-id="${esc(l.id)}">
      <div class="info"><span class="badge">AO VIVO</span> <b>${esc(l.nick)}</b>${l.title ? ` — ${esc(l.title)}` : ""}
        <div class="muted tiny">👁 ${l.viewers} assistindo · ${l.width ? `${l.width}x${l.height}` : "resolução nativa"}${l.fps ? ` · ${l.fps} fps` : ""}${l.codec ? ` · ${esc(l.codec)}` : ""}</div>
        <button class="go tiny watchbtn">▶ Assistir</button></div>
    </div>`).join("");
  $("homeEmpty").classList.toggle("hidden", others.length > 0);
  document.querySelectorAll("[data-id]").forEach(el => el.onclick = () => { const l = lives.find(x => x.id === el.dataset.id); if (l) watchLive(l); });
  if (live) { const me = lives.find(l => l.id === live.liveId); $("myLiveMeta").textContent = `${me ? me.viewers : 0} assistindo`; }
  if (pendingNick) { const l = lives.find(x => x.nick === pendingNick); if (l) { pendingNick = null; watchLive(l); } }
}
function renderUsers(users) {
  $("onlineCount").textContent = users.length;
  $("usersList").innerHTML = users.map(u => `<div class="u"><span class="dot ${u.live ? "live" : "ok"}"></span><b>${esc(u.nick)}</b>${u.live ? '<span class="tiny">ao vivo</span>' : ""}</div>`).join("");
}
conn.on("lives", renderLives);
conn.on("users", renderUsers);

function showPanel(p) {
  for (const id of ["pHome", "pLive", "pWatch"]) $(id).classList.toggle("hidden", id !== "p" + p[0].toUpperCase() + p.slice(1));
  $("myLiveBtn").classList.toggle("active", p === "live");
}
$("myLiveBtn").onclick = () => showPanel("live");
$("btnGoLive").onclick = $("btnGoLive2").onclick = () => live ? showPanel("live") : openPicker();

// =====================================================================
//  Áudio por aplicativo (mixer)
// =====================================================================
let audioCtx, audioDest, audioPortReady = false;
const caps = new Map();      // key -> { exe, node, gain, analyser }
let audioApps = [];          // última lista do helper
let audioEnabled = true;

async function ensureAudio() {
  if (audioCtx) return;
  audioCtx = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
  await audioCtx.audioWorklet.addModule("pcm-worklet.js");
  audioDest = audioCtx.createMediaStreamDestination();
  audioDest.channelCount = 2;
  if (!audioPortReady) {
    await T.openAudioPort((key, pcm) => { const c = caps.get(key); if (c) c.node.port.postMessage(pcm, [pcm]); });
    audioPortReady = true;
  }
  T.onAudioEnded(({ key }) => { const c = caps.get(key); if (c) { c.node.disconnect(); caps.delete(key); } });
  requestAnimationFrame(meterLoop);
}
const meterBuf = new Float32Array(1024);
function meterLoop() {
  const peaks = {};
  for (const c of caps.values()) {
    c.analyser.getFloatTimeDomainData(meterBuf);
    let p = 0; for (const v of meterBuf) p = Math.max(p, Math.abs(v));
    peaks[c.exe] = Math.max(peaks[c.exe] || 0, p);
  }
  document.querySelectorAll(".mix[data-exe]").forEach(el => { el.querySelector(".meter i").style.width = Math.min(100, (peaks[el.dataset.exe] || 0) * 100) + "%"; });
  requestAnimationFrame(meterLoop);
}
function appChecked(a) {
  if (a.self) return false;
  const v = settings.audioApps[a.exe];
  if (v !== undefined) return v;
  return settings.includeNewApps === false ? false : !VOICE_APPS.test(a.exe);
}
async function refreshAudioApps() {
  const r = await T.listAudioApps();
  if (r.error) T.log("ERRO lista de apps de áudio", r.error);
  audioApps = r.apps || [];
  return audioApps;
}
// Liga/desliga capturas para bater com a seleção atual
async function syncCaptures() {
  await ensureAudio();
  const want = new Map();
  if (audioEnabled) for (const a of audioApps) if (appChecked(a)) for (const pid of a.pids) want.set(`${a.exe}:${pid}`, { a, pid });
  for (const [key, c] of caps) if (!want.has(key)) { T.stopAudio(key); c.node.disconnect(); caps.delete(key); }
  for (const [key, { a, pid }] of want) {
    if (caps.has(key)) continue;
    const node = new AudioWorkletNode(audioCtx, "pcm-player", { numberOfInputs: 0, outputChannelCount: [2] });
    const gain = audioCtx.createGain(); gain.gain.value = settings.appVolume[a.exe] ?? 1;
    const analyser = audioCtx.createAnalyser(); analyser.fftSize = 1024;
    node.connect(gain); gain.connect(analyser); gain.connect(audioDest);
    caps.set(key, { exe: a.exe, node, gain, analyser });
    await T.startAudio(key, pid, "include");
  }
}
function stopAllCaptures() { T.stopAllAudio(); for (const c of caps.values()) c.node.disconnect(); caps.clear(); }

function renderMixer() {
  const el = $("mixer");
  if (!audioEnabled) { el.innerHTML = `<span class="muted">Som desativado nesta transmissão.</span>`; return; }
  const list = audioApps.filter(a => !a.self);
  el.innerHTML = list.map(a => `
    <div class="mix" data-exe="${esc(a.exe)}">
      <div class="top"><input type="checkbox" ${appChecked(a) ? "checked" : ""}>
        ${a.icon ? `<img src="${a.icon}">` : ""}<span title="${esc(a.title || a.name)}">${esc(a.name)}</span></div>
      <div class="meter"><i></i></div>
      <input type="range" min="0" max="2" step="0.01" value="${settings.appVolume[a.exe] ?? 1}" title="Volume na transmissão">
    </div>`).join("") || `<span class="muted">Nenhum app com som aberto.</span>`;
  el.querySelectorAll(".mix").forEach(m => {
    const exe = m.dataset.exe;
    m.querySelector("input[type=checkbox]").onchange = async (e) => {
      settings.audioApps[exe] = e.target.checked; T.setSettings({ audioApps: settings.audioApps }); await syncCaptures();
    };
    m.querySelector("input[type=range]").oninput = (e) => {
      settings.appVolume[exe] = +e.target.value;
      for (const c of caps.values()) if (c.exe === exe) c.gain.gain.value = +e.target.value;
    };
    m.querySelector("input[type=range]").onchange = () => T.setSettings({ appVolume: settings.appVolume });
  });
}

// =====================================================================
//  Seletor (tela + áudio + qualidade)
// =====================================================================
let pk = { tab: "screen", sources: [], sel: null };
async function openPicker() {
  // Ao vivo: o mesmo seletor vira "Alterar transmissão", já com a tela atual marcada
  const isLive = !!live;
  $("pkTitle").textContent = isLive ? "Alterar transmissão" : "Escolha o que compartilhar";
  $("pkSub").textContent = isLive ? "Mude a tela, o áudio ou a qualidade. A transmissão continua e ninguém cai."
                                  : "O Transmitada vai transmitir a tela ou janela selecionada.";
  $("pkShare").textContent = isLive ? "Aplicar mudanças" : "Compartilhar";
  if (isLive) {
    pk.sel = live.src; pk.tab = live.src.type || "screen"; $("pkShare").disabled = false;
    document.querySelectorAll(".tab").forEach(x => x.classList.toggle("active", x.dataset.tab === pk.tab));
  }
  $("picker").classList.remove("hidden");
  $("pkAudioPop").classList.add("hidden"); $("pkQualPop").classList.add("hidden");
  $("pkAudio").checked = settings.audioEnabled !== false;
  $("pkNewApps").checked = settings.includeNewApps !== false;
  loadQualityUI();
  pk.error = null;
  $("pkSources").innerHTML = `<p class="muted">Procurando telas e janelas…</p>`;
  clearInterval(pk.timer);
  pk.timer = setInterval(refreshSources, 5000);
  // telas e áudio carregam em paralelo: se um falhar, o outro aparece mesmo assim
  refreshSources();
  refreshAudioApps().catch(e => T.log("ERRO apps de áudio", e.message)).finally(renderPickerApps);
}
function closePicker() { $("picker").classList.add("hidden"); clearInterval(pk.timer); pk.timer = null; }
$("pkClose").onclick = $("pkCancel").onclick = closePicker;
document.querySelectorAll(".tab").forEach(t => t.onclick = () => {
  document.querySelectorAll(".tab").forEach(x => x.classList.toggle("active", x === t));
  pk.tab = t.dataset.tab; renderSources();
});
async function refreshSources() {
  if (pk.loading) return;           // não empilha buscas (cada uma tira print de todas as janelas)
  pk.loading = true;
  try { pk.sources = await T.getSources(); pk.error = null; }
  catch (e) { pk.error = e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""); T.log("ERRO telas", pk.error); }
  finally { pk.loading = false; }
  if (!$("picker").classList.contains("hidden")) renderSources();
}
function renderSources() {
  if (pk.error && !pk.sources.length) {
    $("pkSources").innerHTML = `<div class="muted"><p>Não consegui listar as telas: ${esc(pk.error)}</p><button class="secondary" id="pkRetry">Tentar de novo</button>
      <p class="tiny">Se continuar, aperte <b>F5</b> para recarregar a interface (o servidor continua ligado).</p></div>`;
    $("pkRetry").onclick = () => { $("pkSources").innerHTML = `<p class="muted">Procurando telas e janelas…</p>`; refreshSources(); };
    return;
  }
  const list = pk.sources.filter(s => s.type === pk.tab);
  $("pkSources").innerHTML = list.map(s => `
    <div class="src ${pk.sel && pk.sel.id === s.id ? "sel" : ""}" data-sid="${esc(s.id)}">
      <div class="th" style="${s.thumb ? `background-image:url('${s.thumb}')` : ""}"></div>
      <div class="nm">${s.icon ? `<img src="${s.icon}">` : ""}<span>${esc(s.name)}${s.width ? ` <span class="muted tiny">${s.width}x${s.height}${s.refresh ? " " + Math.round(s.refresh) + "Hz" : ""}</span>` : ""}</span></div>
    </div>`).join("") || `<p class="muted">Nada para mostrar aqui.</p>`;
  $("pkSources").querySelectorAll(".src").forEach(el => {
    el.onclick = () => { pk.sel = pk.sources.find(s => s.id === el.dataset.sid); renderSources(); $("pkShare").disabled = false; };
    el.ondblclick = () => { pk.sel = pk.sources.find(s => s.id === el.dataset.sid); share(); };
  });
  if (!pk.sel && list.length && pk.tab === "screen") { pk.sel = list[0]; $("pkShare").disabled = false; renderSources(); }
}
function renderPickerApps() {
  const list = audioApps;
  $("pkApps").innerHTML = list.map(a => `
    <label class="app ${a.self ? "self" : ""}">
      <input type="checkbox" data-exe="${esc(a.exe)}" ${appChecked(a) ? "checked" : ""} ${a.self ? "disabled" : ""}>
      ${a.icon ? `<img src="${a.icon}">` : `<span class="noicon"></span>`}
      <span class="n">${esc(a.name)}${a.playing ? ' <span class="t">🔊 tocando</span>' : ""}</span>
      ${a.self ? '<span class="t">sempre sem som</span>' : ""}
    </label>`).join("") || `<p class="muted tiny">Nenhum app encontrado. <a href="#" id="pkAppsRetry">Atualizar</a></p>`;
  const rb = $("pkAppsRetry"); if (rb) rb.onclick = async (e) => { e.preventDefault(); await refreshAudioApps(); renderPickerApps(); };
  $("pkApps").querySelectorAll("input[data-exe]").forEach(i => i.onchange = () => {
    settings.audioApps[i.dataset.exe] = i.checked; T.setSettings({ audioApps: settings.audioApps }); updateAudioSummary();
  });
  updateAudioSummary();
}
function updateAudioSummary() {
  const on = audioApps.filter(appChecked);
  $("pkAudioSummary").textContent = !$("pkAudio").checked ? "sem som" : on.length ? on.map(a => a.name).slice(0, 3).join(", ") + (on.length > 3 ? ` +${on.length - 3}` : "") : "nenhum app";
}
$("pkAudio").onchange = () => { settings.audioEnabled = $("pkAudio").checked; T.setSettings({ audioEnabled: settings.audioEnabled }); updateAudioSummary(); };
$("pkNewApps").onchange = () => { settings.includeNewApps = $("pkNewApps").checked; T.setSettings({ includeNewApps: settings.includeNewApps }); renderPickerApps(); };
$("pkAudioGear").onclick = async (e) => { e.stopPropagation(); $("pkQualPop").classList.add("hidden"); $("pkAudioPop").classList.toggle("hidden"); await refreshAudioApps(); renderPickerApps(); };
$("pkQualBtn").onclick = (e) => { e.stopPropagation(); $("pkAudioPop").classList.add("hidden"); $("pkQualPop").classList.toggle("hidden"); };
$("picker").addEventListener("click", (e) => {
  if (!e.target.closest(".popover") && !e.target.closest("#pkAudioGear") && !e.target.closest("#pkQualBtn")) { $("pkAudioPop").classList.add("hidden"); $("pkQualPop").classList.add("hidden"); }
});

function qualSummary() {
  const q = settings.q;
  $("pkQualBtn").textContent = `⚙ ${q.res ? q.res + "p" : "Nativa"} · ${q.fps} fps · ${q.codec.split("/")[1]} · ${q.br} Mbps`;
}
function loadQualityUI() {
  qualSummary();
  const q = settings.q;
  $("qRes").value = q.res; $("qFps").value = q.fps; $("qCodec").value = q.codec; $("qHint").value = q.hint; $("qBr").value = q.br; $("qAb").value = q.ab;
  $("qBrL").textContent = q.br + " Mbps"; $("qAbL").textContent = q.ab + " kbps";
}
for (const id of ["qRes", "qFps", "qCodec", "qHint", "qBr", "qAb"]) $(id).oninput = () => {
  settings.q = { res: +$("qRes").value, fps: +$("qFps").value, codec: $("qCodec").value, hint: $("qHint").value, br: +$("qBr").value, ab: +$("qAb").value };
  $("qBrL").textContent = settings.q.br + " Mbps"; $("qAbL").textContent = settings.q.ab + " kbps";
  T.setSettings({ q: settings.q });
  qualSummary();
};
$("pkShare").onclick = () => share();

async function share() {
  if (!pk.sel) return;
  const src = pk.sel;
  closePicker();
  audioEnabled = $("pkAudio").checked;
  try {
    if (live) await changeSource(src);
    else await startLive(src);
  } catch (e) { console.error(e); toast((live ? "Erro ao alterar: " : "Erro ao iniciar: ") + e.message, 6000); T.log("ERRO share", e.message); }
}

// =====================================================================
//  Transmitir
// =====================================================================
let live = null;

async function captureVideo(src) {
  const q = settings.q;
  // "720p/1080p…" vale para o lado menor: numa tela vertical (1080x1920) 720p vira 720x1280, não 404x720
  const portrait = src.width && src.height && src.height > src.width;
  const short = q.res, long = q.res ? Math.round(q.res * 2.4) : 0;
  const maxW = q.res ? (portrait ? short : long) : 7680, maxH = q.res ? (portrait ? long : short) : 7680;
  const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: {
    chromeMediaSource: "desktop", chromeMediaSourceId: src.id, maxWidth: maxW, maxHeight: maxH, maxFrameRate: Math.min(q.fps, 120), minFrameRate: 1 } } });
  const track = stream.getVideoTracks()[0];
  track.contentHint = q.hint;
  return track;
}

async function startLive(src) {
  await ensureAudio(); audioCtx.resume();
  const track = await captureVideo(src);
  live = { src, track, liveId: null, viewers: [], lastOut: null, appliedQ: { ...settings.q } };
  settings.lastSourceId = src.id; T.setSettings({ lastSourceId: src.id });   // o atalho global reusa esta tela
  $("liveVideo").srcObject = new MediaStream([track]);
  $("liveSourceName").textContent = src.name;
  track.onended = () => { toast("A tela/janela capturada foi fechada."); };
  // Áudio com problema não impede a transmissão de vídeo
  try { await refreshAudioApps(); await syncCaptures(); renderMixer(); }
  catch (e) { T.log("ERRO áudio ao iniciar", e.message); toast("Transmitindo sem áudio: " + e.message, 6000); }
  // Se algo falhar daqui pra frente, desfaz tudo (nada de estado pela metade)
  try { await publish(); }
  catch (e) { await stopLive(); throw e; }
  $("myLiveItem").classList.remove("hidden");
  showPanel("live");
  live.timers = [
    setInterval(liveStats, 1000),
    setInterval(async () => { if (!audioEnabled) return; const before = audioApps.map(a => a.exe + a.pids).join(); await refreshAudioApps(); if (audioApps.map(a => a.exe + a.pids).join() !== before) { await syncCaptures(); renderMixer(); } }, 4000),
  ];
  T.log("ao vivo", src.name, JSON.stringify(settings.q));
}

async function publish() {
  const q = settings.q;
  const st = live.track.getSettings();
  const r = await conn.req("startLive", { title: live.src.name, info: { width: st.width, height: st.height, fps: q.fps, codec: q.codec.split("/")[1] } });
  live.liveId = r.liveId;
  const device = new Device();
  await device.load({ routerRtpCapabilities: r.rtpCapabilities });
  const tp = await conn.req("createSendTransport");
  const transport = device.createSendTransport(tp);
  transport.on("connect", ({ dtlsParameters }, cb, eb) => conn.req("connectTransport", { transportId: transport.id, dtlsParameters }).then(cb, eb));
  transport.on("produce", ({ kind, rtpParameters, appData }, cb, eb) =>
    conn.req("produce", { transportId: transport.id, kind, rtpParameters, appData }).then(d => cb({ id: d.id }), eb));
  transport.on("connectionstatechange", (s) => T.log("transporte envio:", s));
  live.device = device; live.transport = transport;
  await produceVideo();
  // Se a faixa da mixagem estiver encerrada por qualquer motivo, cria outra e religa os apps nela
  if (audioDest.stream.getAudioTracks()[0]?.readyState !== "live") {
    const nd = audioCtx.createMediaStreamDestination(); nd.channelCount = 2;
    for (const c of caps.values()) { try { c.gain.disconnect(audioDest); } catch {} c.gain.connect(nd); }
    audioDest = nd;
    T.log("faixa de áudio recriada");
  }
  live.aProducer = await transport.produce({
    track: audioDest.stream.getAudioTracks()[0],
    codecOptions: { opusStereo: true, opusDtx: false, opusFec: true, opusMaxAverageBitrate: q.ab * 1000 },
    encodings: [{ maxBitrate: q.ab * 1000, priority: "high", networkPriority: "high" }],
    stopTracks: false,      // a faixa da mixagem é reaproveitada entre transmissões
  });
}

async function produceVideo() {
  const q = settings.q;
  if (live.vProducer) { live.vProducer.close(); live.vProducer = null; }
  const codecs = live.device.rtpCapabilities.codecs.filter(c => c.kind === "video");
  const codec = codecs.find(c => c.mimeType.toLowerCase() === q.codec.toLowerCase()) || codecs.find(c => c.mimeType === "video/VP9") || codecs[0];
  live.vProducer = await live.transport.produce({
    track: live.track, codec,
    encodings: [{ maxBitrate: q.br * 1e6, maxFramerate: q.fps, priority: "high", networkPriority: "high" }],
    stopTracks: false,      // nós mesmos paramos a captura quando precisa
    codecOptions: { videoGoogleStartBitrate: Math.round(Math.min(q.br * 600, 12000)) },
  });
  live.codec = codec.mimeType.split("/")[1];
  try {
    const p = live.vProducer.rtpSender.getParameters();
    p.degradationPreference = q.hint === "detail" ? "maintain-resolution" : "balanced";
    await live.vProducer.rtpSender.setParameters(p);
  } catch (e) { console.warn(e); }
}

async function restartLive() {
  if (!live) return;
  try { live.transport?.close(); } catch {}
  live.vProducer = live.aProducer = null;
  await publish();
  toast("Transmissão retomada.");
}

// Aplica tela + áudio + qualidade sem encerrar a transmissão (quem assiste não cai).
// Só recaptura a tela quando é preciso; o resto muda na hora.
async function changeSource(src) {
  if (!live.vProducer) { await stopLive(); return startLive(src); }   // transmissão pela metade: recomeça
  const q = settings.q, prev = live.appliedQ || {};
  const changed = [];

  // 1) Tela, resolução ou fps mudaram → nova captura, trocada "a quente"
  if (src.id !== live.src.id || q.res !== prev.res || q.fps !== prev.fps) {
    const old = live.track;
    const track = await captureVideo(src);
    track.onended = () => { toast("A tela/janela capturada foi fechada."); };
    await live.vProducer.replaceTrack({ track });
    live.track = track;
    old.stop();
    $("liveVideo").srcObject = new MediaStream([track]);
    if (src.id !== live.src.id) changed.push("tela");
    if (q.res !== prev.res) changed.push("resolução");
    if (q.fps !== prev.fps) changed.push(`${q.fps} fps`);
  }
  live.src = src;
  settings.lastSourceId = src.id; T.setSettings({ lastSourceId: src.id });
  live.track.contentHint = q.hint;
  $("liveSourceName").textContent = src.name;

  // 2) Codec mudou → recria só o vídeo (quem assiste recebe a faixa nova sozinho)
  if (live.codec !== q.codec.split("/")[1]) { await produceVideo(); changed.push("codec " + live.codec); }
  else {
    try {
      const p = live.vProducer.rtpSender.getParameters();
      p.encodings[0].maxBitrate = q.br * 1e6; p.encodings[0].maxFramerate = q.fps;
      p.degradationPreference = q.hint === "detail" ? "maintain-resolution" : "balanced";
      await live.vProducer.rtpSender.setParameters(p);
      if (q.br !== prev.br) changed.push(`${q.br} Mbps`);
      if (q.hint !== prev.hint) changed.push(q.hint === "detail" ? "nitidez" : "fluidez");
    } catch (e) { T.log("ERRO ajustar vídeo", e.message); }
  }

  // 3) Áudio: bitrate e quais apps
  if (live.aProducer && q.ab !== prev.ab) {
    try { const p = live.aProducer.rtpSender.getParameters(); p.encodings[0].maxBitrate = q.ab * 1000; await live.aProducer.rtpSender.setParameters(p); changed.push(`áudio ${q.ab} kbps`); }
    catch (e) { T.log("ERRO ajustar áudio", e.message); }
  }
  try { await refreshAudioApps(); await syncCaptures(); renderMixer(); } catch (e) { T.log("ERRO áudio", e.message); }

  live.appliedQ = { ...q };
  live.infoKey = null;   // força reenviar resolução/fps/codec para a lista "ao vivo"
  conn.req("updateLive", { title: src.name, info: { fps: q.fps, codec: live.codec } }).catch(() => {});
  showPanel("live");
  toast(changed.length ? "Transmissão atualizada: " + changed.join(", ") : "Transmissão atualizada");
  T.log("alterado:", changed.join(", ") || "nada", JSON.stringify(q));
}

async function stopLive() {
  if (!live) return;
  live.timers?.forEach(clearInterval);
  try { await conn.req("stopLive"); } catch {}
  try { live.transport?.close(); } catch {}
  live.track?.stop();
  stopAllCaptures();
  live = null;
  $("myLiveItem").classList.add("hidden");
  $("liveVideo").srcObject = null;
  showPanel("home");
  renderLives(lives);
}
$("btnStopLive").onclick = stopLive;
$("btnChangeSource").onclick = openPicker;

conn.on("viewers", (list) => {
  if (!live) return;
  live.viewers = list;
  $("liveViewers").textContent = list.length ? `${list.length} assistindo: ${list.map(v => v.nick).join(", ")}` : "Ninguém assistindo ainda";
  $("myLiveMeta").textContent = `${list.length} assistindo`;
});

async function liveStats() {
  if (!live?.vProducer) return;
  const stats = await live.vProducer.getStats();
  let out = null, src = null;
  stats.forEach(r => {
    if (r.type === "outbound-rtp" && r.kind === "video" && !out) out = r;
    if (r.type === "media-source" && r.kind === "video") src = r;   // quadros que a captura entrega de verdade
  });
  if (!out) return;
  let br = 0;
  if (live.lastOut) br = (out.bytesSent - live.lastOut.b) * 8 / ((out.timestamp - live.lastOut.t) / 1000);
  live.lastOut = { b: out.bytesSent, t: out.timestamp };
  const st = live.track.getSettings();
  const lim = { cpu: "CPU/placa de vídeo", bandwidth: "internet (upload)", other: "outro" }[out.qualityLimitationReason];
  const capFps = src?.framesPerSecond != null ? Math.round(src.framesPerSecond) : "?";
  $("liveStats").textContent =
    `Captura:  ${st.width}x${st.height} @ ${capFps} fps reais (meta ${settings.q.fps})\n` +
    `Enviando: ${out.frameWidth || "?"}x${out.frameHeight || "?"} @ ${Math.round(out.framesPerSecond || 0)} fps\n` +
    `Codec:    ${live.codec}${out.encoderImplementation ? " (" + out.encoderImplementation + ")" : ""}\n` +
    `Bitrate:  ${fmtBits(br)}` + (lim ? `\n⚠ Limitado por: ${lim}` : "");
  // No arquivo de log a cada 15 s (para diagnosticar fps/qualidade na máquina de quem transmite)
  live.statN = (live.statN || 0) + 1;
  if (appInfo.autotest || live.statN % 15 === 1) T.log("HOST", $("liveStats").textContent.replace(/\n/g, " | "));
  const key = `${st.width}x${st.height}`;
  if (key !== live.infoKey) { live.infoKey = key; conn.req("updateLive", { info: { width: st.width, height: st.height, fps: settings.q.fps, codec: live.codec } }).catch(() => {}); }
}

// =====================================================================
//  Assistir
// =====================================================================
let watch = null, pendingNick = null, pendingTimer;
function waitForNick(nick) {
  pendingNick = nick;
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => { if (pendingNick === nick) { pendingNick = null; setWatchOverlay("A transmissão terminou.", true); } }, 90000);
  const l = lives.find(x => x.nick === nick); if (l) { pendingNick = null; watchLive(l); }
}
function setWatchOverlay(html, withBack) {
  const o = $("watchOverlay");
  if (!html) { o.classList.add("hidden"); return; }
  o.innerHTML = html.startsWith("<") ? html : `<div>${esc(html)}</div>`;
  if (withBack) { const b = document.createElement("button"); b.className = "secondary"; b.textContent = "Voltar"; b.onclick = () => { leaveWatch(); showPanel("home"); }; o.appendChild(b); }
  o.classList.remove("hidden");
}

async function watchLive(l) {
  if (watch) leaveWatch(true);
  showPanel("watch");
  $("watchTitle").textContent = `${l.nick}${l.title ? " — " + l.title : ""}`;
  setWatchOverlay(`<div class="spinner"></div><div>Conectando à transmissão de ${esc(l.nick)}…</div>`);
  watch = { liveId: l.id, nick: l.nick, consumers: [], last: null };
  renderLives(lives);
  try {
    const r = await conn.req("watch", { liveId: l.id });
    const device = new Device();
    await device.load({ routerRtpCapabilities: r.rtpCapabilities });
    const transport = device.createRecvTransport(r.transport);
    transport.on("connect", ({ dtlsParameters }, cb, eb) => conn.req("connectTransport", { transportId: transport.id, dtlsParameters }).then(cb, eb));
    transport.on("connectionstatechange", (s) => {
      T.log("transporte recebimento:", s);
      if (s === "failed") setWatchOverlay("Não foi possível receber o vídeo (rede bloqueando UDP/TCP para o servidor).", true);
    });
    watch.device = device; watch.transport = transport;
    await consumeAll();
    watch.timer = setInterval(watchStats, 1000);
  } catch (e) {
    setWatchOverlay("Erro: " + e.message, true);
  }
}
async function consumeAll() {
  if (!watch) return;
  const list = await conn.req("consume", { rtpCapabilities: watch.device.rtpCapabilities });
  watch.consumers.forEach(c => c.close());
  watch.consumers = [];
  for (const p of list) {
    const c = await watch.transport.consume({ id: p.id, producerId: p.producerId, kind: p.kind, rtpParameters: p.rtpParameters });
    watch.consumers.push(c);
  }
  const v = $("watchVideo");
  v.srcObject = new MediaStream(watch.consumers.map(c => c.track));
  for (const c of watch.consumers) await conn.req("resume", { consumerId: c.id });
  v.volume = +$("watchVol").value;
  try { await v.play(); } catch {}
  const hasVideo = watch.consumers.some(c => c.kind === "video");
  if (hasVideo) setWatchOverlay("");
  else setWatchOverlay(`<div class="spinner"></div><div>Aguardando o vídeo…</div>`);
}
conn.on("newProducer", ({ liveId }) => { if (watch && watch.liveId === liveId) consumeAll().catch(e => console.warn(e)); });
conn.on("liveEnded", ({ liveId, reason }) => {
  if (!watch || watch.liveId !== liveId) return;
  const nick = watch.nick;
  leaveWatch(true);
  $("watchVideo").srcObject = null;
  if (reason === "caiu" || reason === "reiniciou") { setWatchOverlay(`<div class="spinner"></div><div>A conexão de ${esc(nick)} caiu. Esperando voltar…</div>`); waitForNick(nick); }
  else setWatchOverlay(`${nick} encerrou a transmissão.`, true);
});

function leaveWatch(keepPanel) {
  if (!watch) return;
  clearInterval(watch.timer);
  try { watch.transport?.close(); } catch {}
  conn.req("stopWatching").catch(() => {});
  watch = null;
  if (!keepPanel) { $("watchVideo").srcObject = null; }
  renderLives(lives);
}
$("btnLeave").onclick = () => { pendingNick = null; leaveWatch(); showPanel("home"); };

async function watchStats() {
  if (!watch?.transport) return;
  const stats = await watch.transport.getStats();
  let inV = null, inA = null, pair = null;
  stats.forEach(r => {
    if (r.type === "inbound-rtp" && r.kind === "video") inV = r;
    if (r.type === "inbound-rtp" && r.kind === "audio") inA = r;
    if (r.type === "candidate-pair" && r.nominated) pair = r;
  });
  if (!inV) return;
  let br = 0;
  if (watch.last) br = (inV.bytesReceived - watch.last.b) * 8 / ((inV.timestamp - watch.last.t) / 1000);
  watch.last = { b: inV.bytesReceived, t: inV.timestamp };
  const codec = inV.codecId && stats.get(inV.codecId);
  const ac = inA?.codecId && stats.get(inA.codecId);
  const jb = inV.jitterBufferEmittedCount ? Math.round(inV.jitterBufferDelay / inV.jitterBufferEmittedCount * 1000) : null;
  const txt =
    `${inV.frameWidth || "?"}x${inV.frameHeight || "?"} @ ${Math.round(inV.framesPerSecond || 0)} fps\n` +
    `Vídeo: ${codec ? codec.mimeType.split("/")[1] : "?"} · ${fmtBits(br)}${inV.decoderImplementation ? " · " + inV.decoderImplementation : ""}\n` +
    `Áudio: ${ac ? `opus ${ac.channels || 2}ch` : "—"}\n` +
    `Perdidos: ${Math.max(0, inV.packetsLost || 0)} pacotes · ${inV.framesDropped || 0} quadros\n` +
    (pair?.currentRoundTripTime != null ? `Ping até o servidor: ${Math.round(pair.currentRoundTripTime * 1000)} ms\n` : "") +
    (jb != null ? `Buffer: ${jb} ms` : "");
  $("watchStats").textContent = txt;
  if (appInfo.autotest) T.log("VIEWER", txt.replace(/\n/g, " | "));
}

// Controles do player
const wv = $("watchVideo");
$("watchVol").oninput = () => { wv.volume = +$("watchVol").value; wv.muted = false; $("btnMute").textContent = wv.volume ? "🔊" : "🔇"; };
$("btnMute").onclick = () => { wv.muted = !wv.muted; $("btnMute").textContent = wv.muted ? "🔇" : "🔊"; };
$("btnStats").onclick = () => $("watchStats").classList.toggle("hidden");
$("btnFull").onclick = () => document.fullscreenElement ? document.exitFullscreen() : $("watchStage").requestFullscreen();
wv.ondblclick = () => $("btnFull").onclick();
document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT") return;
  if ($("pWatch").classList.contains("hidden")) return;
  if (e.key === "f" || e.key === "F") $("btnFull").onclick();
  if (e.key === "m" || e.key === "M") $("btnMute").onclick();
});

// =====================================================================
//  Teste automático (TRANSMITADA_AUTOTEST=host|viewer)
// =====================================================================
async function autotest() {
  if (appInfo.autotest === "host" || appInfo.autotest === "hostserver") {
    const srcs = await T.getSources();
    audioEnabled = true;
    const want = appInfo.autotestSrc === "window" ? srcs.find(s => s.type === "window") : srcs.find(s => s.type === "screen");
    T.log("fonte de teste:", want.type, want.name);
    await startLive(want);
  } else if (appInfo.autotest === "restart") {
    // transmitir → encerrar → transmitir de novo (o caso do "track ended")
    const srcs = await T.getSources(); const scr = srcs.find(s => s.type === "screen");
    audioEnabled = true;
    await startLive(scr); T.log("CICLO 1 ok");
    await sleep(4000); await stopLive(); T.log("CICLO parado");
    await sleep(1500);
    try { await startLive(scr); T.log("CICLO 2 ok"); } catch (e) { T.log("CICLO 2 FALHOU", e.message); }
    await sleep(3000);
    try { settings.q.codec = "video/VP9"; await changeSource(scr); T.log("TROCA de codec ok", live.codec); } catch (e) { T.log("TROCA FALHOU", e.message); }
  } else if (appInfo.autotest === "alter") {
    // Ao vivo: troca tela + resolução + fps + bitrate; depois só o bitrate do áudio
    const srcs = await T.getSources(); const screens = srcs.filter(s => s.type === "screen");
    audioEnabled = true;
    await startLive(screens[0]); T.log("ALTER inicio", screens[0].name);
    await sleep(6000);
    settings.q = { ...settings.q, res: 720, fps: 30, br: 5 };
    await changeSource(screens[1] || screens[0]); T.log("ALTER 1 feito", (screens[1] || screens[0]).name);
    await sleep(6000);
    const before = live.track.id;
    settings.q = { ...settings.q, ab: 128 };
    await changeSource(live.src); T.log("ALTER 2 feito; recapturou?", live.track.id !== before);
  } else if (appInfo.autotest === "settings") {
    $("btnSettings").click();
  } else if (appInfo.autotest === "livepicker") {
    const srcs = await T.getSources();
    await startLive(srcs.find(s => s.type === "screen"));
    await sleep(2500); await openPicker();
  } else if (appInfo.autotest === "picker") {
    await openPicker();
    await sleep(1500); $("pkAudioGear").click();
  } else if (appInfo.autotest === "viewer") {
    while (!lives.length) await sleep(500);
    watchLive(lives[0]);
    $("watchStats").classList.remove("hidden");
  }
}

init();

// =====================================================================
//  Bancada de fps (TRANSMITADA_AUTOTEST=fpsbench): quantos quadros cada método de captura entrega
// =====================================================================
async function countFrames(track, ms) {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  let n = 0; const end = performance.now() + ms;
  while (performance.now() < end) { const { value, done } = await reader.read(); if (done) break; n++; value.close(); }
  reader.cancel().catch(() => {});
  return n / (ms / 1000);
}
async function fpsBench() {
  const srcs = await T.getSources();
  const scr = srcs.find(s => s.type === "screen");
  T.log("BENCH fonte", scr.name, scr.width + "x" + scr.height, scr.refresh + "Hz");
  for (const fps of [60, 120]) {
    let s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: {
      chromeMediaSource: "desktop", chromeMediaSourceId: scr.id, maxWidth: 7680, maxHeight: 7680, maxFrameRate: fps } } });
    let tr = s.getVideoTracks()[0]; await sleep(800);
    T.log(`BENCH legado     pedido ${fps}: ${(await countFrames(tr, 4000)).toFixed(1)} fps reais`); tr.stop();
    await T.selectSource(scr.id);
    s = await navigator.mediaDevices.getDisplayMedia({ audio: false, video: { frameRate: { ideal: fps, max: fps }, width: { max: 7680 }, height: { max: 7680 } } });
    tr = s.getVideoTracks()[0]; await sleep(800);
    T.log(`BENCH displayMedia pedido ${fps}: ${(await countFrames(tr, 4000)).toFixed(1)} fps reais`, JSON.stringify(tr.getSettings()));
    tr.stop();
  }
  T.log("BENCH fim");
}

// =====================================================================
//  Atalho global (Configurações)
// =====================================================================
const KEYNAMES = { Space: "Space", Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown", Insert: "Insert", Delete: "Delete",
  Pause: "Pause", ScrollLock: "Scrolllock", PrintScreen: "PrintScreen", Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[",
  BracketRight: "]", Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/", Backslash: "\\", ArrowUp: "Up", ArrowDown: "Down",
  ArrowLeft: "Left", ArrowRight: "Right", NumpadAdd: "numadd", NumpadSubtract: "numsub", NumpadMultiply: "nummult", NumpadDivide: "numdiv", NumpadDecimal: "numdec" };
function accelFromEvent(e) {
  const mods = [];
  if (e.ctrlKey) mods.push("Ctrl"); if (e.altKey) mods.push("Alt"); if (e.shiftKey) mods.push("Shift"); if (e.metaKey) mods.push("Super");
  const c = e.code; let k = null;
  if (/^Key[A-Z]$/.test(c)) k = c.slice(3);
  else if (/^Digit\d$/.test(c)) k = c.slice(5);
  else if (/^F\d{1,2}$/.test(c)) k = c;
  else if (/^Numpad\d$/.test(c)) k = "num" + c.slice(6);
  else k = KEYNAMES[c] || null;
  if (!k) return null;                                   // ainda só apertou Ctrl/Alt/Shift
  const solo = /^F\d+$/.test(k) || ["Pause", "Scrolllock", "Insert", "PrintScreen"].includes(k);
  if (!mods.length && !solo) return { error: "Use Ctrl, Alt ou Shift junto com a tecla (ou uma tecla F1–F24 sozinha)." };
  return { accel: [...mods, k].join("+") };
}
const showAccel = (a) => a ? a.replace(/\+/g, " + ") : "";

async function applyShortcutSetting(silent) {
  const on = settings.shortcutOn && settings.shortcut;
  const r = await T.setShortcut(on ? settings.shortcut : null);
  const msg = $("stShortcutMsg");
  if (!on) { msg.className = "tiny muted"; msg.textContent = settings.shortcut ? "Atalho desligado." : "Nenhuma tecla escolhida."; return; }
  msg.className = "tiny " + (r.ok ? "ok" : "bad");
  msg.textContent = r.ok ? `Ativo: ${showAccel(settings.shortcut)} inicia/encerra a transmissão.`
                         : `Não consegui usar ${showAccel(settings.shortcut)}: outro programa já usa essa combinação. Escolha outra.`;
  if (!r.ok && !silent) toast(msg.textContent, 5000);
}

$("btnSettings").onclick = () => {
  $("stShortcutOn").checked = !!settings.shortcutOn;
  $("stShortcutKey").value = showAccel(settings.shortcut);
  $("stNotify").checked = settings.shortcutNotify !== false;
  $("settingsModal").classList.remove("hidden");
  applyShortcutSetting(true);
};
$("stClose").onclick = $("stDone").onclick = () => { $("settingsModal").classList.add("hidden"); };
$("stShortcutOn").onchange = async () => {
  settings.shortcutOn = $("stShortcutOn").checked;
  await T.setSettings({ shortcutOn: settings.shortcutOn });
  if (settings.shortcutOn && !settings.shortcut) { $("stShortcutKey").focus(); }
  applyShortcutSetting();
};
$("stNotify").onchange = () => { settings.shortcutNotify = $("stNotify").checked; T.setSettings({ shortcutNotify: settings.shortcutNotify }); };
// Gravar a combinação: enquanto grava, o atalho atual fica desligado (senão ele "engole" as teclas)
const keyBox = $("stShortcutKey");
keyBox.onfocus = () => { keyBox.classList.add("rec"); keyBox.value = ""; keyBox.placeholder = "Aperte a combinação…"; T.setShortcut(null); };
keyBox.onblur = () => { keyBox.classList.remove("rec"); keyBox.placeholder = "Clique aqui e aperte as teclas"; keyBox.value = showAccel(settings.shortcut); applyShortcutSetting(true); };
keyBox.onkeydown = async (e) => {
  e.preventDefault(); e.stopPropagation();
  if (e.key === "Escape") { keyBox.blur(); return; }
  const r = accelFromEvent(e);
  if (!r) { keyBox.value = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift"].filter(Boolean).join(" + ") + " + …"; return; }
  if (r.error) { $("stShortcutMsg").className = "tiny bad"; $("stShortcutMsg").textContent = r.error; return; }
  settings.shortcut = r.accel;
  if (!settings.shortcutOn) { settings.shortcutOn = true; $("stShortcutOn").checked = true; }
  await T.setSettings({ shortcut: settings.shortcut, shortcutOn: settings.shortcutOn });
  keyBox.blur();
};
$("stShortcutClear").onclick = async () => {
  settings.shortcut = ""; settings.shortcutOn = false; $("stShortcutOn").checked = false; keyBox.value = "";
  await T.setSettings({ shortcut: "", shortcutOn: false });
  applyShortcutSetting();
};

// O que o atalho faz: liga ou desliga a transmissão com a última tela/configuração usada
let shortcutBusy = false;
function shortcutNote(body) {
  toast(body);
  if (settings.shortcutNotify !== false) T.notify("Transmitada", body);
}
async function shortcutToggle() {
  if (shortcutBusy || $("vApp").classList.contains("hidden") || !conn.ws || conn.ws.readyState !== 1) return;
  shortcutBusy = true;
  try {
    if (live) { await stopLive(); shortcutNote("Transmissão encerrada"); }
    else {
      const srcs = await T.getSources();
      const src = srcs.find(s => s.id === settings.lastSourceId) || srcs.find(s => s.type === "screen");
      if (!src) throw new Error("nenhuma tela encontrada");
      audioEnabled = settings.audioEnabled !== false;
      closePicker();
      await startLive(src);
      shortcutNote(`Ao vivo: ${src.name} · ${settings.q.fps} fps`);
    }
  } catch (e) { shortcutNote("Atalho: " + e.message); T.log("ERRO atalho", e.message); }
  finally { shortcutBusy = false; }
}
T.onShortcut(() => { T.log("atalho global acionado"); shortcutToggle(); });
