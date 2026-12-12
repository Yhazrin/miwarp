#!/usr/bin/env node
// Both platforms upload to one draft. Only the final job can publish an update.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const config = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));

function releaseNotes() {
  const section = readFileSync("CHANGELOG.md", "utf8")
    .split(/^## /m)
    .find((entry) => entry.startsWith("[" + config.version + "] "));
  if (!section) throw new Error("Missing changelog for " + config.version);
  return section.slice(section.indexOf("\n")).trim();
}

// The configured Tauri key and detached signatures are base64-wrapped minisign files.
// "ED" signs the BLAKE2b digest, not the archive bytes directly.
function minisignLine(encoded) {
  return Buffer.from(Buffer.from(encoded, "base64").toString().split(/\r?\n/)[1], "base64");
}
const publicKey = minisignLine(config.plugins.updater.pubkey);
const key = createPublicKey({
  format: "der",
  type: "spki",
  key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), publicKey.subarray(10)]),
});

export function assemble(dir, repo, version, notes) {
  const base = "MiWarp_" + version;
  const mac = base + "_universal.app.tar.gz";
  const exe = base + "_x64-setup.exe";
  const msi = base + "_x64_en-US.msi";
  const dmg = base + "_universal.dmg";
  const checksums = [];
  function asset(name) {
    const body = readFileSync(join(dir, name));
    if (!body.length) throw new Error("Empty asset: " + name);
    checksums.push(createHash("sha256").update(body).digest("hex") + "  " + name);
    return body;
  }
  function signed(name) {
    const digest = createHash("blake2b512").update(asset(name)).digest();
    const signature = asset(name + ".sig")
      .toString()
      .trim();
    const packet = minisignLine(signature);
    if (
      packet.subarray(0, 2).toString() !== "ED" ||
      !packet.subarray(2, 10).equals(publicKey.subarray(2, 10)) ||
      !verify(null, digest, key, packet.subarray(10))
    )
      throw new Error("Invalid updater signature: " + name);
    console.log("Verified " + name);
    return {
      signature,
      url: "https://github.com/" + repo + "/releases/download/v" + version + "/" + name,
    };
  }

  asset(dmg);
  const app = signed(mac);
  const setup = signed(exe);
  const platforms = {
    "windows-x86_64": setup,
    "windows-x86_64-nsis": setup,
    "windows-x86_64-msi": signed(msi),
  };
  for (const arch of ["aarch64", "x86_64", "universal"]) {
    platforms["darwin-" + arch] = app;
    platforms["darwin-" + arch + "-app"] = app;
  }
  const metadata = { version, notes, pub_date: new Date().toISOString(), platforms };
  writeFileSync(join(dir, "latest.json"), JSON.stringify(metadata, null, 2) + "\n");
  asset("latest.json");
  writeFileSync(join(dir, "SHA256SUMS"), checksums.join("\n") + "\n");
  return metadata;
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
  const dir = process.argv[2];
  if (dir === "--notes") console.log(releaseNotes());
  else {
    const repo = process.env.GITHUB_REPOSITORY;
    if (!dir || !repo) throw new Error("Expected asset directory and GITHUB_REPOSITORY");
    assemble(dir, repo, config.version, releaseNotes());
  }
}
