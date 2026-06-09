FROM node:20-slim

# Stockfish natif (paquet Debian), installe dans /usr/games/stockfish
RUN apt-get update \
  && apt-get install -y --no-install-recommends stockfish \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./

ENV STOCKFISH_PATH=/usr/games/stockfish
ENV PORT=8080
ENV DEFAULT_DEPTH=12
ENV SF_THREADS=1
ENV SF_HASH=64

EXPOSE 8080
CMD ["node", "server.js"]
