FROM node:20-alpine
WORKDIR /app

# server.cjs uses only Node.js built-ins — no npm install needed
COPY server.cjs .
COPY *.html .
COPY *.png .

EXPOSE 3000
CMD ["node", "server.cjs"]
