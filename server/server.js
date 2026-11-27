// Transmitada — servidor
// - Login com senha do grupo (desafio HMAC, a senha nunca trafega)
// - Lista de quem está ao vivo (presença em tempo real)
// - SFU mediasoup: quem transmite envia 1 vez, o servidor replica para cada espectador.
//   Todos conectam PARA o servidor, então funciona mesmo atrás de CGNAT.
"use strict";
const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const os = require("os");
const { WebSocketServer } = require("ws");
const mediasoup = require("mediasoup");

// ---------------------------------------------------------------- config
const CONFIG_FILE = process.env.TRANSMITADA_CONFIG || path.join(__dirname, "config.json");
function loadConfig() {
  if (!fs.existsSync(path.dirname(CONFIG_FILE))) fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  let cfg = {};
  if (fs.existsSync(CONFIG_FILE)) cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  let changed = false;
  const def = (k, v) => { if (cfg[k] === undefined) { cfg[k] = v; changed = true; } };
  def("password", crypto.randomBytes(9).toString("base64url"));
  def("port", 7000);            // WebSocket (sinalização) — TCP
  def("rtcPort", 40000);        // mídia — UDP e TCP
  def("publicIp", "");          // IP público da VPS (vazio = detectar / 127.0.0.1 em teste local)
  def("maxBitrateMbps", 50);    // limite de entrada por transmissão
  if (changed) fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  // variáveis de ambiente têm prioridade
  if (process.env.PASSWORD) cfg.password = process.env.PASSWORD;
  if (process.env.PORT) cfg.port = +process.env.PORT;
  if (process.env.RTC_PORT) cfg.rtcPort = +process.env.RTC_PORT;
  if (process.env.PUBLIC_IP) cfg.publicIp = process.env.PUBLIC_IP;
  if (process.env.LAN_IP) cfg.lanIp = process.env.LAN_IP;
  return cfg;
}
let cfg = {};
let log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const MEDIA_CODECS = [
  { kind: "audio", mimeType: "audio/opus", clockRate: 48000, channels: 2 },
  { kind: "video", mimeType: "video/H264", clockRate: 90000,
    parameters: { "packetization-mode": 1, "profile-level-id": "640034", "level-asymmetry-allowed": 1, "x-google-start-bitrate": 6000 } },
  { kind: "video", mimeType: "video/H264", clockRate: 90000,
    parameters: { "packetization-mode": 1, "profile-level-id": "42e034", "level-asymmetry-allowed": 1, "x-google-start-bitrate": 6000 } },
  { kind: "video", mimeType: "video/VP9", clockRate: 90000, parameters: { "profile-id": 0, "x-google-start-bitrate": 6000 } },
  { kind: "video", mimeType: "video/AV1", clockRate: 90000 },
  { kind: "video", mimeType: "video/VP8", clockRate: 90000, parameters: { "x-google-start-bitrate": 6000 } },
];

// ---------------------------------------------------------------- estado
let worker, webRtcServer;
const clients = new Map();   // ws -> Client
const lives = new Map();     // liveId -> Live

/** @typedef {{id:string, nick:string, ws:any, authed:boolean, nonce:string, transports:Map, liveId?:string, watching?:string}} Client */

async function startMediasoup() {
  const workerOpts = { logLevel: "warn" };
  if (cfg.workerBin) process.env.MEDIASOUP_WORKER_BIN = cfg.workerBin;
  worker = await mediasoup.createWorker(workerOpts);
  worker.on("died", () => { console.error("mediasoup worker morreu"); if (require.main === module) process.exit(1); });
  const announced = cfg.publicIp || firstLocalIp();
  const listenInfos = [
    { protocol: "udp", ip: "0.0.0.0", announcedAddress: announced, port: cfg.rtcPort },
    { protocol: "tcp", ip: "0.0.0.0", announcedAddress: announced, port: cfg.rtcPort },
  ];
  // Servidor em casa: anuncia também o IP da rede local (porta rtcPort+1), para quem está
  // na mesma rede (inclusive o próprio PC) não depender do "loopback" do roteador.
  if (cfg.lanIp && cfg.lanIp !== announced) {
    listenInfos.push({ protocol: "udp", ip: "0.0.0.0", announcedAddress: cfg.lanIp, port: cfg.rtcPort + 1 });
    listenInfos.push({ protocol: "tcp", ip: "0.0.0.0", announcedAddress: cfg.lanIp, port: cfg.rtcPort + 1 });
  }
  webRtcServer = await worker.createWebRtcServer({ listenInfos });
}
function firstLocalIp() {
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === "IPv4" && !i.internal) return i.address;
  return "127.0.0.1";
}

// ---------------------------------------------------------------- helpers
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function notify(ws, name, data) { send(ws, { notify: name, data }); }
function broadcast(name, data, except) {
  for (const [ws, c] of clients) if (c.authed && ws !== except) notify(ws, name, data);
}
function liveSummary(l) {
  return { id: l.id, nick: l.owner.nick, title: l.title, startedAt: l.startedAt, viewers: l.viewers.size,
           width: l.info.width, height: l.info.height, fps: l.info.fps, codec: l.info.codec, hasThumb: !!l.thumb };
}
function livesList() { return [...lives.values()].map(liveSummary); }
function usersList() { return [...clients.values()].filter(c => c.authed).map(c => ({ id: c.id, nick: c.nick, live: !!c.liveId, watching: c.watching || null })); }
function pushPresence() { broadcast("lives", livesList()); broadcast("users", usersList()); }

async function createTransport(client, router) {
  const t = await router.createWebRtcTransport({
    webRtcServer, enableUdp: true, enableTcp: true, preferUdp: true,
    initialAvailableOutgoingBitrate: 8_000_000,
  });
  client.transports.set(t.id, t);
  t.on("routerclose", () => client.transports.delete(t.id));
  return {
    id: t.id, iceParameters: t.iceParameters, iceCandidates: t.iceCandidates,
    dtlsParameters: t.dtlsParameters, sctpParameters: t.sctpParameters,
  };
}

function endLive(liveId, reason) {
  const l = lives.get(liveId); if (!l) return;
  lives.delete(liveId);
  for (const v of l.viewers.values()) { v.client.watching = undefined; notify(v.client.ws, "liveEnded", { liveId, reason }); }
  l.router.close();
  l.owner.liveId = undefined;
  log(`ao vivo encerrado: ${l.owner.nick} (${reason})`);
  pushPresence();
}

function leaveWatch(client) {
  const l = client.watching && lives.get(client.watching);
  if (l) {
    const v = l.viewers.get(client.id);
    if (v) { v.consumers.forEach(c => c.close()); v.transport && v.transport.close(); l.viewers.delete(client.id); }
    notify(l.owner.ws, "viewers", [...l.viewers.values()].map(v => ({ id: v.client.id, nick: v.client.nick })));
  }
  client.watching = undefined;
  pushPresence();
}

// ---------------------------------------------------------------- métodos
const methods = {
  async login(c, { nick, proof, version }) {
    const expected = crypto.createHmac("sha256", cfg.password).update(c.nonce).digest();
    const got = Buffer.from(String(proof || ""), "hex");
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) throw new Error("Senha incorreta");
    nick = String(nick || "").trim().slice(0, 24);
    if (!nick) throw new Error("Escolha um apelido");
    c.nick = nick; c.authed = true;
    log(`entrou: ${nick} (v${version || "?"})`);
    setTimeout(pushPresence, 0);
    return { id: c.id, lives: livesList(), users: usersList(), rtpCapabilities: null };
  },

  // ----- transmitir
  async startLive(c, { title, info }) {
    if (c.liveId) endLive(c.liveId, "reiniciou");
    const router = await worker.createRouter({ mediaCodecs: MEDIA_CODECS });
    const id = crypto.randomBytes(6).toString("hex");
    const l = { id, owner: c, title: String(title || "").slice(0, 60), startedAt: Date.now(), router,
                producers: new Map(), viewers: new Map(), info: info || {}, thumb: null };
    lives.set(id, l); c.liveId = id;
    log(`ao vivo: ${c.nick} ${JSON.stringify(info || {})}`);
    return { liveId: id, rtpCapabilities: router.rtpCapabilities };
  },
  async createSendTransport(c) {
    const l = lives.get(c.liveId); if (!l) throw new Error("Você não está ao vivo");
    const p = await createTransport(c, l.router);
    const t = c.transports.get(p.id);
    await t.setMaxIncomingBitrate(cfg.maxBitrateMbps * 1e6);
    return p;
  },
  async connectTransport(c, { transportId, dtlsParameters }) {
    const t = c.transports.get(transportId); if (!t) throw new Error("transporte não existe");
    await t.connect({ dtlsParameters });
    return {};
  },
  async produce(c, { transportId, kind, rtpParameters, appData }) {
    const l = lives.get(c.liveId); if (!l) throw new Error("Você não está ao vivo");
    const t = c.transports.get(transportId);
    const old = l.producers.get(kind); if (old) old.close();
    const producer = await t.produce({ kind, rtpParameters, appData });
    l.producers.set(kind, producer);
    // espectadores já assistindo recebem a nova faixa
    for (const v of l.viewers.values()) notify(v.client.ws, "newProducer", { liveId: l.id, kind });
    pushPresence();
    return { id: producer.id };
  },
  async updateLive(c, { info, title }) {
    const l = lives.get(c.liveId); if (!l) return {};
    if (info) l.info = { ...l.info, ...info };
    if (title !== undefined) l.title = String(title).slice(0, 60);
    pushPresence();
    return {};
  },
  async thumb(c, { jpeg }) {
    const l = lives.get(c.liveId); if (!l || typeof jpeg !== "string" || jpeg.length > 200_000) return {};
    l.thumb = jpeg;
    broadcast("thumb", { liveId: l.id, jpeg }, c.ws);
    return {};
  },
  async stopLive(c) { if (c.liveId) endLive(c.liveId, "encerrado"); return {}; },

  // ----- assistir
  async watch(c, { liveId }) {
    if (c.watching) leaveWatch(c);
    const l = lives.get(liveId); if (!l) throw new Error("Essa transmissão já acabou");
    if (l.owner === c) throw new Error("Você não pode assistir a si mesmo");
    const p = await createTransport(c, l.router);
    l.viewers.set(c.id, { client: c, transport: c.transports.get(p.id), consumers: new Map() });
    c.watching = liveId;
    notify(l.owner.ws, "viewers", [...l.viewers.values()].map(v => ({ id: v.client.id, nick: v.client.nick })));
    pushPresence();
    return { rtpCapabilities: l.router.rtpCapabilities, transport: p, thumb: l.thumb, info: l.info, nick: l.owner.nick };
  },
  async consume(c, { rtpCapabilities }) {
    const l = lives.get(c.watching); if (!l) throw new Error("Essa transmissão já acabou");
    const v = l.viewers.get(c.id);
    const out = [];
    for (const [kind, producer] of l.producers) {
      if (v.consumers.has(kind)) { v.consumers.get(kind).close(); v.consumers.delete(kind); }
      if (!l.router.canConsume({ producerId: producer.id, rtpCapabilities })) continue;
      const consumer = await v.transport.consume({ producerId: producer.id, rtpCapabilities, paused: true });
      v.consumers.set(kind, consumer);
      consumer.on("producerclose", () => { v.consumers.delete(kind); });
      out.push({ id: consumer.id, producerId: producer.id, kind, rtpParameters: consumer.rtpParameters });
    }
    return out;
  },
  async resume(c, { consumerId }) {
    const l = lives.get(c.watching); if (!l) return {};
    const v = l.viewers.get(c.id);
    for (const cons of v.consumers.values()) if (cons.id === consumerId) { await cons.resume(); if (cons.kind === "video") await cons.requestKeyFrame(); }
    return {};
  },
  async keyframe(c) {
    const l = lives.get(c.watching); if (!l) return {};
    const v = l.viewers.get(c.id);
    const cons = v && v.consumers.get("video"); if (cons) await cons.requestKeyFrame();
    return {};
  },
  async stopWatching(c) { leaveWatch(c); return {}; },

  async ping() { return { t: Date.now() }; },
};

// ---------------------------------------------------------------- rede
// Inicia o servidor. `options` sobrescreve o config.json (usado pelo app quando hospeda no PC).
async function startServer(options = {}) {
  cfg = options.noConfigFile ? { port: 7000, rtcPort: 40000, maxBitrateMbps: 50, ...options } : { ...loadConfig(), ...options };
  if (options.log) log = options.log;
  await startMediasoup();
  const server = http.createServer((req, res) => {
    if (req.url === "/health") { res.writeHead(200); return res.end("ok"); }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("Servidor Transmitada rodando. Use o app para conectar.\n");
  });
  const wss = new WebSocketServer({ server, maxPayload: 1_000_000 });

  wss.on("connection", (ws, req) => {
    const c = { id: crypto.randomBytes(6).toString("hex"), nick: "", ws, authed: false,
                nonce: crypto.randomBytes(16).toString("hex"), transports: new Map() };
    clients.set(ws, c);
    notify(ws, "challenge", { nonce: c.nonce });
    ws.isAlive = true; ws.on("pong", () => { ws.isAlive = true; });

    ws.on("message", async (raw) => {
      let msg; try { msg = JSON.parse(raw); } catch { return; }
      const fn = methods[msg.method];
      if (!fn) return send(ws, { id: msg.id, ok: false, error: "método desconhecido" });
      if (!c.authed && msg.method !== "login") return send(ws, { id: msg.id, ok: false, error: "faça login" });
      try { send(ws, { id: msg.id, ok: true, data: await fn(c, msg.data || {}) }); }
      catch (e) { send(ws, { id: msg.id, ok: false, error: e.message }); }
    });
    ws.on("close", () => {
      if (c.liveId) endLive(c.liveId, "caiu");
      if (c.watching) leaveWatch(c);
      c.transports.forEach(t => t.close());
      clients.delete(ws);
      if (c.authed) { log(`saiu: ${c.nick}`); pushPresence(); }
    });
  });
  // derruba conexões mortas
  const pinger = setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) ws.terminate(); else { ws.isAlive = false; ws.ping(); } } }, 15000);

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, () => {
      log(`Transmitada servidor ouvindo em :${cfg.port} (sinalização) e :${cfg.rtcPort} UDP/TCP (mídia)`);
      log(`IP anunciado: ${cfg.publicIp || firstLocalIp() + " (local — defina publicIp na VPS)"}${cfg.lanIp ? " + rede local " + cfg.lanIp : ""}`);
      if (!options.noConfigFile) log(`Senha do grupo: ${cfg.password}   (em ${CONFIG_FILE})`);
      resolve();
    });
  });

  return {
    cfg,
    stats: () => ({ users: [...clients.values()].filter(c => c.authed).length, lives: lives.size }),
    async stop() {
      clearInterval(pinger);
      for (const ws of wss.clients) try { ws.terminate(); } catch {}
      for (const id of [...lives.keys()]) endLive(id, "servidor desligado");
      clients.clear();
      await new Promise(r => { wss.close(() => r()); });
      await new Promise(r => server.close(() => r()));
      worker.close();
    },
  };
}

module.exports = { startServer };
if (require.main === module) startServer().catch(e => { console.error(e); process.exit(1); });
