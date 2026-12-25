#!/usr/bin/env node
/**
 * One-command installer for dsh-connect-autoclaw.
 *
 *   node scripts/install.mjs              # install into the default profile
 *   node scripts/install.mjs --uninstall  # undo
 *   node scripts/install.mjs --dsh-home "C:\\Users\\me\\.dsh" --profile desktop
 *
 * It does three things:
 *   1. links this folder into <profile>/node_modules/dsh-connect-autoclaw
 *   2. adds "dsh-connect-autoclaw" to <profile>/package.json dependencies (file:)
 *   3. appends it to dsh.profile.bundles so DSH loads it on the next start
 */
import { existsSync, lstatSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, unlinkSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = "dsh-connect-autoclaw";
const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(here, "..");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? fallback : v;
}

const uninstall = process.argv.includes("--uninstall");
const dshHome = resolve(arg("dsh-home", join(homedir(), ".dsh")));
const profileName = arg("profile", "desktop");
const profileDir = join(dshHome, "profiles", profileName);
const profilePkgPath = join(profileDir, "package.json");
const linkPath = join(profileDir, "node_modules", PKG);

if (!existsSync(profilePkgPath)) {
  console.error(`No DSH profile found at ${profilePkgPath}`);
  console.error(`Pass --profile <name> (usually "desktop" or "default"), or --dsh-home <path>.`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(profilePkgPath, "utf8").replace(/^\uFEFF/, ""));
pkg.dependencies ??= {};
pkg.dsh ??= {};
pkg.dsh.profile ??= {};
pkg.dsh.profile.bundles ??= [];
const bundles = pkg.dsh.profile.bundles;

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
copyFileSync(profilePkgPath, `${profilePkgPath}.bak-${stamp}`);

function linkExists() {
  try {
    lstatSync(linkPath);
    return true;
  } catch {
    return false;
  }
}

if (uninstall) {
  delete pkg.dependencies[PKG];
  const at = bundles.indexOf(PKG);
  if (at !== -1) bundles.splice(at, 1);
  writeFileSync(profilePkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  if (linkExists()) {
    const st = lstatSync(linkPath);
    if (st.isSymbolicLink() || st.isDirectory()) {
      if (st.isSymbolicLink()) unlinkSync(linkPath);
      else console.warn(`Left ${linkPath} in place: it is a real directory, remove it yourself if it was not created by this script.`);
    }
  }
  console.log(`Removed ${PKG} from ${profilePkgPath}. Restart DSH to unload it.`);
  process.exit(0);
}

// 1. link
if (!linkExists()) {
  mkdirSync(join(profileDir, "node_modules"), { recursive: true });
  try {
    symlinkSync(pluginDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    console.log(`linked ${linkPath} -> ${pluginDir}`);
  } catch (error) {
    console.error(`Could not create the link: ${error.message}`);
    console.error(`Create it by hand:  cmd /c mklink /J "${linkPath}" "${pluginDir}"`);
    process.exit(1);
  }
} else {
  console.log(`link already present: ${linkPath}`);
}

// 2 + 3. dependency + bundle
const spec = `file:${pluginDir.replace(/\\/g, "/")}`;
if (pkg.dependencies[PKG] !== spec) {
  pkg.dependencies[PKG] = spec;
}
if (!bundles.includes(PKG)) bundles.push(PKG);
writeFileSync(profilePkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
console.log(`registered ${PKG} in ${profilePkgPath}`);

console.log("");
console.log("Done. Restart DSH, then pick the \"AutoClaw\" provider in model settings.");
console.log("The AutoClaw desktop app must be installed and signed in on this machine.");
