FROM node:22-slim
WORKDIR /app
COPY package.json ./
COPY lib ./lib
COPY public ./public
COPY server.js ./
ENV NODE_ENV=production PORT=3000 DB_PATH=/data/leads.db
EXPOSE 3000
CMD ["node", "--no-warnings", "server.js"]
