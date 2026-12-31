ARG IMAGE_NODE=node:26.15.1-bookworm-slim

FROM ${IMAGE_NODE}

WORKDIR /node/app

COPY ./app/package*.json /node/app
COPY ./app/.npmrc /node/app/.npmrc

RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && rm -f /node/app/.npmrc

USER root
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

COPY ./app/src /node/app/src

COPY ./app/db/model.sql /node/app/db/model.sql
COPY ./app/db/check.sh /node/app/db/check.sh
COPY ./app/deploy.sh /node/app/deploy.sh

USER node

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node --env-file=/node/app/.env \
    -e "fetch('http://localhost:'+process.env.PORT+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--env-file=/node/app/.env", "--env-file=/node/app/.envs", "/node/app/src/server.js"]
