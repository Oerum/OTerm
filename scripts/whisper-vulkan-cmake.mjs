import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export const WHISPER_VULKAN_CMAKE_FIX = join(
  root,
  "src-tauri",
  "cmake",
  "whisper-vulkan-fix.cmake",
).replaceAll("\\", "/");

export function ensureWhisperVulkanCmakeFix(env, backend) {
  if (backend !== "vulkan" || env.CMAKE_PROJECT_INCLUDE) {
    return;
  }
  if (existsSync(WHISPER_VULKAN_CMAKE_FIX)) {
    env.CMAKE_PROJECT_INCLUDE = WHISPER_VULKAN_CMAKE_FIX;
  }
}
