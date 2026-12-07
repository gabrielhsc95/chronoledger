FROM node:22-alpine AS builder

WORKDIR /usr/src/app

COPY package*.json ./
RUN apk add --no-cache python3 make g++ \
  && npm install

COPY tsconfig*.json ./
COPY shared ./shared
COPY backend ./backend
COPY frontend ./frontend

RUN npm run build && npm prune --omit=dev

FROM node:22-alpine

WORKDIR /usr/src/app
ENV NODE_ENV=production

COPY --from=builder /usr/src/app/package*.json ./
COPY --from=builder /usr/src/app/node_modules ./node_modules
COPY --from=builder /usr/src/app/dist ./dist
COPY frontend/*.html frontend/*.css ./frontend/

# Create data directory for SQLite
RUN mkdir -p /usr/src/app/data

EXPOSE 3000
CMD [ "node", "dist/backend/server.js" ]
