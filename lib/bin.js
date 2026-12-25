#!/usr/bin/env node
/**
 * dsh-connect-autoclaw doctor/status CLI.
 *
 * Usage:
 *   dsh-connect-autoclaw status   # who is signed in, token expiry, catalog
 *   dsh-connect-autoclaw doctor   # full check, non-zero exit on failure
 */
import { readAutoClawSession, fetchAutoClawModels, explainAutoClawFailure, autoClawDataRoot } from "./index.js";

const command = process.argv[2] ?? "status";

function stamp(ms) {
  if (ms === undefined) return "unknown";
  return new Date(ms).toISOString();
}

async function status() {
  console.log(`data root : ${autoClawDataRoot()}`);
  const session = readAutoClawSession();
  console.log(`account   : ${session.displayName} (${session.accountKey.slice(0, 12)}…)`);
  console.log(`expires   : ${stamp(session.expiresAt)}`);
  const remaining = session.expiresAt === undefined ? undefined : session.expiresAt - Date.now();
  if (remaining !== undefined) console.log(`remaining : ${Math.round(remaining / 3600000)}h`);

  const models = await fetchAutoClawModels(session.token);
  console.log(`models    : ${models.length}`);
  for (const model of models) {
    console.log(`  - ${model.id.padEnd(26)} ${model.name.padEnd(20)} ctx=${model.contextWindow} max=${model.maxTokens} in=${model.input.join("+")}`);
  }
  return models;
}

async function doctor() {
  let ok = true;
  try {
    await status();
  } catch (error) {
    ok = false;
    console.log(`FAIL      : ${explainAutoClawFailure(error?.message ?? String(error))}`);
  }
  console.log("");
  console.log("entitlement note: AutoClaw 的模型调用需要账号有可用权益；无权益时网关返回 406（空响应体），");
  console.log("                  开放平台侧返回 429 code 1309「GLM Coding Plan 套餐已到期」。");
  if (!ok) process.exitCode = 1;
}

if (command === "doctor") await doctor();
else if (command === "status") {
  try {
    await status();
  } catch (error) {
    console.error(explainAutoClawFailure(error?.message ?? String(error)));
    process.exitCode = 1;
  }
} else {
  console.error(`unknown command: ${command}\nusage: dsh-connect-autoclaw [status|doctor]`);
  process.exitCode = 2;
}
