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

# Copiar package.json e instalar deps
COPY package*.json ./
RUN npm install --omit=dev

# Copiar código
COPY server.js ./

# Criar diretório de auth com permissões
RUN mkdir -p /app/auth && chmod 755 /app/auth

# Usuário não-root
RUN addgroup -g 1001 -S nodejs && adduser -S nodejs -u 1001
USER nodejs

EXPOSE 3000

CMD ["node", "server.js"]