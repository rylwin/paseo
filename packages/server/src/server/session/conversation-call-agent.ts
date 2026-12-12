import type { Logger } from "pino";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { AgentMessageDelivery } from "../agent/agent-messages/index.js";
import { sendPromptToAgent } from "../agent/agent-prompt.js";
import type { CallAgent } from "./conversation-call.js";
import { conversationHistory } from "./conversation-call-history.js";

interface Dependencies {
  agentId: string;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  agentMessages: Pick<AgentMessageDelivery, "sendDirect">;
  allows(): boolean;
  logger: Logger;
}

export async function resolveCallAgent(dependencies: Dependencies): Promise<CallAgent> {
  if (!dependencies.allows()) throw new Error("Call requires workspace authority");
  const { agentId, agentManager, agentStorage } = dependencies;
  const agent = agentManager.getAgent(agentId);
  const record = await agentStorage.get(agentId);
  const eligible =
    agent &&
    agent.provider === "pi" &&
    agent.lifecycle !== "closed" &&
    agent.lifecycle !== "initializing" &&
    !agent.internal &&
    !agent.owner &&
    record &&
    !record.archivedAt;
  if (!eligible || !agent) throw new Error("Target is not an eligible live Pi agent");
  return {
    title: agent.config.title ?? agentId,
    cwd: agent.cwd,
    subscribe(onChange) {
      // Subscribe to this fixed target only. History revalidates authority before any delivery.
      // Running text chunks are not individual completion notifications.
      return agentManager.subscribe(
        (event) => {
          if (
            event.type === "timeline_retirement" ||
            (event.type === "agent_state" && event.agent.lifecycle !== "running") ||
            (event.type === "agent_stream" &&
              event.event.type === "timeline" &&
              event.event.item.type === "assistant_message" &&
              !agentManager.hasInFlightRun(agentId))
          ) {
            onChange();
          }
        },
        { agentId, replayState: false },
      );
    },
    async request(instruction, signal) {
      signal.throwIfAborted();
      await resolveCallAgent(dependencies);
      signal.throwIfAborted();
      const before = await agentManager.getTimelineRows(agentId);
      const lastSeq = before.at(-1)?.seq ?? 0;
      signal.throwIfAborted();
      if (agentManager.hasInFlightRun(agentId)) {
        const steered = await agentManager.steerAgentRun(agentId, instruction);
        if (steered.status !== "accepted")
          throw new Error(
            "Pi cannot accept steering right now; task was not resent or interrupted",
          );
      } else {
        await sendPromptToAgent({
          agentManager,
          agentStorage,
          agentMessages: dependencies.agentMessages,
          agentId,
          prompt: instruction,
          activeTurnBehavior: "steer",
          clearPendingPermissions: false,
          unarchive: false,
          logger: dependencies.logger,
        });
      }
      // Abort stops observation only. Never pass the call's signal into Pi's provider turn.
      const observation = AbortSignal.any([signal, AbortSignal.timeout(90000)]);
      const result = await agentManager.waitForAgentEvent(agentId, { signal: observation });
      if (result.permission)
        return "Pi is waiting for permissions. Resolve them in Paseo; do not resend the task.";
      if (result.status !== "idle")
        throw new Error("Pi did not complete successfully; ask for status");
      const rows = await agentManager.getTimelineRows(agentId);
      await resolveCallAgent(dependencies);
      signal.throwIfAborted();
      const fresh = rows.filter(
        (row) => row.seq > lastSeq && row.item.type === "assistant_message",
      );
      const text = fresh
        .map((row) => (row.item.type === "assistant_message" ? row.item.text : ""))
        .join("");
      if (!text) throw new Error("No fresh Pi answer is available; ask for status");
      return `Pi replied: ${text}`.slice(0, 12000);
    },
    async history(input, signal) {
      signal.throwIfAborted();
      await resolveCallAgent(dependencies);
      signal.throwIfAborted();
      const before = await agentManager.getLoadedTimelineHead(agentId);
      if (!before) throw new Error("Pi timeline is unavailable");
      const rows = await agentManager.getTimelineRows(agentId);
      const after = await agentManager.getLoadedTimelineHead(agentId);
      await resolveCallAgent(dependencies);
      signal.throwIfAborted();
      if (
        !after ||
        after.epoch !== before.epoch ||
        after.retirementCount !== before.retirementCount ||
        after.activeSegmentStartSeq !== before.activeSegmentStartSeq
      ) {
        throw new Error("Pi timeline changed during read");
      }
      // SQLite keeps the epoch across rewinds; a cursor still must not cross a retirement.
      const epoch = JSON.stringify([
        before.epoch,
        before.retirementCount,
        before.activeSegmentStartSeq,
      ]);
      return { ...conversationHistory(rows, input), epoch };
    },
    async status(signal) {
      signal.throwIfAborted();
      await resolveCallAgent(dependencies);
      signal.throwIfAborted();
      const current = agentManager.getAgent(agentId);
      if (!current) throw new Error("Pi is no longer live");
      const answer = await agentManager.getLastAssistantMessage(agentId);
      await resolveCallAgent(dependencies);
      signal.throwIfAborted();
      return `Pi status: ${current.lifecycle}. Pending permissions: ${current.pendingPermissions.size}. Latest assistant reply: ${answer ?? "No reply yet"}`.slice(
        0,
        12000,
      );
    },
  };
}
