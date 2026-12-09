FROM node:24-slim

WORKDIR /srv/hvac-erp

COPY package.json ./
RUN npm install --omit=dev

COPY app ./app
RUN mkdir -p app/data/backups app/data/uploads/drawings app/data/uploads/receipts app/data/uploads/contracts app/data/uploads/partners app/data/uploads/stamps app/data/uploads/templates

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000

EXPOSE 3000

VOLUME ["/srv/hvac-erp/app/data"]

CMD ["node", "app/server/index.mjs"]
