
const { createServer } = require("node:http");

createServer((request, response) => {
  if (request.url === "/api/health") response.end("ready");
  else {
    response.statusCode = 404;
    response.end("not found");
  }
}).listen(Number(process.env.PORT), "127.0.0.1");
