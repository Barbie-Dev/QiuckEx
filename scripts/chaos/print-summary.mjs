import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function renderMarkdown(report) {
  const overall = report.overall ?? {};
  const lines = [
    "# Chaos resilience summary",
    "",
    `- **Result:** ${overall.pass ? "PASS" : "FAIL"}`,
    `- **Duration:** ${Math.round((report.durationMs ?? 0) / 1000)}s`,
    `- **Scenarios:** ${overall.scenariosPassed ?? 0} passed / ${overall.scenariosFailed ?? 0} failed`,
    `- **Process crashes:** ${overall.crashes ? "yes" : "none"}`,
    `- **Memory leak signal:** ${overall.memoryLeak ? "yes" : "none"}`,
    "",
    "| Scenario | Result | Duration |",
    "| --- | --- | --- |",
  ];

  for (const scenario of report.scenarios ?? []) {
    lines.push(`| ${scenario.title} | ${scenario.pass ? "PASS" : "FAIL"} | ${scenario.durationMs}ms |`);
  }

  lines.push("", "## Assertions", "");
  for (const scenario of report.scenarios ?? []) {
    lines.push(`### ${scenario.title}`, "");
    for (const check of scenario.checks ?? []) {
      lines.push(`- ${check.pass ? "PASS" : "FAIL"} — ${check.name} (${check.detail})`);
    }
    lines.push("");
  }

  const memory = report.memory;
  if (memory) {
    lines.push("## Memory", "");
    lines.push(`- RSS start: ${formatMb(memory.startMb)}, end: ${formatMb(memory.endMb)}, delta: ${formatMb(memory.deltaMb)}`);
    lines.push("");
  }

  if (report.diagnostics?.error) {
    lines.push("## Error", "", "```", String(report.diagnostics.error).slice(0, 2000), "```", "");
  }

  return `${lines.join("\n")}\n`;
}

function formatMb(value) {
  return typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(1)} MB` : "unavailable";
}

function main() {
  const reportPath = path.resolve(process.argv[2] || path.join(process.cwd(), "chaos-reports", "chaos-report.json"));
  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  } catch (error) {
    report = {
      overall: { pass: false, scenariosPassed: 0, scenariosFailed: 4 },
      scenarios: [],
      diagnostics: { error: `Unable to read ${reportPath}: ${error.message}` },
    };
  }
  process.stdout.write(renderMarkdown(report));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
