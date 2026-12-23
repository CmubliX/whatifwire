# WhatIfWire 联机后端镜像
# 构建：docker build -t whatifwire .
# 运行：docker run -p 8787:8787 -v wiw-data:/data whatifwire
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    WW_DB=/data/wiw.sqlite \
    WW_SITE_DIR=/app/site

WORKDIR /app

# 运行所需：静态站点 site/ + 服务端 server/ + 共用的引擎 src/engine.js
COPY src/engine.js ./src/engine.js
COPY server/package.json ./server/package.json
COPY server/src ./server/src
COPY site ./site

RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/src/index.js"]
