import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { FaultProxy } from "./fault-proxy.mjs";
import { renderMarkdown } from "./print-summary.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_BACKEND_DIR = path.join(REPO_ROOT, "app", "backend");
const DEFAULT_REPORT_DIR = path.join(REPO_ROOT, "chaos-reports");
const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const AQUA_ISSUER = "GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA";

function parseArgs(argv) {
  const args = {
    reportDir: process.env.CHAOS_REPORT_DIR || DEFAULT_REPORT_DIR,
    backendDir: process.env.CHAOS_BACKEND_DIR || DEFAULT_BACKEND_DIR,
    requestTimeoutMs: Number(process.env.CHAOS_REQUEST_TIMEOUT_MS || 2500),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--report-dir" && argv[i + 1]) args.reportDir = argv[++i];
    if (arg === "--backend-dir" && argv[i + 1]) args.backendDir = argv[++i];
    if (arg === "--request-timeout-ms" && argv[i + 1]) args.requestTimeoutMs = Number(argv[++i]);
  }
  args.reportDir = path.resolve(args.reportDir);
  args.backendDir = path.resolve(args.backendDir);
  return args;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function ensureTls(dir) {
  const keyPath = path.join(dir, "chaos-key.pem");
  const certPath = path.join(dir, "chaos-cert.pem");
  try {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath, "-days", "1",
      "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ], { stdio: "ignore" });
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  } catch {
    return null;
  }
}

async function request(baseUrl, target, options = {}) {
  const timeoutMs = options.timeoutMs ?? 2500;
  const started = Date.now();
  try {
    const response = await fetch(`${baseUrl}${target}`, {
      method: options.method || "GET",
      headers: options.body
        ? { "content-type": "application/json" }
        : undefined,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return {
      status: response.status,
      json,
      text: text.slice(0, 2000),
      latencyMs: Date.now() - started,
    };
  } catch (error) {
    return {
      status: 0,
      json: undefined,
      text: String(error?.message || error),
      latencyMs: Date.now() - started,
    };
  }
}

function assertion(name, pass, detail) {
  return { name, pass: Boolean(pass), detail: String(detail) };
}

function checkByName(payload, name) {
  const checks = payload?.checks;
  if (!Array.isArray(checks)) return undefined;
  return checks.find((check) => check?.name === name);
}

function readRssMb(pid) {
  try {
    if (fs.existsSync(`/proc/${pid}/status`)) {
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const match = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
      if (match) return Number(match[1]) / 1024;
    }
    const output = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
    const kb = Number(output.trim());
    return Number.isFinite(kb) ? kb / 1024 : null;
  } catch {
    return null;
  }
}

async function waitForHealth(baseUrl, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const result = await request(baseUrl, "/health", { timeoutMs: 1000 });
    if (result.status === 200) return result;
    await sleep(200);
  }
  throw new Error("backend /health did not become ready within the startup budget");
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 2000).unref();
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(args.reportDir, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "quickex-chaos-"));
  const logPath = path.join(tempDir, "backend.log");
  const logFd = fs.openSync(logPath, "w");
  const tls = ensureTls(tempDir);
  const proxy = new FaultProxy({
    tls: tls || undefined,
    logger: (message) => process.stdout.write(`[chaos] ${message}\n`),
  });
  const ports = await proxy.start();
  const backendPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${backendPort}`;
  const startedAt = Date.now();
  let child;
  let exiting = false;
  let exitInfo = null;
  let logBuffer = "";
  const scenarios = [];
  let baseline = null;
  let rss = null;

  const env = {
    ...process.env,
    NODE_ENV: "test",
    NETWORK: "testnet",
    STELLAR_NETWORK: "testnet",
    PORT: String(backendPort),
    HOST: "127.0.0.1",
    SUPABASE_URL: `http://127.0.0.1:${ports.supabase}`,
    SUPABASE_ANON_KEY: "chaos-anon-key",
    HORIZON_URL: `http://127.0.0.1:${ports.horizon}`,
    SOROBAN_RPC_URL: `${tls ? "https" : "http"}://127.0.0.1:${ports.soroban}`,
    SOROBAN_RPC_MAX_RETRIES: "1",
    SOROBAN_RPC_TIMEOUT_MS: "1500",
    HORIZON_REQUEST_TIMEOUT_MS: "1500",
    REDIS_URL: `redis://127.0.0.1:${ports.redis}`,
    METRICS_ENDPOINT_PROTECTED: "false",
    SENTRY_DSN: "",
    SEED_RESET_ENABLED: "false",
  };
  delete env.OTEL_EXPORTER_OTLP_ENDPOINT;

  try {
    child = spawn(process.execPath, ["dist/main.js"], {
      cwd: args.backendDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const capture = (chunk) => {
      const text = chunk.toString("utf8");
      logBuffer = `${logBuffer}${text}`.slice(-200000);
      fs.writeSync(logFd, text);
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.on("exit", (code, signal) => {
      exitInfo = { code, signal };
      if (!exiting) process.stdout.write(`[chaos] backend exited early: ${code ?? signal}\n`);
    });

    await waitForHealth(baseUrl, 45000);
    const live = await request(baseUrl, "/health", { timeoutMs: args.requestTimeoutMs });
    const ready = await request(baseUrl, "/ready", { timeoutMs: 6000 });
    const supabaseCheck = checkByName(ready.json, "supabase");
    const horizonCheck = checkByName(ready.json, "horizon");
    baseline = {
      liveStatus: live.status,
      readyStatus: ready.status,
      supabase: supabaseCheck?.status ?? "missing",
      horizon: horizonCheck?.status ?? "missing",
      soroban: checkByName(ready.json, "soroban_rpc")?.status ?? "missing",
    };
    rss = { start: readRssMb(child.pid), samples: [] };

    const runScenario = async (id, title, budgetMs, execute) => {
      const started = Date.now();
      proxy.setAllHealthy();
      let checks = [];
      let error = null;
      try {
        checks = await execute();
      } catch (injectError) {
        error = String(injectError?.message || injectError);
        checks.push(assertion("scenario executed without harness error", false, error));
      } finally {
        proxy.setAllHealthy();
      }
      const sample = readRssMb(child?.pid);
      if (sample !== null) rss.samples.push(sample);
      return {
        id,
        title,
        budgetMs,
        pass: checks.length > 0 && checks.every((check) => check.pass),
        durationMs: Date.now() - started,
        checks,
      };
    };

    scenarios.push(await runScenario("redis-unreachable", "Redis unreachable: rate limiter and quote cache degrade safely", args.requestTimeoutMs, async () => {
      const checks = [];
      proxy.setFault("redis", { mode: "reset" });
      const network = await request(baseUrl, "/v1/network", { timeoutMs: args.requestTimeoutMs });
      checks.push(assertion("network config served while Redis resets connections", network.status === 200, `status=${network.status}`));

      const payload = {
        destinationAmount: "10",
        destinationAsset: { code: "USDC", issuer: USDC_ISSUER },
        sourceAssets: [{ code: "XLM" }],
      };
      const created = await request(baseUrl, "/stellar/quote", {
        method: "POST",
        body: payload,
        timeoutMs: args.requestTimeoutMs,
      });
      const quoteId = created.json?.quoteId;
      checks.push(assertion("quote created without Redis", [200, 201].includes(created.status) && Boolean(quoteId), `status=${created.status}`));
      if (quoteId) {
        const fetched = await request(baseUrl, `/stellar/quote/${quoteId}`, { timeoutMs: args.requestTimeoutMs });
        checks.push(assertion("quote cache serves stored quote", fetched.status === 200, `status=${fetched.status}`));
      }
      const miss = await request(baseUrl, "/stellar/quote/qx_missing", { timeoutMs: args.requestTimeoutMs });
      checks.push(assertion("quote cache miss stays non-500", miss.status === 404 || miss.status === 410, `status=${miss.status}`));

      const burst = [];
      for (let i = 0; i < 12; i += 1) {
        burst.push(await request(baseUrl, "/health", { timeoutMs: args.requestTimeoutMs }));
      }
      const bad = burst.filter((result) => result.status === 0 || result.status >= 500);
      checks.push(assertion("rate-limit burst has no 5xx or timeouts", bad.length === 0, `statuses=${burst.map((result) => result.status).join(",")}`));
      checks.push(assertion("backend process survived Redis fault", exitInfo === null, exitInfo ? JSON.stringify(exitInfo) : "alive"));
      return checks;
    }));

    scenarios.push(await runScenario("horizon-429-burst", "Horizon 429 burst: fail-fast 503 with HORIZON_UNAVAILABLE", args.requestTimeoutMs, async () => {
      const checks = [];
      proxy.setFault("horizon", { mode: "status", status: 429 });
      const tx = await request(baseUrl, `/transactions?accountId=${USDC_ISSUER}`, { timeoutMs: args.requestTimeoutMs });
      checks.push(assertion("Horizon 429 is mapped to 503", tx.status === 503, `status=${tx.status}`));
      checks.push(assertion("error code is HORIZON_UNAVAILABLE", tx.json?.error?.code === "HORIZON_UNAVAILABLE", `code=${tx.json?.error?.code ?? "none"}`));
      checks.push(assertion("failure stays inside timeout budget", tx.latencyMs <= args.requestTimeoutMs, `${tx.latencyMs}ms <= ${args.requestTimeoutMs}ms`));
      const live = await request(baseUrl, "/health", { timeoutMs: args.requestTimeoutMs });
      checks.push(assertion("liveness remains 200", live.status === 200, `status=${live.status}`));
      return checks;
    }));

    scenarios.push(await runScenario("horizon-latency-spike", "Horizon latency spike: breaker opens and subsequent calls fail fast", args.requestTimeoutMs * 2, async () => {
      const checks = [];
      proxy.setFault("horizon", { mode: "delay", delayMs: 250, status: 503 });
      const target = `/transactions?accountId=${AQUA_ISSUER}`;
      const first = await request(baseUrl, target, { timeoutMs: args.requestTimeoutMs * 2 });
      checks.push(assertion("slow Horizon 503 returns 503", first.status === 503, `status=${first.status}`));
      checks.push(assertion("first failure stays inside timeout budget", first.latencyMs <= args.requestTimeoutMs * 2, `${first.latencyMs}ms`));
      const second = await request(baseUrl, target, { timeoutMs: args.requestTimeoutMs });
      checks.push(assertion("breaker-open response is 503", second.status === 503, `status=${second.status}`));
      checks.push(assertion("breaker-open code is HORIZON_UNAVAILABLE", second.json?.error?.code === "HORIZON_UNAVAILABLE", `code=${second.json?.error?.code ?? "none"}`));
      checks.push(assertion("breaker-open call fails faster than upstream call", second.latencyMs < first.latencyMs, `${second.latencyMs}ms < ${first.latencyMs}ms`));
      const live = await request(baseUrl, "/health", { timeoutMs: args.requestTimeoutMs });
      checks.push(assertion("liveness remains 200", live.status === 200, `status=${live.status}`));
      return checks;
    }));

    scenarios.push(await runScenario("supabase-timeout", "Supabase outage: readiness 503 while liveness stays 200", args.requestTimeoutMs * 2, async () => {
      const checks = [];
      proxy.setFault("supabase", { mode: "reset" });
      const live = await request(baseUrl, "/health", { timeoutMs: args.requestTimeoutMs });
      checks.push(assertion("liveness stays 200 during Supabase outage", live.status === 200, `status=${live.status}`));
      const ready = await request(baseUrl, "/ready", { timeoutMs: args.requestTimeoutMs * 2 });
      checks.push(assertion("readiness flips to 503", ready.status === 503, `status=${ready.status}`));
      checks.push(assertion("Supabase check reports down", checkByName(ready.json, "supabase")?.status === "down", `status=${checkByName(ready.json, "supabase")?.status ?? "missing"}`));
      checks.push(assertion("readiness fails fast", ready.latencyMs <= args.requestTimeoutMs * 2, `${ready.latencyMs}ms`));
      proxy.setFault("supabase", { mode: "healthy" });
      const recovered = await request(baseUrl, "/ready", { timeoutMs: args.requestTimeoutMs * 2 });
      checks.push(assertion("Supabase check recovers", checkByName(recovered.json, "supabase")?.status === "up", `status=${checkByName(recovered.json, "supabase")?.status ?? "missing"}`));
      return checks;
    }));

    rss.end = readRssMb(child?.pid);
    const deltaMb = rss.start !== null && rss.end !== null ? rss.end - rss.start : null;
    const crashPattern = /uncaughtexception|unhandledrejection|fatal error|heap out of memory|process out of memory/i;
    const crashes = exitInfo !== null || crashPattern.test(logBuffer);
    const memoryLeak = deltaMb !== null && (deltaMb > 96 || (rss.start > 0 && rss.end / rss.start > 2.5));
    const passed = scenarios.filter((scenario) => scenario.pass).length;
    const failed = scenarios.length - passed;
    const pass = failed === 0 && !crashes && !memoryLeak && baseline.supabase === "up" && baseline.horizon === "up";

    const report = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      target: { baseUrl, backendPid: child.pid, args: { requestTimeoutMs: args.requestTimeoutMs } },
      overall: {
        pass,
        scenariosPassed: passed,
        scenariosFailed: failed,
        crashes,
        memoryLeak,
      },
      baseline,
      memory: { startMb: rss.start, samplesMb: rss.samples, endMb: rss.end, deltaMb },
      proxy: proxy.getState(),
      scenarios,
      diagnostics: { crashed: crashes, exitInfo, logTail: pass ? undefined : logBuffer.slice(-8000) },
    };

    fs.writeFileSync(path.join(args.reportDir, "chaos-report.json"), `${JSON.stringify(report, null, 2)}\n`);
    fs.writeFileSync(path.join(args.reportDir, "chaos-report.md"), renderMarkdown(report));
    process.stdout.write(renderMarkdown(report));
    fs.copyFileSync(logPath, path.join(args.reportDir, "backend.log"));
    process.exitCode = pass ? 0 : 1;
  } catch (error) {
    const message = String(error?.stack || error);
    process.stdout.write(`[chaos] suite failed: ${message}\n`);
    const report = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      target: { baseUrl },
      overall: { pass: false, scenariosPassed: 0, scenariosFailed: 4, crashes: exitInfo !== null, memoryLeak: false },
      baseline,
      scenarios,
      diagnostics: { logTail: logBuffer.slice(-8000), error: message },
    };
    fs.writeFileSync(path.join(args.reportDir, "chaos-report.json"), `${JSON.stringify(report, null, 2)}\n`);
    fs.writeFileSync(path.join(args.reportDir, "chaos-report.md"), renderMarkdown(report));
    process.stdout.write(renderMarkdown(report));
    process.exitCode = 1;
  } finally {
    exiting = true;
    stopChild(child);
    await proxy.stop();
    fs.closeSync(logFd);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

void run();
