import { spawn } from "node:child_process";
import pino from "pino";
import { CodexAppServerClient } from "../agent/providers/codex/app-server-transport.js";
import { CodexConversationCall } from "./conversation-call-provider.js";
import { ConversationCalls, type CallProviderOptions } from "./conversation-call.js";
import { resolveCallAgent } from "./conversation-call-agent.js";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { AgentMessageDelivery } from "../agent/agent-messages/index.js";
import type { SessionAuthorization } from "../authorization/index.js";
import type { SessionDelivery } from "./owned-subscriptions/index.js";
import type { ProviderSnapshotManager } from "../agent/provider-snapshot-manager.js";
import { resolveStructuredGenerationProviders } from "../agent/structured-generation-providers.js";
import { PiCliRuntime } from "../agent/providers/pi/cli-runtime.js";
import { BRIEFING_MODEL, createPiBriefingGenerator } from "./conversation-call-briefing-model.js";

interface SessionCallsOptions {
  binary: string | undefined;
  delivery: SessionDelivery;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  agentMessages: Pick<AgentMessageDelivery, "sendDirect">;
  authorization: SessionAuthorization;
  providerSnapshotManager: Pick<ProviderSnapshotManager, "listProviders">;
  logger: pino.Logger;
}

export function createSessionCalls(options: SessionCallsOptions): ConversationCalls | null {
  const binary = options.binary;
  if (!binary) return null;
  return new ConversationCalls({
    delivery: options.delivery,
    resolveAgent: (agentId) =>
      resolveCallAgent({
        agentId,
        agentManager: options.agentManager,
        agentStorage: options.agentStorage,
        agentMessages: options.agentMessages,
        logger: options.logger,
        allows: () =>
          options.authorization.allowsPermission("workspace.write") &&
          options.authorization.allowsPermission("workspace.read"),
      }),
    createProvider: (call) =>
      createCallProvider(binary, {
        ...call,
        briefing: createPiBriefingGenerator({
          // Provider frames may contain conversation text: never log this RPC transport.
          runtime: new PiCliRuntime({ logger: pino({ level: "silent" }) }),
          logger: options.logger,
          resolveProviders: () =>
            resolveStructuredGenerationProviders({
              cwd: call.agent.cwd,
              providerSnapshotManager: options.providerSnapshotManager,
              daemonConfig: { metadataGeneration: { providers: [BRIEFING_MODEL] } },
            }),
        }),
      }),
  });
}

export function createCallProvider(binary: string, options: CallProviderOptions) {
  const env = { ...process.env };
  delete env.PASEO_AGENT_ID;
  delete env.PASEO_AGENT_CWD;
  delete env.PI_SESSION_FILE;
  delete env.PI_SESSION_ID;
  const child = spawn(
    binary,
    [
      "app-server",
      "--enable",
      "realtime_conversation",
      "--disable",
      "shell_tool",
      "--disable",
      "unified_exec",
      "--disable",
      "shell_snapshot",
      "-c",
      "mcp_servers={}",
      "-c",
      'web_search="disabled"',
      "-c",
      "analytics.enabled=false",
    ],
    { cwd: options.agent.cwd, env, stdio: "pipe" },
  );
  // App-server traces can contain conversation content. This call does not log provider frames.
  const rpc = new CodexAppServerClient(child, pino({ level: "silent" }));
  return new CodexConversationCall(rpc, options);
}
