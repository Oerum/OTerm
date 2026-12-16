import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  resolveWhisperBackend,
  whisperBackendFromArgs,
  whisperCargoFeature,
} from "./whisper-backend.mjs";
import { updaterEndpointForBackend, usesAlternateUpdaterChannel } from "./updater-manifest.mjs";
import { ensureWindowsLibClang } from "./windows-bindgen.mjs";
import { ensureWhisperVulkanCmakeFix } from "./whisper-vulkan-cmake.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function findVulkanSdk() {
  const current = process.env.VULKAN_SDK;
  if (current && existsSync(current)) {
    return current;
  }

  if (process.platform !== "win32") {
    return null;
  }

  const sdkRoot = "C:\\VulkanSDK";
  if (!existsSync(sdkRoot)) {
    return null;
  }

  const versions = readdirSync(sdkRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(sdkRoot, entry.name))
    .sort()
    .reverse();

  return versions[0] ?? null;
}

function argsIncludeFeatures(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--features" || args[i] === "-F") {
      return true;
    }
    if (args[i].startsWith("--features=")) {
      return true;
    }
  }
  return false;
}

function injectWhisperFeature(args, feature) {
  if (argsIncludeFeatures(args)) {
    return args;
  }

  console.log(`Using Whisper backend feature: ${feature}`);
  return [...args, "--features", feature];
}

function ensureWindowsVulkanEnv(env) {
  const vulkanSdk = findVulkanSdk();
  if (!vulkanSdk) {
    console.error(
      "VULKAN_SDK is not set and no Vulkan SDK was found under C:\\VulkanSDK.",
    );
    console.error("Install it from https://vulkan.lunarg.com/ then retry.");
    process.exit(1);
  }
  env.VULKAN_SDK = vulkanSdk;
  env.Vulkan_ROOT = vulkanSdk;
  env.Vulkan_INCLUDE_DIR = join(vulkanSdk, "Include");
  env.Vulkan_LIBRARY = join(vulkanSdk, "Lib", "vulkan-1.lib");
  env.CMAKE_PREFIX_PATH = env.CMAKE_PREFIX_PATH
    ? `${vulkanSdk};${env.CMAKE_PREFIX_PATH}`
    : vulkanSdk;

  if (!env.CARGO_TARGET_DIR) {
    env.CARGO_TARGET_DIR = "C:\\oterm-t";
  }
}

function ensureWindowsNativeEnv(env, backend) {
  if (process.platform !== "win32") {
    return;
  }

  ensureWindowsLibClang(env);

  if (backend === "vulkan") {
    ensureWindowsVulkanEnv(env);
  }
}

let args = process.argv.slice(2);
let whisperBackend;
try {
  whisperBackend = whisperBackendFromArgs(args) ?? resolveWhisperBackend();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const env = { ...process.env };
ensureWindowsNativeEnv(env, whisperBackend);
ensureWhisperVulkanCmakeFix(env, whisperBackend);
args = injectWhisperFeature(args, whisperCargoFeature(whisperBackend));

function readConfigArg(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-c" || args[i] === "--config") {
      return { index: i, value: args[i + 1] ?? "", inline: false };
    }
    if (args[i].startsWith("-c=")) {
      return { index: i, value: args[i].slice(3), inline: true, flag: "-c=" };
    }
    if (args[i].startsWith("--config=")) {
      return { index: i, value: args[i].slice(9), inline: true, flag: "--config=" };
    }
  }
  return { index: -1, value: "", inline: false };
}

function writeConfigArg(args, configIndex, config, inline, flag) {
  const serialized = JSON.stringify(config);
  if (configIndex === -1) {
    args.push("-c", serialized);
    return;
  }
  if (inline) {
    args[configIndex] = `${flag}${serialized}`;
    return;
  }
  args[configIndex + 1] = serialized;
}

if (args.includes("build")) {
  const hasSigningKey = Boolean(env.TAURI_SIGNING_PRIVATE_KEY || env.TAURI_PRIVATE_KEY);
  const { index: configIndex, value: configValue, inline, flag } = readConfigArg(args);

  let mergedConfig = {};
  if (configValue) {
    try {
      mergedConfig = JSON.parse(configValue);
    } catch {
      console.warn("Failed to parse existing --config argument, overriding it.");
    }
  }

  mergedConfig.bundle = {
    ...mergedConfig.bundle,
    createUpdaterArtifacts: hasSigningKey,
  };

  if (usesAlternateUpdaterChannel(whisperBackend)) {
    mergedConfig.plugins = {
      ...mergedConfig.plugins,
      updater: {
        ...mergedConfig.plugins?.updater,
        endpoints: [updaterEndpointForBackend(whisperBackend)],
      },
    };
  }

  if (!hasSigningKey) {
    console.log("TAURI_SIGNING_PRIVATE_KEY not set. Disabling updater artifacts for this local build.");
  }

  writeConfigArg(args, configIndex, mergedConfig, inline, flag);
}

const tauriJs = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");

// tauri dev uses cargo run, which only builds the default OTerm binary.
if (args[0] === "dev") {
  const options = args.slice(1);
  const separator = options.indexOf("--");
  const tauriOptions = separator < 0 ? options : options.slice(0, separator);
  if (!tauriOptions.some(flag => ["--help", "-h", "--version", "-V"].includes(flag))) {
    const runnerOptions = separator < 0 ? [] : options.slice(separator + 1);
    const appArgs = runnerOptions.indexOf("--");
    const { values } = parseArgs({
      args: [...tauriOptions, ...(appArgs < 0 ? runnerOptions : runnerOptions.slice(0, appArgs))],
      options: {
        target: { type: "string", short: "t" },
        "target-dir": { type: "string" },
        profile: { type: "string" },
        release: { type: "boolean" },
      },
      strict: false,
      allowPositionals: true,
    });
    const build = ["build", "--bin", "oterm-terminal-mcp", "--features", whisperCargoFeature(whisperBackend)];
    for (const flag of ["target", "target-dir", "profile"]) {
      if (values[flag]) build.push("--" + flag, values[flag]);
    }
    if (values.release) build.push("--release");
    execFileSync("cargo", build, { cwd: join(root, "src-tauri"), env, stdio: "inherit", windowsHide: true });
  }
}

const child = spawn(process.execPath, [tauriJs, ...args], {
  env,
  stdio: "inherit",
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
