FROM node:22-slim

RUN npm install -g @earendil-works/pi-coding-agent@1.5.2

WORKDIR /app
COPY . .

ENV DIPSEARCH_HOST=0.0.0.0
EXPOSE 8091

CMD ["node", "src/server.mjs"]
