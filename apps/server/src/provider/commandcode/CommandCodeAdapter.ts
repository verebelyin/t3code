import {
  COMMAND_CODE_DRIVER_KIND,
  ProviderDriverKind,
  type CommandCodeSettings,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { ChildProcessSpawner } from "effect/process";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { makeAcpAdapter, type AcpAdapterFlavor } from "@t3tools/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  mergeToolCallState,
  parseSessionUpdateEvent,
  type AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";
import { CommandCodeProviderCapabilities } from "./CommandCodeCapabilities.ts";
import { commandCodePermissionMode, makeCommandCodeAcpRuntime } from "./CommandCodeAcpSupport.ts";
import { COMMAND_CODE_PLAN_MODE_HINT, makeCommandCodeLoopGuard } from "./CommandCodeLoopGuard.ts";
import {
  commandCodeApprovalOptions,
  extractCommandCodeUserInputQuestion,
  makeCommandCodeUserInputResponse,
  normalizeCommandCodeToolCall,
} from "./CommandCodeProtocol.ts";

const COMMAND_CODE_PROVIDER = ProviderDriverKind.make(COMMAND_CODE_DRIVER_KIND);

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
type GuardedRuntime = Pick<
  Runtime,
  "cancel" | "getEvents" | "getModeState" | "handleSessionUpdate" | "prompt"
>;

/**
 * Adds Command Code's per-session turn behavior to a runtime: slash-command
 * catalogs scoped to the session's workspace, a plan-mode steer outside plan
 * mode, and a loop guard that fails a turn stuck repeating one tool call.
 */
export const withCommandCodeTurnGuards = Effect.fnUntraced(function* <R extends GuardedRuntime>(
  runtime: R,
  input: {
    readonly onAvailableCommands?: (
      commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
    ) => Effect.Effect<void>;
  },
) {
  const scope = yield* Effect.scope;
  const loopGuard = makeCommandCodeLoopGuard();
  let loopAbort: string | undefined;
  const toolCalls = new Map<string, AcpToolCallState>();
  const observeCommands = (event: AcpSessionRuntime.AcpSessionRuntimeEvent) =>
    event._tag === "AvailableCommandsUpdated"
      ? (input.onAvailableCommands?.(event.availableCommands) ?? Effect.void)
      : Effect.void;
  yield* runtime.handleSessionUpdate(
    Effect.fn("observeToolCalls")(function* (notification) {
      for (const event of parseSessionUpdateEvent(notification).events) {
        if (event._tag !== "ToolCallUpdated" || loopAbort !== undefined) continue;
        // An update carries only what changed; the guard compares whole calls.
        const toolCall = mergeToolCallState(
          toolCalls.get(event.toolCall.toolCallId),
          event.toolCall,
        );
        toolCalls.set(toolCall.toolCallId, toolCall);
        const reason = loopGuard.observe(normalizeCommandCodeToolCall(toolCall));
        if (reason === undefined) continue;
        loopAbort = reason;
        // Cancelling waits for the prompt, which is still delivering this update.
        yield* Effect.ignore(runtime.cancel).pipe(Effect.forkIn(scope));
      }
    }),
  );
  const prompt: Runtime["prompt"] = Effect.fn("prompt")(function* (payload, options) {
    loopGuard.reset();
    toolCalls.clear();
    loopAbort = undefined;
    const [first] = payload.prompt;
    const slashCommand = first?.type === "text" && first.text.trimStart().startsWith("/");
    const modeState = yield* runtime.getModeState;
    // Command Code reads a slash command only when it leads the prompt; the
    // shared ACP adapter already omits its instruction block for those turns.
    const blocks =
      slashCommand || modeState?.currentModeId === "plan"
        ? payload.prompt
        : [...payload.prompt, { type: "text" as const, text: COMMAND_CODE_PLAN_MODE_HINT }];
    const result = yield* runtime.prompt({ ...payload, prompt: blocks }, options);
    if (loopAbort !== undefined) {
      return yield* EffectAcpErrors.AcpRequestError.internalError(loopAbort);
    }
    return result;
  });
  return {
    ...runtime,
    getEvents: () => runtime.getEvents().pipe(Stream.tap(observeCommands)),
    prompt,
  };
});

export interface CommandCodeAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: CommandCodeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly secureRandom: SecureRandom.SecureRandom["Service"];
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapter>[0]["continuationRequests"];
  readonly onAvailableCommands?: (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
    cwd: string,
  ) => Effect.Effect<void>;
  readonly onConfigOptionsUpdated?: (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    modelState: EffectAcpSchema.SessionModelState | null | undefined,
  ) => Effect.Effect<void>;
}

function makeCommandCodeAcpAdapterFlavor(options: CommandCodeAdapterOptions): AcpAdapterFlavor {
  return {
    driver: COMMAND_CODE_PROVIDER,
    runtimeHarness: "CommandCode",
    capabilities: CommandCodeProviderCapabilities,
    // The CLI accepts image blocks; the old adapter always sent them.
    supportsImagePrompts: true,
    makeRuntime: ({ runtimePolicy: _runtimePolicy, processEnvironment, ...input }) =>
      makeCommandCodeAcpRuntime({
        ...input,
        settings: options.settings,
        environment: { ...options.environment, ...processEnvironment },
        childProcessSpawner: options.childProcessSpawner,
      }).pipe(
        Effect.flatMap((runtime) =>
          withCommandCodeTurnGuards(runtime, {
            onAvailableCommands: (commands) =>
              options.onAvailableCommands?.(commands, input.cwd) ?? Effect.void,
          }),
        ),
        Effect.provideService(SecureRandom.SecureRandom, options.secureRandom),
      ),
    sessionModeForPolicy: (policy) => commandCodePermissionMode(policy.runtimeMode),
    onSessionConfigurationUpdate: (configOptions, _modeState, modelState) =>
      options.onConfigOptionsUpdated?.(configOptions, modelState) ?? Effect.void,
    approvalOptions: commandCodeApprovalOptions,
    extractPermissionQuestion: (request) => {
      const question = extractCommandCodeUserInputQuestion(request);
      return question === undefined
        ? undefined
        : { question, respond: (answers) => makeCommandCodeUserInputResponse(request, answers) };
    },
    normalizeToolCall: normalizeCommandCodeToolCall,
    promptFailure: (cause) =>
      makeProviderFailure({
        cause,
        ...(isAcpRequestError(cause)
          ? { message: cause.errorMessage, code: String(cause.code) }
          : {}),
        class: "provider_error",
      }),
  };
}

export function makeCommandCodeAdapter(options: CommandCodeAdapterOptions) {
  return makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeCommandCodeAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
}
