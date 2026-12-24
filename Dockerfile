FROM node:22-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .

ENV DIPSEARCH_HOST=0.0.0.0
EXPOSE 8091

CMD ["node", "src/server.mjs"]
