FROM node:26-trixie AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY .agents/skills/zime-memory ./.agents/skills/zime-memory
COPY scripts/build-skill.sh ./scripts/
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM qdrant/qdrant:v1.20.3

WORKDIR /app
ENV NODE_ENV=production

# Qdrant와 Node 빌드 이미지가 모두 Debian trixie를 사용한다.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libatomic1 libgomp1 \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -r zime \
 && useradd -r -g zime -m -d /home/zime zime \
 && install -d -o zime -g zime /app/data

COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY scripts/preload-model.mjs scripts/start-public-stack.mjs scripts/start-public-worker.sh ./scripts/

USER zime
EXPOSE 7330
CMD ["node", "scripts/start-public-stack.mjs"]
