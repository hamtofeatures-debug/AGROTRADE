FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production PORT=3000

COPY package.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY GUIDE.md TERMS.md README.md ./

RUN mkdir -p data && chown -R node:node /app
USER node

EXPOSE 3000
CMD ["node", "src/server.js"]
