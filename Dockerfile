FROM node:20-alpine

RUN apk add --no-cache ffmpeg

WORKDIR /app
COPY package.json server.js ./

ENV PORT=8787
ENV HOST=0.0.0.0
EXPOSE 8787

CMD ["node", "server.js"]
