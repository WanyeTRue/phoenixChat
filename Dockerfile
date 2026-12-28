FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY server ./server
COPY public ./public
RUN mkdir -p /app/data/uploads/emojis /app/data/uploads/files /app/data/uploads/avatars
EXPOSE 3000
CMD ["npm", "start"]
