import { expect, test } from "vitest";
import { createTempDir } from "../test-utils/temp-dir.js";
import { loadConfig } from "./config.js";

test("conversation calls are opt-in with an explicit executable host binary", async () => {
  const home = await createTempDir("paseo-call-config-");
  expect(loadConfig(home, { env: {} }).conversationCallCodexBinary).toBeUndefined();
  expect(
    loadConfig(home, { env: { PASEO_CONVERSATION_CALLS_CODEX_BINARY: process.execPath } })
      .conversationCallCodexBinary,
  ).toBe(process.execPath);
  expect(() =>
    loadConfig(home, { env: { PASEO_CONVERSATION_CALLS_CODEX_BINARY: "/nonexistent/codex" } }),
  ).toThrow("executable");
});
