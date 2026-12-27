# syntax=docker/dockerfile:1
# The app on top of the weights image (deploy/Dockerfile.weights), which brings Node, llama.cpp and the model.
ARG WEIGHTS_IMAGE=us-docker.pkg.dev/research-df067/deepresearch/qwen4-35b-a3b-weights:b13171-mix-8dc11a8
FROM ${WEIGHTS_IMAGE}
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src ./src
COPY prompts ./prompts
COPY .pi/mcp.json ./.pi/mcp.json
COPY deploy/models.json deploy/entrypoint.sh ./deploy/
RUN chmod -R ugo+rX /app && chmod 755 deploy/entrypoint.sh

EXPOSE 8080
USER dipsearch:dipsearch
ENTRYPOINT ["/app/deploy/entrypoint.sh"]
