import type { AgentSessionConfig } from "@getpaseo/protocol/agent-types";
import type { AgentSnapshotPayload, CreateAgentRequestMessage } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { prepareImageAttachmentsForSend } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
import type { VoiceDraftSession } from "@/voice/voice-runtime";

export function createWorkspaceDraftVoiceSession<TAgent extends { id: string }>(input: {
  client: {
    createAgent(request: { config: AgentSessionConfig; workspaceId: string }): Promise<TAgent>;
    deleteAgent(agentId: string): Promise<void>;
  };
  config: AgentSessionConfig;
  workspaceId: string;
  onCreated(agent: TAgent): void;
}): VoiceDraftSession {
  let agent: TAgent | null = null;
  return {
    async createAgent() {
      agent = await input.client.createAgent({
        config: input.config,
        workspaceId: input.workspaceId,
      });
      return agent.id;
    },
    onCommit() {
      if (agent) input.onCreated(agent);
    },
    discardAgent: (agentId) => input.client.deleteAgent(agentId),
  };
}
