import { appendFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";

const control = process.env.TEST_CONTROL;
const log = (event) => appendFileSync(join(control, "contenders.log"), `${JSON.stringify({ event, pid: process.pid, time: Date.now() })}\n`);
log("start");
let server;
let publishing = false;
const interval = setInterval(() => {
  if (existsSync(join(control, `exit-${process.pid}`))) {
    clearInterval(interval);
    log("exit");
    if (server) server.close();
    else process.exit(0);
    return;
  }
  if (publishing || !existsSync(join(control, "publish"))) return;
  publishing = true;
  server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ version: "test", pid: process.pid }));
  });
  server.listen(0, "127.0.0.1", () => {
    const file = join(process.env.XDG_STATE_HOME, "opencode", "service.json");
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, pid: process.pid, version: "test" }));
    renameSync(tmp, file);
  });
}, 20);
