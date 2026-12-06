import express from 'express';
import fs from 'fs';
import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import pino from 'pino';

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const PORT = process.env.PORT || 3000;
const AUTH_DIR = process.env.AUTH_DIR || './auth';
const INSTANCE_PREFIX = process.env.INSTANCE_PREFIX || 'legalflow';

// Armazenamento em memória das instâncias
const instances = new Map();
const qrCodes = new Map();
const connectionStates = new Map();

// Logger - configuração simples para evitar erro de custom levels
const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

// ===== Secretária com Claude =====
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-4-5';
const SECRETARY_PROMPT = process.env.SECRETARY_PROMPT ||
  'Você é a secretária virtual de um escritório. Responda em português, de forma educada, curta e objetiva. Se não souber algo, diga que um atendente humano retornará em breve. Nunca invente informações.';
const history = new Map(); // jid -> [{role, content}]
const MAX_HISTORY = 10;

async function askClaude(jid, text) {
  const msgs = history.get(jid) || [];
  msgs.push({ role: 'user', content: text });
  while (msgs.length > MAX_HISTORY) msgs.shift();
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 500, system: SECRETARY_PROMPT, messages: msgs })
  });
  if (!r.ok) throw new Error(`Claude API ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const data = await r.json();
  const reply = data.content?.filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
  if (reply) { msgs.push({ role: 'assistant', content: reply }); history.set(jid, msgs); }
  return reply;
}

async function handleIncoming(sock, instanceName, msg) {
  const jid = msg.key.remoteJid;
  if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter')) return;
  const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text;
  if (!text) return;
  try {
    await sock.readMessages([msg.key]);
    await sock.sendPresenceUpdate('composing', jid);
    const reply = await askClaude(jid, text);
    await sock.sendPresenceUpdate('paused', jid);
    if (reply) await sock.sendMessage(jid, { text: reply });
  } catch (error) {
    logger.error({ instance: instanceName, error: error.message }, 'Erro na secretária');
  }
}

// Helpers
function getInstanceKey(instanceName) {
  return `${INSTANCE_PREFIX}-${instanceName}`;
}

function setConnectionState(instance, state) {
  connectionStates.set(instance, { ...connectionStates.get(instance), ...state, updatedAt: Date.now() });
}

function getConnectionState(instance) {
  return connectionStates.get(instance) || { connected: false, state: 'close', lastError: null };
}

// Iniciar uma instância Baileys
async function startInstance(instanceName) {
  const key = getInstanceKey(instanceName);

  if (instances.has(key)) {
    logger.info({ instance: instanceName }, 'Instância já existe');
    return instances.get(key);
  }

  logger.info({ instance: instanceName }, 'Iniciando instância Baileys...');

  try {
    // Buscar versão mais recente do Baileys
    const { version, isLatest } = await fetchLatestBaileysVersion();
    logger.info({ version, isLatest }, 'Versão Baileys');

    const { state, saveCreds } = await useMultiFileAuthState(`${AUTH_DIR}/${key}`);

    const sock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['LegalFlow', 'Chrome', '120.0.0'],
      version,
      // Opções de reconexão
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 10000,
      emitOwnEvents: true,
      syncFullHistory: false,
      markOnlineOnConnect: true,
    });

    // Salvar credenciais quando atualizadas
    sock.ev.on('creds.update', saveCreds);

    // Eventos de conexão
    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr, isNewLogin } = update;

      logger.debug({ instance: instanceName, connection, hasQr: !!qr }, 'Connection update');

      if (qr) {
        // Baileys 7 prefixa a URL wa.me; o WhatsApp só lê o conteúdo após '#'
        const rawQr = qr.includes('#') ? qr.split('#').pop() : qr;
        qrCodes.set(key, rawQr);
        qrcode.generate(rawQr, { small: true });
        setConnectionState(key, {
          connected: false,
          state: 'connecting',
          qrAvailable: true,
          qrExpiresAt: Date.now() + 60000, // QR expira em ~60s
          lastError: null
        });
        logger.info({ instance: instanceName }, 'QR Code gerado - aguardando scan');
      }

      if (connection === 'open') {
        const me = sock.user;
        qrCodes.delete(key);
        setConnectionState(key, {
          connected: true,
          state: 'open',
          me: me ? { id: me.id, name: me.name, lid: me.lid } : null,
          qrAvailable: false,
          lastError: null
        });
        logger.info({ instance: instanceName, me: me?.id }, '✅ Conectado com sucesso!');
      }

      if (connection === 'close') {
        const error = lastDisconnect?.error;
        const statusCode = error?.output?.statusCode;
        const errorMessage = error?.message;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        // Remove o socket morto para que startInstance crie um novo
        if (instances.get(key) === sock) instances.delete(key);

        // TypeScript 'as Boom' não funciona em .js - usar optional chaining direto
        // const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode; // REMOVIDO

        setConnectionState(key, {
          connected: false,
          state: shouldReconnect ? 'reconnecting' : 'close',
          lastError: errorMessage || `Desconectado (code: ${statusCode})`,
          qrAvailable: false
        });

        logger.warn({ instance: instanceName, statusCode, shouldReconnect, error: errorMessage }, 'Conexão fechada');

        if (shouldReconnect) {
          // Tentar reconectar após 5 segundos
          setTimeout(() => {
            logger.info({ instance: instanceName }, 'Tentando reconectar...');
            startInstance(instanceName);
          }, 5000);
        } else {
          // Logout permanente - limpar instância
          instances.delete(key);
          qrCodes.delete(key);
          // Não apagar auth state automaticamente - deixar para /logout
        }
      }

      if (isNewLogin) {
        logger.info({ instance: instanceName }, 'Nova sessão iniciada');
      }
    });

    // Eventos de mensagens (opcional - para debug)
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type === 'notify') {
        messages.forEach(msg => {
          if (!msg.key.fromMe && msg.message) {
            if (ANTHROPIC_API_KEY) handleIncoming(sock, instanceName, msg);
            logger.debug({ instance: instanceName, from: msg.key.remoteJid, type: Object.keys(msg.message)[0] }, 'Mensagem recebida');
          }
        });
      }
    });

    // Evento de presença
    sock.ev.on('presence.update', ({ id, presences }) => {
      // Opcional: logar presença
    });

    instances.set(key, sock);
    return sock;

  } catch (error) {
    logger.error({ instance: instanceName, error: error.message }, 'Erro ao iniciar instância');
    setConnectionState(key, {
      connected: false,
      state: 'error',
      lastError: error.message
    });
    throw error;
  }
}

// ===== ROTAS DA API =====

// Health check
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    service: 'baileys-whatsapp-server',
    timestamp: new Date().toISOString(),
    instances: Array.from(instances.keys()).map(k => ({
      instance: k.replace(`${INSTANCE_PREFIX}-`, ''),
      connected: instances.get(k)?.user != null
    }))
  });
});

// Listar instâncias
app.get('/api/whatsapp/baileys/instances', (req, res) => {
  const list = Array.from(instances.keys()).map(key => {
    const instanceName = key.replace(`${INSTANCE_PREFIX}-`, '');
    const state = getConnectionState(key);
    return { instance: instanceName, ...state };
  });
  res.json({ ok: true, instances: list });
});

// Status de uma instância
app.get('/api/whatsapp/baileys/status', (req, res) => {
  const instanceName = req.query.instance || 'default';
  const key = getInstanceKey(instanceName);
  const sock = instances.get(key);
  const state = getConnectionState(key);
  const connected = !!sock?.user?.id;

  res.json({
    ok: true,
    instance: instanceName,
    connected,
    state: connected ? 'open' : state.state,
    me: sock?.user ? { id: sock.user.id, name: sock.user.name, lid: sock.user.lid } : null,
    qrAvailable: state.qrAvailable || false,
    qrExpiresIn: state.qrExpiresAt ? Math.max(0, Math.ceil((state.qrExpiresAt - Date.now()) / 1000)) : 0,
    lastError: state.lastError,
    updatedAt: state.updatedAt
  });
});

// QR Code de uma instância
app.get('/api/whatsapp/baileys/qr', (req, res) => {
  const instanceName = req.query.instance || 'default';
  const key = getInstanceKey(instanceName);
  const state = getConnectionState(key);
  const sock = instances.get(key);
  const connected = !!sock?.user?.id;

  if (connected) {
    return res.json({
      ok: true,
      instance: instanceName,
      connected: true,
      qr: null,
      qrAvailable: false,
      message: 'Já conectado - QR não necessário'
    });
  }

  const qr = qrCodes.get(key);
  const qrExpiresAt = state.qrExpiresAt || 0;
  const expiresIn = qrExpiresAt > Date.now() ? Math.ceil((qrExpiresAt - Date.now()) / 1000) : 0;

  res.json({
    ok: true,
    instance: instanceName,
    connected: false,
    qr,
    qrAvailable: !!qr,
    qrExpiresIn: Math.max(0, expiresIn),
    message: qr ? 'Escaneie o QR Code com o WhatsApp' : 'Aguardando geração do QR...'
  });
});

// QR Code como imagem PNG (abrir no navegador e escanear)
app.get('/api/whatsapp/baileys/qr.png', async (req, res) => {
  const key = getInstanceKey(req.query.instance || 'default');
  const qr = qrCodes.get(key);
  if (!qr) return res.status(404).send('QR indisponível - atualize em alguns segundos');
  res.set('Content-Type', 'image/png').set('Cache-Control', 'no-store');
  res.send(await QRCode.toBuffer(qr, { width: 400, margin: 2 }));
});

// Página HTML que atualiza o QR sozinha
app.get('/api/whatsapp/baileys/qr/view', (req, res) => {
  const inst = encodeURIComponent(req.query.instance || 'default');
  res.send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;text-align:center"><h2>Escaneie com o WhatsApp</h2><img id=q width=320><p id=m></p><script>
async function t(){const s=await (await fetch('status?instance=${inst}')).json();
if(s.connected){document.body.innerHTML='<h2>Conectado!</h2>';return}
const r=await fetch('qr.png?instance=${inst}&t='+Date.now());
if(r.ok){q.src=URL.createObjectURL(await r.blob());m.textContent=''}else m.textContent='Gerando QR...';
setTimeout(t,3000)}t()</script>`.replace("'status?","'../status?").replace("'qr.png?","'../qr.png?"));
});

// Reconectar instância
app.post('/api/whatsapp/baileys/reconnect', async (req, res) => {
  const instanceName = req.query.instance || 'default';
  const key = getInstanceKey(instanceName);
  const sock = instances.get(key);

  try {
    if (sock) {
      logger.info({ instance: instanceName }, 'Forçando reconexão...');
      instances.delete(key);
      try { sock.end(new Error('Reconexão manual solicitada')); } catch {}
    }

    // Limpar QR antigo
    qrCodes.delete(key);
    setConnectionState(key, { connected: false, state: 'connecting', qrAvailable: false });

    // Iniciar nova conexão
    await startInstance(instanceName);

    res.json({ ok: true, instance: instanceName, message: 'Reconexão iniciada - aguarde o QR Code' });
  } catch (error) {
    logger.error({ instance: instanceName, error: error.message }, 'Erro ao reconectar');
    res.status(500).json({ ok: false, instance: instanceName, error: error.message });
  }
});

// Logout / Desconectar instância
app.post('/api/whatsapp/baileys/logout', async (req, res) => {
  const instanceName = req.query.instance || 'default';
  const key = getInstanceKey(instanceName);
  const sock = instances.get(key);

  try {
    if (sock) {
      logger.info({ instance: instanceName }, 'Fazendo logout...');
      await sock.logout();
    }

    // Limpar tudo
    instances.delete(key);
    qrCodes.delete(key);
    connectionStates.delete(key);

    // Remover arquivos de auth
    fs.rmSync(`${AUTH_DIR}/${key}`, { recursive: true, force: true });

    res.json({ ok: true, instance: instanceName, message: 'Desconectado com sucesso' });
  } catch (error) {
    logger.error({ instance: instanceName, error: error.message }, 'Erro ao fazer logout');
    res.status(500).json({ ok: false, instance: instanceName, error: error.message });
  }
});

// Enviar mensagem (bônus - para testes)
app.post('/api/whatsapp/baileys/send', async (req, res) => {
  const instanceName = req.query.instance || 'default';
  const key = getInstanceKey(instanceName);
  const sock = instances.get(key);
  const { to, text } = req.body;

  if (!sock || !sock.user) {
    return res.status(400).json({ ok: false, error: 'Instância não conectada' });
  }

  if (!to || !text) {
    return res.status(400).json({ ok: false, error: 'Parâmetros "to" e "text" obrigatórios' });
  }

  try {
    const jid = to.includes('@') ? to : `${to}@s.whatsapp.net`;
    await sock.sendMessage(jid, { text });
    res.json({ ok: true, message: 'Enviado' });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Iniciar instância padrão na inicialização
async function init() {
  logger.info(ANTHROPIC_API_KEY ? `Secretária Claude ativa (${CLAUDE_MODEL})` : 'Secretária desativada: defina ANTHROPIC_API_KEY');
  await startInstance('default');

  app.listen(PORT, () => {
    logger.info(`🚀 Baileys server rodando na porta ${PORT}`);
    logger.info(`📱 Instância padrão: default`);
    logger.info(`🔗 Health: http://localhost:${PORT}/health`);
    logger.info(`📋 API Base: http://localhost:${PORT}/api/whatsapp/baileys`);
  });
}

init().catch(err => {
  logger.error({ err }, 'Falha na inicialização');
  process.exit(1);
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  logger.info('SIGTERM recebido - encerrando...');
  for (const [key, sock] of instances) {
    try { sock.end(undefined); } catch {}
  }
  process.exit(0);
});

process.on('SIGINT', async () => {
  logger.info('SIGINT recebido - encerrando...');
  for (const [key, sock] of instances) {
    try { sock.end(undefined); } catch {}
  }
  process.exit(0);
});