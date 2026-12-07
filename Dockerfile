# Imagem oficial do Playwright (já vem com Chromium e Node)
# A versão aqui TEM que ser igual à do "playwright" no package.json
FROM mcr.microsoft.com/playwright:v1.49.1-jammy

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

CMD ["node", "index.js"]
