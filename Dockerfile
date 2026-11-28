# Baileys WhatsApp Server - Dockerfile
FROM node:20-alpine

# Instalar dependências do sistema para Baileys (sharp, etc)
RUN apk add --no-cache \
    python3 \
    make \
    g++ \
    vips-dev \
    git

WORKDIR /app

# Usuário não-root (criar antes para ter ownership dos arquivos)
RUN addgroup -g 1001 -S nodejs && adduser -S nodejs -u 1001

# Copiar package.json e instalar deps (cache bust: v2)
COPY package*.json ./
RUN npm install --omit=dev

# Copiar código
COPY server.js ./

# Criar diretório de auth com permissões corretas para o usuário nodejs
RUN mkdir -p /app/auth && chown -R nodejs:nodejs /app/auth && chmod 755 /app/auth

USER nodejs

EXPOSE 3000

CMD ["node", "server.js"]