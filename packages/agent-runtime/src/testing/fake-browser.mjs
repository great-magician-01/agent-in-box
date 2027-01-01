import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";

// Test-only fake Chrome/Edge process: speaks just enough of the DevTools
// Protocol for browser-extension tests. It is never shipped with the Worker.

const args = process.argv.slice(2);
const userDataArg = args.find((arg) => arg.startsWith("--user-data-dir="));
const userDataDir = userDataArg ? userDataArg.slice("--user-data-dir=".length) : "";
const logFile = process.env.FAKE_BROWSER_LOG || "";
const commandFile = process.env.FAKE_BROWSER_COMMANDS || "";

function appendJson(file, value) {
  if (!file) return;
  fs.appendFileSync(file, JSON.stringify(value) + "\n");
}

appendJson(logFile, {
  pid: process.pid,
  args,
  userDataDir,
  hasAgentInBoxEnv: Object.keys(process.env).some((key) => key.startsWith("AGENT_IN_BOX_")),
  home: process.env.HOME ?? null,
  userprofile: process.env.USERPROFILE ?? null,
  nodeOptions: process.env.NODE_OPTIONS ?? null,
  proxy: process.env.HTTPS_PROXY ?? null,
});

let currentUrl = "about:blank";
const pageWsPath = "/devtools/page/fake-page";
let port = 0;

function pageTarget() {
  return {
    id: "fake-page",
    type: "page",
    title: "Fake",
    url: currentUrl,
    webSocketDebuggerUrl: "ws://127.0.0.1:" + port + pageWsPath,
  };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname === "/json/list") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([pageTarget()]));
    return;
  }
  if (url.pathname === "/json/new") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(pageTarget()));
    return;
  }
  if (url.pathname === "/json/version") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:" + port + "/devtools/browser/fake" }),
    );
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (request, socket, head) => {
  wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
});

let shuttingDown = false;
function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const client of wss.clients) {
    try {
      client.terminate();
    } catch {
      // Already gone.
    }
  }
  server.close();
  process.exit(code);
}

function emit(ws, method, params) {
  if (ws.readyState !== ws.OPEN) return;
  setTimeout(() => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ method, params: params || {} }));
  }, 5);
}

wss.on("connection", (ws) => {
  ws.on("message", (data) => {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    const { id, method, params } = message;
    appendJson(commandFile, { at: Date.now(), method, params: params || {} });
    const respond = (result) => ws.send(JSON.stringify({ id, result: result || {} }));
    const respondValue = (value) => respond({ result: { type: "object", value } });

    if (method === "Page.enable") {
      respond({});
      return;
    }
    if (method === "Page.navigate") {
      currentUrl = String(params?.url || "about:blank");
      respond({ frameId: "fake-frame" });
      if (!currentUrl.includes("hangload"))
        emit(ws, "Page.loadEventFired", { timestamp: Date.now() });
      return;
    }
    if (method === "Page.reload") {
      respond({});
      emit(ws, "Page.loadEventFired", { timestamp: Date.now() });
      return;
    }
    if (method === "Page.getNavigationHistory") {
      respond({
        currentIndex: 1,
        entries: [
          { id: 10, url: "https://first.example/" },
          { id: 11, url: currentUrl },
          { id: 12, url: "https://third.example/" },
        ],
      });
      return;
    }
    if (method === "Page.navigateToHistoryEntry") {
      if (params?.entryId === 10) currentUrl = "https://first.example/";
      else if (params?.entryId === 12) currentUrl = "https://third.example/";
      respond({});
      emit(ws, "Page.loadEventFired", { timestamp: Date.now() });
      return;
    }
    if (method === "Page.captureScreenshot") {
      respond({ data: Buffer.from("fake-png-bytes").toString("base64") });
      return;
    }
    if (method === "Browser.close") {
      respond({});
      setTimeout(() => shutdown(0), 10);
      return;
    }
    if (
      method === "Input.dispatchMouseEvent" ||
      method === "Input.insertText" ||
      method === "Input.dispatchKeyEvent"
    ) {
      respond({});
      return;
    }
    if (method === "Runtime.evaluate") {
      const expression = String(params?.expression || "");
      if (expression.includes("HANG")) return;
      if (expression.includes("SLOW")) {
        setTimeout(() => respond({ result: { type: "string", value: "slow-done" } }), 150);
        return;
      }
      if (expression.includes("EXIT_PROCESS")) {
        setTimeout(() => process.exit(3), 10);
        return;
      }
      if (expression.includes("throw")) {
        respond({
          exceptionDetails: {
            text: "Uncaught",
            exception: { description: "Error: boom" },
          },
        });
        return;
      }
      if (expression.includes("getComputedStyle")) {
        respondValue({
          title: "Fake Title",
          url: currentUrl,
          text: "Fake visible text",
          elements: [
            { index: 1, role: "button", name: "Submit", selector: '[data-aib-ref="1"]' },
            { index: 2, role: "textbox", name: "Email", selector: '[data-aib-ref="2"]' },
          ],
        });
        return;
      }
      if (expression.includes("!== null")) {
        const found = !expression.includes("missing");
        respond({ result: { type: "boolean", value: found } });
        return;
      }
      if (expression.includes("getBoundingClientRect")) {
        if (expression.includes("missing")) {
          respondValue({ ok: false, error: "not-found" });
        } else {
          respondValue({ ok: true, x: 42, y: 24 });
        }
        return;
      }
      if (expression.includes("element.options")) {
        if (expression.includes("missing")) {
          respondValue({ ok: false, error: "not-found" });
        } else if (expression.includes('"zzz"')) {
          respondValue({ ok: false, error: "no-option", options: ["a", "b"] });
        } else {
          respondValue({ ok: true, value: "b", label: "Option B" });
        }
        return;
      }
      if (expression.includes("element.focus")) {
        if (expression.includes("missing")) {
          respondValue({ ok: false, error: "not-found" });
        } else {
          respondValue({ ok: true });
        }
        return;
      }
      if (expression.includes("document.title") && expression.includes("location.href")) {
        respondValue({ title: "Fake Title", url: currentUrl });
        return;
      }
      respond({ result: { type: "string", value: "eval:" + expression } });
      return;
    }
    respond({});
  });
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  port = address && typeof address === "object" ? address.port : 0;
  if (userDataDir) {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(userDataDir, "DevToolsActivePort"),
      String(port) + "\n/devtools/browser/fake\n",
    );
  }
});
