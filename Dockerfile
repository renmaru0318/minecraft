# BDS + bot co-hosted image for Render free tier (512MB RAM / 0.1 CPU).
# BDS idle RSS measured ~355MB locally; Node bot must stay lean
# (--max-old-space-size=128). This is tight and may OOM under load.
FROM node:24-bookworm-slim

ARG BDS_VERSION=1.26.71.1
ARG BDS_SHA256=dfc2a3ff333d486442b774afac16ea1ef45bdb6f52bdd894add89573fbba2bb6

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates unzip \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm install --ignore-scripts --omit=dev

RUN curl -fsSL -o /tmp/bds.zip \
      "https://www.minecraft.net/bedrockdedicatedserver/bin-linux/bedrock-server-${BDS_VERSION}.zip" \
 && echo "${BDS_SHA256}  /tmp/bds.zip" | sha256sum -c - \
 && mkdir -p /app/bds \
 && unzip -q /tmp/bds.zip -d /app/bds \
 && rm /tmp/bds.zip \
 && chmod +x /app/bds/bedrock_server

COPY server.js bot-core.js server.properties ./

ENV BDS_DIR=/app/bds
EXPOSE 10000
CMD ["node", "--max-old-space-size=128", "server.js"]
