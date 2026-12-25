# syntax=docker/dockerfile:1
# dipsearch app image on top of the baked Qwen4-35B-A3B weights image.
# Build with:
#   docker build --build-arg WEIGHTS_IMAGE=us-docker.pkg.dev/research-df067/deepresearch/qwen4-35b-a3b-weights:b13171-mix-8dc11a8 -t dipsearch .
ARG WEIGHTS_IMAGE=us-docker.pkg.dev/research-df067/deepresearch/qwen4-35b-a3b-weights:b13171-mix-8dc11a8
FROM ${WEIGHTS_IMAGE}

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src ./src
COPY prompts ./prompts
COPY web ./web
COPY .pi/mcp.json ./.pi/mcp.json
COPY deploy/models.json ./deploy/models.json
COPY deploy/entrypoint.sh /usr/local/bin/dipsearch-entrypoint
RUN chmod 755 /usr/local/bin/dipsearch-entrypoint \
 && chmod -R ugo+rX /app /usr/local/bin/dipsearch-entrypoint

ENV NODE_ENV=production \
    DIPSEARCH_HOST=0.0.0.0 \
    DIPSEARCH_PORT=8080
EXPOSE 8080
USER dipsearch:dipsearch

ENTRYPOINT ["/usr/local/bin/dipsearch-entrypoint"]
