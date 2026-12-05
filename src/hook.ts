import { pathToFileURL } from "node:url";
import { discoverInstances, fetchSelection, matchProjectForWorkspace } from "./client.js";
import { computeSelectionHash, formatSystemContext } from "./formatter.js";
import {
  readConversationSnapshot,
  readWorkspaceBinding,
  sha256Short,
  writeConversationSnapshot,
} from "./protocol.js";

export interface PreInvocationInput {
  conversationId?: string;
  workspacePaths?: string[];
  cwd?: string;
  lastUserInput?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  hookEventName?: string;
}

export interface HookOutput {
  injectSteps?: Array<{
    systemMessage: {
      systemMessage: string;
    };
  }>;
}

function buildTurnKey(input: PreInvocationInput): string {
  const steps = typeof input.initialNumSteps === "number" ? input.initialNumSteps : -1;
  const promptHash = sha256Short(input.lastUserInput ?? "");
  return `${steps}:${promptHash}`;
}

export async function handlePreInvocation(input: PreInvocationInput): Promise<HookOutput> {
  const workspacePath = input.workspacePaths?.[0] || input.cwd;
  if (!workspacePath) {
    return {};
  }

  const conversationId = input.conversationId?.trim();
  const snapshot = conversationId ? readConversationSnapshot(conversationId) : null;
  const turnKey = buildTurnKey(input);
  const currentSteps = typeof input.initialNumSteps === "number" ? input.initialNumSteps : 0;

  // Skip repeated model calls inside the same user turn's tool-calling loop.
  if (snapshot && snapshot.lastTurnKey === turnKey) {
    return {};
  }

  const binding = readWorkspaceBinding(workspacePath);
  if (binding?.mode === "disconnected") {
    return {};
  }

  const instances = await discoverInstances(800);
  if (instances.length === 0) {
    return {};
  }

  const match = matchProjectForWorkspace(instances, workspacePath, binding);
  if (match.status !== "connected") {
    return {};
  }

  const selectionResp = await fetchSelection(match.instance, match.project.basePath, 800);
  if (!selectionResp) {
    return {};
  }

  const stateHash = computeSelectionHash(selectionResp);
  const compacted = snapshot !== null && currentSteps < snapshot.lastInitialNumSteps;
  const hasActiveEditor = selectionResp.activeEditor !== null;

  if (!hasActiveEditor) {
    const previouslyHadEditor = snapshot?.hadActiveEditor === true;
    if (conversationId) {
      writeConversationSnapshot(conversationId, {
        lastTurnKey: turnKey,
        lastStateHash: stateHash,
        lastInitialNumSteps: currentSteps,
        hadActiveEditor: false,
        updatedAt: new Date().toISOString(),
      });
    }
    if (!previouslyHadEditor) {
      return {};
    }
    // Inform model once that the previously injected editor selection is no longer active.
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: formatSystemContext(match.instance, selectionResp),
          },
        },
      ],
    };
  }

  const changed = !snapshot || snapshot.lastStateHash !== stateHash || compacted;
  if (conversationId) {
    writeConversationSnapshot(conversationId, {
      lastTurnKey: turnKey,
      lastStateHash: stateHash,
      lastInitialNumSteps: currentSteps,
      hadActiveEditor: true,
      updatedAt: new Date().toISOString(),
    });
  }

  if (!changed) {
    return {};
  }

  const systemMessageText = formatSystemContext(match.instance, selectionResp);

  // Omit systemMessage.metadata because AGY CLI 1.5.x panics in ScrubInternalFields
  // when reflecting over map<string, string> metadata entries.
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: systemMessageText,
        },
      },
    ],
  };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write("{}\n");
      return;
    }
    const input = JSON.parse(raw) as PreInvocationInput;
    const output = await handlePreInvocation(input);
    process.stdout.write(JSON.stringify(output) + "\n");
  } catch {
    // Fail open: never break or stall an AGY CLI turn.
    process.stdout.write("{}\n");
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  void main();
}
