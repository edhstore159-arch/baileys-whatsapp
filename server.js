/**
 * Baileys WhatsApp Sidecar for LegalFlow / Espírito Santo AI
 * - Connects to WhatsApp via QR or pairing code (Baileys)
 * - Exposes minimal HTTP API for the FastAPI backend
 * - Forwards inbound messages to the backend webhook
 * - Persists Baileys auth on disk (Railway volume) or Supabase (AUTH_STORAGE)
 */
const express = require("express");
const QRCode = require("qrcode");
const axios = require("axios");
const pino = require("pino");
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  downloadMediaMessage,
} = require("@whiskeysockets/baileys");
const { useAuthState, clearAuthState } = require("./authState");

// Render injects PORT and it must take precedence over BAILEYS_PORT.
const PORT = parseInt(process.env.PORT || process.env.BAILEYS_PORT || "8002", 10);
const INTERNAL_TOKEN = process.env.BAILEYS_INTERNAL_TOKEN || "legalflow-baileys-2026";
const KEEP_ALIVE_INTERVAL_MS = parseInt(process.env.KEEP_ALIVE_INTERVAL_MS || "25000", 10);
const CONNECT_TIMEOUT_MS = parseInt(process.env.CONNECT_TIMEOUT_MS || "60000", 10);
const BACKEND_WEBHOOK = process.env.BACKEND_WEBHOOK || "https://backend-gygy.onrender.com/api/whatsapp/webhook/baileys";
const BACKEND_PING_MS = parseInt(process.env.BACKEND_PING_MS || "600000", 10);
const WEBHOOK_RETRY_DELAYS_MS = [0, 5000, 15000, 30000];

// Render free sleeps after ~15 min: retry so the first message after waking is not lost.
async function forwardToBackend(payload) {
  for (let i = 0; i < WEBHOOK_RETRY_DELAYS_MS.length; i++) {
    if (WEBHOOK_RETRY_DELAYS_MS[i]) await new Promise((r) => setTimeout(r, WEBHOOK_RETRY_DELAYS_MS[i]));
    try {
      await axios.post(BACKEND_WEBHOOK, payload, { timeout: 60000, maxBodyLength: 50 * 1024 * 1024 });
      return true;
    } catch (error) {
      const status = error.response?.status;
      console.warn(`[baileys] webhook attempt ${i + 1} failed:`, status || error.message);
      if (status && status >= 400 && status < 500) return false;
    }
  }
  return false;
}

// Keeps the Render backend awake (Railway runs 24h).
function startBackendPing() {
  if (!BACKEND_PING_MS) return;
  const healthUrl = `${new URL(BACKEND_WEBHOOK).origin}/api/health`;
  const ping = () => axios.get(healthUrl, { timeout: 60000 })
    .then(() => console.log("[baileys] backend ping ok"))
    .catch((e) => console.warn("[baileys] backend ping failed:", e.message));
  ping();
  setInterval(ping, BACKEND_PING_MS);
}
// Optional international-format phone number, digits only. QR remains available if unset.
// Código de pareamento só se BAILEYS_PAIRING_MODE=true; o padrão é QR Code (o pareamento falhava com 401).
const PAIRING_PHONE = process.env.BAILEYS_PAIRING_MODE === "true"
  ? String(process.env.BAILEYS_PAIRING_PHONE || "").replace(/\D/g, "")
  : "";

const logger = pino({ level: "warn" });
let sock = null;
let qrRaw = null;
let qrDataUri = null;
let qrGeneratedAt = null;
let connectionState = "close";
let lastError = null;
let lastDisconnectCode = null;
let waVersion = null;
let me = null;
let reconnectAttempts = 0;
let reconnectTimer = null;
const MAX_BACKOFF_MS = 60_000;
const jidRouteCache = new Map();

function jidToPhone(jid) {
  if (!jid) return "";
  return String(jid).split("@")[0].split(":")[0];
}

function resolvePhoneAndJid(msg) {
  const key = msg.key || {};
  const remoteJid = key.remoteJid || "";
  const senderPn = msg.senderPn || key.senderPn || null;
  const participantPn = msg.participantPn || key.participantPn || null;
  const altJid = key.remoteJidAlt || null;
  const phoneJid = [senderPn, participantPn, altJid].find(
    (candidate) => typeof candidate === "string" && candidate.endsWith("@s.whatsapp.net"),
  ) || null;
  const phone = jidToPhone(phoneJid || remoteJid);
  return { phone, remoteJid, phoneJid, isLid: remoteJid.endsWith("@lid") };
}

function scheduleStart(delayMs) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startSock().catch((error) => {
      console.error("[baileys] start failed:", error);
      scheduleStart(5000);
    });
  }, delayMs);
}

async function startSock() {
  const auth = await useAuthState();
  const { version } = await fetchLatestBaileysVersion().catch(() => ({
    version: [2, 3000, 1015901307],
  }));
  waVersion = version;

  const currentSock = makeWASocket({
    version,
    auth: auth.state,
    // Perfil de navegador desktop reconhecido pelo WhatsApp (evita 401/428 antes do QR).
    browser: Browsers.macOS("Google Chrome"),
    logger,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    defaultQueryTimeoutMs: 120_000,
    keepAliveIntervalMs: KEEP_ALIVE_INTERVAL_MS,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    shouldIgnoreJid: (jid) => !jid ? false : jid === "status@broadcast" || jid.endsWith("@broadcast"),
    getMessage: async () => undefined,
    retryRequestDelayMs: 350,
  });
  sock = currentSock;

  currentSock.ev.on("creds.update", () => {
    auth.saveCreds().catch((error) => console.error("[baileys] credential persistence failed:", error.message));
  });

  currentSock.ev.on("connection.update", async (update) => {
    if (sock !== currentSock) return;
    const { connection, lastDisconnect } = update;
    let qr = update.qr;
    if (qr) {
      // Baileys 7 prefixa a URL wa.me; o WhatsApp só lê o conteúdo após '#'
      qr = qr.includes('#') ? qr.split('#').pop() : qr;
      qrRaw = qr;
      try {
        qrDataUri = await QRCode.toDataURL(qr, { margin: 1, scale: 6 });
      } catch (error) {
        qrDataUri = null;
        console.warn("[baileys] QR rendering failed:", error.message);
      }
      qrGeneratedAt = Date.now();
      connectionState = "connecting";
      console.log("[baileys] QR generated (available via /api/whatsapp/baileys/qr)");
    }
    if (connection) connectionState = connection;
    if (connection === "open") {
      qrRaw = null;
      qrDataUri = null;
      qrGeneratedAt = null;
      lastError = null;
      reconnectAttempts = 0;
      me = currentSock.user || null;
      console.log("[baileys] connected as", me?.id);
    }
    if (connection !== "close") return;

    const code = lastDisconnect?.error?.output?.statusCode;
    lastDisconnectCode = code ?? null;
    lastError = lastDisconnect?.error?.message || null;
    const loggedOut = code === DisconnectReason.loggedOut;
    const replaced = code === 440 || /replaced|conflict/i.test(lastError || "");
    const qrEnded = /QR refs attempts ended|QR refs/i.test(lastError || "");
    console.log("[baileys] connection closed", { code, loggedOut, replaced, qrEnded, attempts: reconnectAttempts });

    if (loggedOut || qrEnded) {
      console.log("[baileys] clearing expired/invalid auth state");
      try {
        await clearAuthState();
      } catch (error) {
        lastError = error.message;
        console.error("[baileys] could not clear auth state:", error.message);
      }
      qrRaw = null;
      qrDataUri = null;
      qrGeneratedAt = null;
      me = null;
      reconnectAttempts = 0;
      scheduleStart(1500);
    } else if (replaced) {
      console.warn("[baileys] SESSION CONFLICT: another Baileys instance is logged in.");
      connectionState = "conflicted";
      lastError = "Sessão em uso em outro servidor. Desconecte a outra instância ou faça logout e escaneie o QR novamente.";
      me = null;
    } else {
      reconnectAttempts += 1;
      const delay = Math.min(MAX_BACKOFF_MS, 3000 * (2 ** Math.min(reconnectAttempts - 1, 5)));
      console.log(`[baileys] reconnecting in ${Math.round(delay / 1000)}s (attempt ${reconnectAttempts})`);
      scheduleStart(delay);
    }
  });

  currentSock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      try {
        if (!msg.message || msg.key?.fromMe) continue;
        const remote = msg.key?.remoteJid || "";
        if (remote.endsWith("@g.us") || remote.endsWith("@broadcast") || remote === "status@broadcast") continue;

        const { phone, remoteJid, phoneJid, isLid } = resolvePhoneAndJid(msg);
        if (!phone) continue;
        jidRouteCache.set(phone, remoteJid);
        if (phoneJid) jidRouteCache.set(jidToPhone(phoneJid), remoteJid);

        const m = msg.message;
        let text = "";
        let audioBase64 = null;
        let audioMime = null;
        let imageBase64 = null;
        let imageMime = null;
        let imageCaption = null;
        if (m.conversation) text = m.conversation;
        else if (m.extendedTextMessage?.text) text = m.extendedTextMessage.text;
        else if (m.imageMessage) {
          imageCaption = m.imageMessage.caption || null;
          text = imageCaption || "[Imagem recebida]";
          try {
            const buffer = await downloadMediaMessage(msg, "buffer", {}, { logger });
            imageBase64 = Buffer.from(buffer).toString("base64");
            imageMime = m.imageMessage.mimetype || "image/jpeg";
          } catch (error) {
            console.warn("[baileys] image download failed:", error.message);
          }
        } else if (m.audioMessage) {
          try {
            const buffer = await downloadMediaMessage(msg, "buffer", {}, { logger });
            audioBase64 = Buffer.from(buffer).toString("base64");
            audioMime = m.audioMessage.mimetype || "audio/ogg; codecs=opus";
            text = "[Áudio recebido]";
          } catch (error) {
            console.warn("[baileys] audio download failed:", error.message);
            text = "[Áudio recebido - falha ao baixar]";
          }
        } else if (m.documentMessage) {
          const docMime = m.documentMessage.mimetype || "";
          if (docMime.startsWith("image/")) {
            try {
              const buffer = await downloadMediaMessage(msg, "buffer", {}, { logger });
              imageBase64 = Buffer.from(buffer).toString("base64");
              imageMime = docMime;
              imageCaption = m.documentMessage.caption || m.documentMessage.fileName || null;
              text = imageCaption || "[Documento-imagem recebido]";
            } catch (_) {
              text = "[Documento recebido]";
            }
          } else {
            text = `[Documento: ${m.documentMessage.fileName || "arquivo"}]`;
          }
        } else if (m.videoMessage) text = "[Vídeo recebido]";
        else if (m.stickerMessage) text = "[Sticker]";
        else continue;

        const payload = {
          token: INTERNAL_TOKEN,
          phone,
          jid: remoteJid,
          phone_jid: phoneJid,
          is_lid: isLid,
          name: msg.pushName || phone,
          text,
          audio_base64: audioBase64,
          audio_mime: audioMime,
          image_base64: imageBase64,
          image_mime: imageMime,
          image_caption: imageCaption,
          message_id: msg.key.id,
          timestamp: msg.messageTimestamp,
        };
        forwardToBackend(payload);
      } catch (error) {
        console.warn("[baileys] message handling/forwarding failed:", error.message);
      }
    }
  });

  // Request a pairing code only when configured and not already registered.
  if (PAIRING_PHONE && !auth.state.creds.registered) {
    try {
      const code = await currentSock.requestPairingCode(PAIRING_PHONE);
      console.log("[baileys] PAIRING CODE:", code);
    } catch (error) {
      console.warn("[baileys] pairing code failed:", error.message);
    }
  }
}

const app = express();
app.use(express.json({ limit: "4mb" }));
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", process.env.CORS_ORIGIN || "*");
  res.header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization, x-internal-token, apikey, x-client-info");
  res.header("Access-Control-Max-Age", "86400");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

function extractToken(req) {
  const headerToken = req.header("x-internal-token");
  if (headerToken) return headerToken;
  const bearer = (req.header("authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1].trim();
  return typeof req.query?.token === "string" ? req.query.token : "";
}

function authMiddleware(req, res, next) {
  if (extractToken(req) !== INTERNAL_TOKEN) return res.status(401).json({ ok: false, error: "unauthorized" });
  next();
}

async function stopSocket({ logout = false } = {}) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const oldSock = sock;
  sock = null; // Ignore the close event caused by this intentional stop.
  if (oldSock) {
    try {
      if (logout) await oldSock.logout();
      else await oldSock.end();
    } catch (_) {}
  }
}

async function resetLocalState() {
  qrRaw = null;
  qrDataUri = null;
  qrGeneratedAt = null;
  connectionState = "close";
  lastError = null;
  me = null;
  reconnectAttempts = 0;
  jidRouteCache.clear();
}

async function forceNewSession(delay = 1000) {
  await stopSocket();
  await clearAuthState();
  await resetLocalState();
  scheduleStart(delay);
}

const BAILEYS_PREFIX = "/api/whatsapp/baileys";
app.get("/", (_req, res) => res.json({ ok: true, service: "baileys", version: "1.0.0" }));
app.get("/health", (_req, res) => res.json({ ok: true, service: "baileys" }));
app.get(`${BAILEYS_PREFIX}/status`, authMiddleware, (_req, res) => {
  const age = qrGeneratedAt ? Date.now() - qrGeneratedAt : null;
  res.json({
    ok: true,
    connected: connectionState === "open",
    state: connectionState,
    me: me ? { id: me.id, name: me.name } : null,
    has_qr: !!qrDataUri,
    qr_available: !!qrDataUri,
    qr_expires_in_s: age !== null ? Math.max(0, 60 - Math.round(age / 1000)) : null,
    last_error: lastError,
    last_disconnect_code: lastDisconnectCode,
    wa_version: waVersion,
    auth_storage: (process.env.AUTH_STORAGE || "file").toLowerCase(),
    auth_dir: process.env.AUTH_DIR || "./auth_info",
    pairing_phone_set: Boolean(PAIRING_PHONE),
  });
});
app.get(`${BAILEYS_PREFIX}/qr`, authMiddleware, (_req, res) => {
  const age = qrGeneratedAt ? Date.now() - qrGeneratedAt : null;
  res.json({
    ok: true,
    connected: connectionState === "open",
    state: connectionState,
    qr: qrDataUri,
    qr_raw: qrRaw,
    qr_age_s: age !== null ? Math.round(age / 1000) : null,
    qr_expires_in_s: age !== null ? Math.max(0, 60 - Math.round(age / 1000)) : null,
  });
});

app.get(`${BAILEYS_PREFIX}/qr.png`, authMiddleware, (_req, res) => {
  const m = /^data:image\/png;base64,(.+)$/.exec(qrDataUri || "");
  if (!m) return res.status(404).type("text/plain").send("QR indisponivel");
  res.set("Cache-Control", "no-store").type("image/png").send(Buffer.from(m[1], "base64"));
});
app.get(`${BAILEYS_PREFIX}/qr/view`, authMiddleware, (req, res) => {
  const token = encodeURIComponent(extractToken(req));
  res.type("html").send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:sans-serif;text-align:center;padding:16px"><h2>Escaneie com o WhatsApp</h2>
<p>WhatsApp &gt; Aparelhos conectados &gt; Conectar um aparelho</p>
<img id="q" width="320" height="320" alt=""><p id="m">Gerando QR...</p>
<script>
const T="${token}", B=location.pathname.replace(/\\/qr\\/view$/,"");
async function tick(){
  try{
    const s=await (await fetch(B+"/status?token="+T)).json();
    if(s.connected){document.body.innerHTML="<h2>WhatsApp conectado"+(s.me&&s.me.name?": "+s.me.name:"")+"</h2>";return;}
    const r=await fetch(B+"/qr.png?token="+T+"&t="+Date.now());
    if(r.ok){q.src=URL.createObjectURL(await r.blob());m.textContent="Atualiza sozinho. Escaneie logo.";}
    else m.textContent="Gerando QR...";
  }catch(e){m.textContent="Erro de rede, tentando de novo...";}
  setTimeout(tick,3000);
}
tick();
</script>`);
});
app.post(`${BAILEYS_PREFIX}/reconnect`, authMiddleware, async (_req, res) => {
  try {
    await forceNewSession(1000);
    res.json({ ok: true, message: "Sessão removida. Um novo QR aparecerá em instantes." });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});
app.post(`${BAILEYS_PREFIX}/refresh`, authMiddleware, async (_req, res) => {
  try {
    await stopSocket();
    await resetLocalState();
    scheduleStart(500);
    res.json({ ok: true, message: "Conexão reiniciada. Se necessário, um novo QR aparecerá." });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});
app.post(`${BAILEYS_PREFIX}/logout`, authMiddleware, async (_req, res) => {
  try {
    await stopSocket({ logout: true });
    await clearAuthState();
    await resetLocalState();
    scheduleStart(1500);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});
app.post("/restart", authMiddleware, async (_req, res) => {
  try {
    await forceNewSession(1000);
    res.json({ ok: true, message: "Sessão removida. Um novo QR aparecerá em instantes." });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

function resolveSendJid({ jid, phone }) {
  if (jid && typeof jid === "string" && jid.includes("@")) return jid;
  const digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return null;
  return jidRouteCache.get(digits) || `${digits}@s.whatsapp.net`;
}

app.post("/send-text", authMiddleware, async (req, res) => {
  if (!sock || connectionState !== "open") return res.status(503).json({ ok: false, error: "not-connected", state: connectionState });
  const { phone, text, jid: explicitJid } = req.body || {};
  if ((!phone && !explicitJid) || !text) return res.status(400).json({ ok: false, error: "phone|jid and text required" });
  try {
    const jid = resolveSendJid({ jid: explicitJid, phone });
    if (!jid) return res.status(400).json({ ok: false, error: "could not resolve target jid" });
    const result = await sock.sendMessage(jid, { text });
    res.json({ ok: true, message_id: result?.key?.id, jid });
  } catch (error) {
    console.error("[baileys] send error", error);
    res.status(500).json({ ok: false, error: error.message });
  }
});
app.post("/send-audio", authMiddleware, async (req, res) => {
  if (!sock || connectionState !== "open") return res.status(503).json({ ok: false, error: "not-connected", state: connectionState });
  const { phone, audio_base64: audioBase64, mime, jid: explicitJid } = req.body || {};
  if ((!phone && !explicitJid) || !audioBase64) return res.status(400).json({ ok: false, error: "phone|jid and audio_base64 required" });
  try {
    const jid = resolveSendJid({ jid: explicitJid, phone });
    if (!jid) return res.status(400).json({ ok: false, error: "could not resolve target jid" });
    const result = await sock.sendMessage(jid, {
      audio: Buffer.from(audioBase64, "base64"),
      mimetype: mime || "audio/mp4",
      ptt: true,
    });
    res.json({ ok: true, message_id: result?.key?.id, jid });
  } catch (error) {
    console.error("[baileys] send-audio error", error);
    res.status(500).json({ ok: false, error: error.message });
  }
});
app.post("/logout", authMiddleware, async (_req, res) => {
  try {
    await stopSocket({ logout: true });
    await clearAuthState();
    await resetLocalState();
    scheduleStart(1500);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[baileys] HTTP API listening on :${PORT}`);
  startBackendPing();
  startSock().catch((error) => {
    console.error("[baileys] start failed:", error);
    scheduleStart(5000);
  });
});

process.on("uncaughtException", (error) => console.error("uncaught:", error));
process.on("unhandledRejection", (error) => console.error("unhandled:", error));
