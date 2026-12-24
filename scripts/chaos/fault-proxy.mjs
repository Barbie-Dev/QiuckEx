import http from "node:http";
import https from "node:https";
import net from "node:net";

const SERVICES = ["supabase", "horizon", "soroban", "redis"];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": body.length,
    ...extraHeaders,
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) break;
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

function supabaseResponse(req) {
  const url = req.url || "/";
  if (url.includes("/rest/v1/")) return [];
  if (url.includes("/auth/v1/")) return {};
  if (url.includes("/functions/v1/")) return {};
  return {};
}

function horizonResponse(req) {
  const url = req.url || "/";
  if (url.startsWith("/paths/strict-receive")) {
    return {
      _embedded: {
        records: [
          {
            source_asset_type: "native",
            source_amount: "105.0000000",
            destination_asset_type: "credit_alphanum4",
            destination_asset_code: "USDC",
            destination_asset_issuer: USDC_ISSUER,
            destination_amount: "100000000",
            path: [],
          },
        ],
      },
    };
  }
  if (url.includes("/operations")) return { _embedded: { records: [] } };
  if (url.includes("/payments")) return { _embedded: { records: [] } };
  if (url.startsWith("/accounts/")) {
    return {
      account_id: url.split("/")[2],
      sequence: "1",
      balances: [],
    };
  }
  return { _embedded: { records: [] } };
}

function sorobanResponse(req, body) {
  const id = body?.id ?? 1;
  if (body?.method === "getNetwork" || req.url === "/") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        passphrase: "Test SDF Network ; September 2015",
        protocolVersion: 20,
        commitHash: "chaos",
        historyRetentionInLedgers: 0,
        ledgerRetentionInLedgers: 0,
        maxTxSize: 0,
      },
    };
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "unsupported" } };
}

function responseFor(service, req, body) {
  if (service === "supabase") return supabaseResponse(req);
  if (service === "horizon") return horizonResponse(req);
  return sorobanResponse(req, body);
}

function listen(server, requestedPort) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      const address = server.address();
      resolve(address && typeof address === "object" ? address.port : requestedPort);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
}

export class FaultProxy {
  constructor({ ports = {}, tls, logger = () => {} } = {}) {
    this.logger = logger;
    this.tls = tls;
    this.requestedPorts = ports;
    this.ports = {};
    this.servers = {};
    this.sockets = new Set();
    this.counts = { supabase: 0, horizon: 0, soroban: 0, redis: 0 };
    this.faults = Object.fromEntries(
      SERVICES.map((service) => [service, { mode: "healthy", delayMs: 0, status: 0 }]),
    );
  }

  async handleService(service, req, res) {
    const fault = this.faults[service];
    this.counts[service] += 1;

    if (fault.mode === "reset" || fault.mode === "drop") {
      req.socket.destroy();
      return;
    }

    const body = await readJson(req);
    if (fault.delayMs > 0) await sleep(fault.delayMs);

    if (!res.destroyed) {
      if (fault.status > 0) {
        sendJson(res, fault.status, { error: `chaos-${fault.status}` });
        return;
      }
      if (req.method === "HEAD") {
        res.writeHead(200);
        res.end();
        return;
      }
      sendJson(res, 200, responseFor(service, req, body));
    }
  }

  handleAdmin(req, res) {
    const url = req.url || "/";
    if (req.method === "GET" && url.startsWith("/state")) {
      sendJson(res, 200, {
        faults: this.faults,
        counts: this.counts,
        ports: this.ports,
      });
      return;
    }
    if (req.method === "POST" && url.startsWith("/fault")) {
      void readJson(req).then((body) => {
        this.setFault(body.service, body);
        sendJson(res, 200, { ok: true, fault: this.faults[body.service] });
      });
      return;
    }
    if (req.method === "POST" && url.startsWith("/reset")) {
      this.reset();
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  }

  setFault(service, { mode = "healthy", delayMs = 0, status = 0 } = {}) {
    if (!SERVICES.includes(service)) throw new Error(`unknown chaos service: ${service}`);
    this.faults[service] = { mode, delayMs: Number(delayMs) || 0, status: Number(status) || 0 };
    this.logger(`fault ${service} -> ${mode} delay=${this.faults[service].delayMs}ms status=${this.faults[service].status}`);
  }

  setAllHealthy() {
    for (const service of SERVICES) this.setFault(service, "healthy");
  }

  reset() {
    this.setAllHealthy();
    for (const service of Object.keys(this.counts)) this.counts[service] = 0;
  }

  getState() {
    return {
      faults: structuredClone(this.faults),
      counts: { ...this.counts },
      ports: { ...this.ports },
    };
  }

  async start() {
    for (const service of ["supabase", "horizon"]) {
      const server = http.createServer((req, res) => {
        void this.handleService(service, req, res);
      });
      server.on("connection", (socket) => this.sockets.add(socket));
      this.servers[service] = server;
      this.ports[service] = await listen(server, this.requestedPorts[service] ?? 0);
    }

    const sorobanHandler = (req, res) => {
      void this.handleService("soroban", req, res);
    };
    const sorobanServer = this.tls
      ? https.createServer(this.tls, sorobanHandler)
      : http.createServer(sorobanHandler);
    sorobanServer.on("connection", (socket) => this.sockets.add(socket));
    this.servers.soroban = sorobanServer;
    this.ports.soroban = await listen(sorobanServer, this.requestedPorts.soroban ?? 0);

    const redisServer = net.createServer((socket) => {
      this.sockets.add(socket);
      this.counts.redis += 1;
      if (this.faults.redis.mode === "reset" || this.faults.redis.mode === "drop") {
        socket.destroy();
        return;
      }
      socket.on("error", () => {});
      socket.write("+OK\r\n");
    });
    this.servers.redis = redisServer;
    this.ports.redis = await listen(redisServer, this.requestedPorts.redis ?? 0);

    const adminServer = http.createServer((req, res) => this.handleAdmin(req, res));
    this.servers.admin = adminServer;
    this.ports.admin = await listen(adminServer, this.requestedPorts.admin ?? 0);

    return { ...this.ports };
  }

  async stop() {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await Promise.all(Object.values(this.servers).map(closeServer));
    this.servers = {};
  }
}
