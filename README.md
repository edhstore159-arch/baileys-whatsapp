# Baileys WhatsApp Server para LegalFlow

Servidor WhatsApp multi-instância usando [Baileys](https://github.com/WhiskeySockets/Baileys) — compatível com o painel LegalFlow (aba **WhatsApp → Baileys**).

## 🚀 Deploy Rápido (escolha um)

### Opção 1: Railway (Recomendado - mais fácil)

1. **Faça fork/push** deste repo para seu GitHub
2. Acesse [railway.app](https://railway.app) → **New Project** → **Deploy from GitHub repo**
3. Selecione este repositório
4. Railway detecta `railway.json` e `Dockerfile` automaticamente
5. Clique **Deploy**
6. Copie a URL pública gerada (ex: `https://baileys-legalflow.up.railway.app`)

### Opção 2: Render

1. **Faça fork/push** deste repo para seu GitHub
2. Acesse [dashboard.render.com](https://dashboard.render.com) → **New** → **Web Service**
3. Conecte seu GitHub → selecione este repo
4. Render detecta `render.yaml` e `Dockerfile`
5. Plano **Free** funciona
6. Copie a URL pública (ex: `https://baileys-legalflow.onrender.com`)

### Opção 3: VPS (Docker)

```bash
# No seu VPS
git clone <seu-repo>
cd baileys-server
docker build -t baileys-whatsapp .
docker run -d \
  --name baileys \
  --restart unless-stopped \
  -p 3000:3000 \
  -v $(pwd)/auth:/app/auth \
  baileys-whatsapp
```

---

## ⚙️ Variáveis de Ambiente

| Variável | Padrão | Descrição |
|----------|--------|-----------|
| `PORT` | `3000` | Porta do servidor |
| `LOG_LEVEL` | `info` | Nível de log (debug, info, warn, error) |
| `INSTANCE_PREFIX` | `legalflow` | Prefixo nas pastas de auth (permite múltiplos servidores) |

---

## 🔗 Rotas da API

Todas as rotas aceitam `?instance=<nome>` para multi-instância (padrão: `default`).

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/health` | Health check |
| `GET` | `/api/whatsapp/baileys/instances` | Lista todas instâncias |
| `GET` | `/api/whatsapp/baileys/status` | Status da instância |
| `GET` | `/api/whatsapp/baileys/qr` | QR Code para scan |
| `POST` | `/api/whatsapp/baileys/reconnect` | Força reconexão |
| `POST` | `/api/whatsapp/baileys/logout` | Desconecta e limpa sessão |
| `POST` | `/api/whatsapp/baileys/send` | Enviar mensagem (bônus) |

### Exemplo de resposta `/status`
```json
{
  "ok": true,
  "instance": "kenia",
  "connected": true,
  "state": "open",
  "me": { "id": "556199999999@s.whatsapp.net", "name": "Kênia", "lid": "12345@lid" },
  "qrAvailable": false,
  "qrExpiresIn": 0,
  "lastError": null
}
```

### Exemplo de resposta `/qr`
```json
{
  "ok": true,
  "instance": "kenia",
  "connected": false,
  "qr": "1@...",  // Payload do QR (use qrcode-terminal ou gere imagem)
  "qrAvailable": true,
  "qrExpiresIn": 45,
  "message": "Escaneie o QR Code com o WhatsApp"
}
```

---

## 📱 Como Conectar no Painel LegalFlow

1. **Deploy feito** → copie a URL pública (ex: `https://baileys-legalflow.up.railway.app`)
2. Acesse: **https://deusfieloficial.onrender.com/app/whatsapp-settings**
3. Aba **Baileys** → campo **"Servidor Baileys (auto-hospedado)"**
4. Cole a URL → clique **Salvar** → página recarrega
5. Aguarde alguns segundos → **QR Code aparece**
6. No WhatsApp: **Configurações → Aparelhos conectados → Conectar aparelho**
7. Escaneie o QR
8. Quando conectar → clique **"Usar Baileys como provedor principal"**

---

## 🔄 Multi-Instâncias (Números Virtuais)

O painel LegalFlow permite adicionar múltiplos números ("instâncias"):

1. Na aba Baileys → **"Adicionar número"** → nome (ex: `kenia`, `secretaria2`, `financeiro`)
2. Cada instância gera QR independente
3. O parâmetro `?instance=<nome>` é enviado automaticamente pelo frontend

No servidor, as pastas de auth ficam em `./auth/legalflow-<nome>/`.

---

## 🛠️ Desenvolvimento Local

```bash
# Instalar dependências
npm install

# Rodar em dev (com hot reload)
npm run dev

# Ou com Docker
docker compose up --build
```

---

## ⚠️ Notas Importantes

- **Não use para spam** - Baileys é não-oficial, risco de banimento em alto volume
- **Sessão persiste** - pasta `auth/` mantém login entre restarts
- **QR expira em ~60s** - frontend renova automaticamente a cada 25s
- **Reconexão automática** - caiu? Reconecta sozinho em 5s
- **Free tier Railway/Render** - dorme após 15min sem uso (primeira request acorda em ~10s)

---

## 🐛 Troubleshooting

**QR não aparece:**
- Verifique logs: `railway logs` ou `render logs`
- Clique "Reconectar serviço" no painel
- Confira se URL está correta no painel (sem `/api` no final)

**Desconecta toda hora:**
- Verifique se plano free não está dormindo (configure cron job ping no `/health`)
- Logs mostram `DisconnectReason` - `connectionClosed` = rede, `loggedOut` = sessão expirada

**Erro "ECONNREFUSED":**
- Porta errada no Docker/Port mapping
- No Railway/Render, use `PORT` da env var (não hardcode 3000)

---

## 📄 Licença

MIT - Use livremente no seu projeto LegalFlow.