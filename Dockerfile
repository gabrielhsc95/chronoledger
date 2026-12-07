FROM node:18-alpine

WORKDIR /usr/src/app

COPY package*.json ./
RUN apk add --no-cache --virtual .build-deps python3 make g++ \
  && npm install --omit=dev \
  && apk del .build-deps

COPY . .

# Create data directory for SQLite
RUN mkdir -p /usr/src/app/data

EXPOSE 3000
CMD [ "node", "backend/server.js" ]
