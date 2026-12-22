#!/usr/bin/env node
import { spawnSync } from "node:child_process";

const timeoutMs = 8_000;
const projectRef = process.env.SUPABASE_PROJECT_REF;
const managementToken = process.env.SUPABASE_ACCESS_TOKEN;
const gameUrl = process.env.GWQ_GAME_URL ?? "https://skill-deploy-1nu1ewxidj.vercel.app";
const runQc = process.argv.includes("--qc");
const results = [];

async function getJson(label, url, headers = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    const body = await response.json().catch(() => null);
    return { label, ok: response.ok, status: response.status, body };
  } catch (error) {
    return { label, ok: false, status: null, error: error.name === "AbortError" ? "timed out" : "network error" };
  } finally {
    clearTimeout(timeout);
  }
}

async function checkGame(label, url) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { redirect: "follow", signal: controller.signal });
    const contentType = response.headers.get("content-type") ?? "";
    return {
      check: label,
      ok: response.ok && contentType.includes("text/html"),
      detail: {
        status: response.status,
        contentType: contentType.split(";")[0],
        finalUrl: response.url,
        responseTimeMs: Date.now() - startedAt,
      },
    };
  } catch (error) {
    return {
      check: label,
      ok: false,
      detail: { error: error.name === "AbortError" ? "timed out" : "network error", responseTimeMs: Date.now() - startedAt },
    };
  } finally {
    clearTimeout(timeout);
  }
}

function summarizeStatus(body) {
  const indicator = body?.status?.indicator ?? "unknown";
  return { indicator };
}

function summarizeHealth(body) {
  const items = Array.isArray(body) ? body : body?.services ?? [];
  return items.map((service) => ({
    name: service.name ?? service.service,
    status: service.status,
  }));
}

const [provider, incidents] = await Promise.all([
  getJson("Supabase provider status", "https://status.supabase.com/api/v2/status.json"),
  getJson("Supabase incident list", "https://status.supabase.com/api/v2/incidents.json"),
]);
results.push(await checkGame("Production game availability", gameUrl));
const incidentList = Array.isArray(incidents.body?.incidents) ? incidents.body.incidents : [];
const activeIncidents = incidentList
  .filter(({ status }) => status !== "resolved" && status !== "postmortem")
  .map(({ name, status }) => ({ name, status }));
results.push({
  check: provider.label,
  // Supabase's overall status indicator is the authoritative availability signal.
  // Keep incident notices in the report, but don't fail the monitor for an
  // incident whose status page still reports overall service as operational.
  ok: provider.ok && provider.body?.status?.indicator === "none" && incidents.ok,
  detail: provider.ok
    ? {
        ...summarizeStatus(provider.body),
        activeIncidents,
        incidentsCheck: incidents.ok ? "ok" : `failed (${incidents.status ?? incidents.error ?? "invalid response"})`,
      }
    : { status: provider.status, error: provider.error ?? "invalid response" },
});

let projectHealthAvailable = false;
if (projectRef && managementToken) {
  const validRef = /^[a-z0-9]{20}$/.test(projectRef);
  if (!validRef) {
    results.push({ check: "Supabase project health", ok: false, detail: { error: "SUPABASE_PROJECT_REF must be a 20-character project ref" } });
  } else {
    const health = await getJson(
      "Supabase project health",
      `https://api.supabase.com/v1/projects/${projectRef}/health`,
      { Authorization: `Bearer ${managementToken}` },
    );
    const services = summarizeHealth(health.body);
    results.push({
      check: health.label,
      ok: health.ok && services.length > 0 && services.every((service) => service.status === "ACTIVE_HEALTHY"),
      detail: health.ok ? { services } : { status: health.status, error: health.error ?? "request failed; check token scope and project ref" },
    });
    projectHealthAvailable = true;
  }
} else {
  results.push({
    check: "Supabase project health",
    ok: true,
    detail: { status: "not checked", reason: "Detailed project health needs the optional SUPABASE_PROJECT_REF and SUPABASE_ACCESS_TOKEN" },
  });
}

if (runQc) {
  const result = spawnSync("npm", ["run", "quality:check"], { stdio: "inherit", shell: false });
  results.push({ check: "Game quality gate", ok: result.status === 0, detail: { exitCode: result.status } });
}

const blocked = results.some((result) => !result.ok);
const limited = !projectHealthAvailable;
const report = {
  guardian: "Global Word Quest daily health check",
  checkedAt: new Date().toISOString(),
  decision: blocked
    ? "ACTION NEEDED: one or more checks failed"
    : limited
      ? "BASIC CHECKS PASSED: add the optional Supabase token for detailed project health"
      : "HEALTHY: all configured checks passed",
  results,
};
process.stdout.write(`\n${JSON.stringify(report, null, 2)}\n`);

if (process.env.GITHUB_STEP_SUMMARY) {
  const lines = [
    "# Global Word Quest daily health check",
    "",
    `**Checked:** ${report.checkedAt}`,
    `**Status:** ${report.decision}`,
    "",
    "| Check | Result | Details |",
    "|---|---|---|",
    ...results.map((result) => {
      const details = Object.entries(result.detail ?? {})
        .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
        .join("; ")
        .replaceAll("|", "\\|");
      return `| ${result.check} | ${result.ok ? "PASS" : "ATTENTION"} | ${details || "No extra details"} |`;
    }),
    "",
    "This report checks availability and service health only. It does not sign in as a player or change gameplay data.",
  ];
  await import("node:fs/promises").then(({ appendFile }) => appendFile(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`));
}
process.exitCode = blocked ? 1 : 0;
