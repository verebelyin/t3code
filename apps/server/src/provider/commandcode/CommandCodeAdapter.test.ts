import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { withCommandCodeTurnGuards } from "./CommandCodeAdapter.ts";
import {
  COMMAND_CODE_LOOP_THRESHOLD,
  COMMAND_CODE_PLAN_MODE_HINT,
} from "./CommandCodeLoopGuard.ts";

type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
type SessionUpdateHandler = Parameters<Runtime["handleSessionUpdate"]>[0];

const text = (value: string) => ({ type: "text", text: value }) as const;

/** Command Code names the call first, then completes it in an update that omits the name. */
const repeatedToolCall = (index: number): ReadonlyArray<EffectAcpSchema.SessionNotification> => [
  {
    sessionId: "session",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: `tool-${index}`,
      kind: "execute",
      title: "shell_command",
      status: "pending",
      rawInput: { command: "true" },
    },
  },
  {
    sessionId: "session",
    update: { sessionUpdate: "tool_call_update", toolCallId: `tool-${index}`, status: "completed" },
  },
];

/** A runtime whose prompt delivers `updates` to the registered handlers. */
function makeFakeRuntime(modeId: string) {
  const sent: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>> = [];
  const state = {
    cancels: 0,
    updates: [] as ReadonlyArray<EffectAcpSchema.SessionNotification>,
  };
  const handlers: Array<SessionUpdateHandler> = [];
  const prompt: Runtime["prompt"] = (payload) =>
    Effect.suspend(() => {
      sent.push(payload.prompt);
      return Effect.forEach(state.updates, (update) =>
        Effect.forEach(handlers, (handler) => handler(update)),
      );
    }).pipe(Effect.as({ stopReason: "end_turn" as const }));
  const runtime = {
    cancel: Effect.sync(() => {
      state.cancels++;
    }),
    getEvents: () => Stream.empty,
    handleSessionUpdate: (handler: SessionUpdateHandler) =>
      Effect.sync(() => {
        handlers.push(handler);
      }),
    getModeState: Effect.succeed({ currentModeId: modeId, availableModes: [] }),
    prompt,
  };
  return { runtime, sent, state };
}

describe("withCommandCodeTurnGuards", () => {
  it.effect("fails a turn that repeats one tool call, then resets for the next turn", () =>
    Effect.gen(function* () {
      const fake = makeFakeRuntime("default");
      const guarded = yield* withCommandCodeTurnGuards(fake.runtime, {});
      fake.state.updates = Array.from({ length: COMMAND_CODE_LOOP_THRESHOLD }, (_, index) =>
        repeatedToolCall(index),
      ).flat();

      const looped = yield* Effect.exit(guarded.prompt({ prompt: [text("go")] }));
      expect(Exit.isFailure(looped)).toBe(true);
      expect(String(Exit.isFailure(looped) ? looped.cause : "")).toContain(
        "repeated the same tool call",
      );
      yield* Effect.yieldNow;
      expect(fake.state.cancels).toBe(1);

      fake.state.updates = repeatedToolCall(100);
      const next = yield* guarded.prompt({ prompt: [text("again")] });
      expect(next.stopReason).toBe("end_turn");
    }),
  );

  it.effect("steers away from native plan tools only outside plan mode", () =>
    Effect.gen(function* () {
      const build = makeFakeRuntime("default");
      yield* (yield* withCommandCodeTurnGuards(build.runtime, {})).prompt({
        prompt: [text("hello")],
      });
      expect(build.sent[0]?.at(-1)).toEqual(text(COMMAND_CODE_PLAN_MODE_HINT));

      const plan = makeFakeRuntime("plan");
      yield* (yield* withCommandCodeTurnGuards(plan.runtime, {})).prompt({
        prompt: [text("hello")],
      });
      expect(plan.sent[0]).toEqual([text("hello")]);
    }),
  );

  it.effect("sends a slash command with its attachments and without the plan hint", () =>
    Effect.gen(function* () {
      const fake = makeFakeRuntime("default");
      const image = { type: "image", data: "aGk=", mimeType: "image/png" } as const;
      yield* (yield* withCommandCodeTurnGuards(fake.runtime, {})).prompt({
        prompt: [text("/review"), image],
      });
      expect(fake.sent[0]).toEqual([text("/review"), image]);
    }),
  );
});
