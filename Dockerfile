FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends tzdata && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .

ENV BOTGUARD_RUNTIME=jsdom HTTP_PROTOCOL=http/1.1
EXPOSE 8080
USER node
CMD ["node", "--env-file-if-exists=.env", "server.js"]
