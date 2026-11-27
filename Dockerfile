# Mis Vuelos en Google Cloud Run: el mismo server.js de la PC atiende las rutas /api/* como en Vercel.
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
EXPOSE 8080
CMD ["node", "server.js"]
