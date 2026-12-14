# Fork touchpoints

This fork adds the Command Code provider, an always-on 5h / 7d meter in the
composer, and subagent model, effort, and token labels on top of upstream
`pingdotgg/t3code`. To keep `git merge origin/main` cheap, fork code follows
two rules:

1. **Fork logic lives in its own files.** Upstream files carry only the hook-in
   lines (an import, a prop, a `<Component />`). Extract before growing an
   inline block past a screenful.
2. **Fork tests live in their own files**, named by feature next to the
   upstream test they extend. Never append cases to an upstream test file;
   upstream appends there too and both sides conflict.

Fork-only fields in shared objects (settings schemas, search items) sit in a
commented block at the tail of the object. Before adding fork code, check
whether upstream now ships an equivalent; reuse its helpers rather than copying
an upstream component body into a fork file.

## Fork-only files

- Command Code: `apps/server/src/provider/commandcode/`,
  `packages/contracts/src/commandcode.ts`, and
  `packages/client-runtime/src/commandCodeClient.ts` (label and icon as data).
  It is not in the ACP registry, and the registry route would lose its
  permission mapping, question extraction, loop guard, auth, and usage reader.
  `CommandCodeUsage.ts` reads native sessions (`~/.commandcode/projects`); its
  `inputTokens` is the AI SDK total, so cache reads and writes are subtracted.
- `apps/web/src/components/chat/ComposerContextMeter.tsx` — the context window
  as a ring beside the chip. Upstream deleted its composer meter and the
  `contextWindowMeterEnabled` setting in #33131 and shows context only in
  thread details; here the ring is always on.
- `apps/web/src/components/chat/RateLimitMeter.tsx`, `apps/web/src/lib/rateLimits.ts`
  — the composer chip. It reads the instance's `usageLimits` with upstream's
  `@t3tools/shared/usageLimits` and `usageLimitsCopy` helpers; upstream's thread details "Usage
  limits" item carries the full breakdown.
- Subagent model, effort, and tokens: `packages/contracts/src/subagentTokenUsage.ts`
  (the wire schema; upstream's `SubagentUsage` is a client-only interface),
  `apps/server/src/orchestration-v2/subagentTokenUsage.ts` (delegated roll-up and
  Claude task usage), `apps/web/src/components/chat/subagentModelTraits.ts` and
  `SubagentModelTraitsLabel.tsx`. An unset effort reads as the model's default,
  as upstream's model-switch markers do.

- Bitbucket without a credential: `packages/source-control-bitbucket/src/server/bitbucketAnonymous.ts`.
  Upstream reports an anonymous read of a private repository as not found, then
  as a rate limit once the anonymous quota is spent, and never asks for
  credentials.

- Settings → Skills, ported from upstream PR #17691 (skill installs through the
  bundled `skills` CLI, the skill manager and file viewer): server
  `skills/` and `cli/skillsCli.ts`, `contracts/src/skills.ts`,
  `provider-core/src/server/AgentSkillFolders.ts` (Command Code added), and web
  `SkillsSettingsPanel.tsx`, `skillsSettings.logic.ts`, `Skill*.tsx`,
  `AddSkillsDialog.tsx`, `TruncatedText.tsx`, `useEscapeToList.ts`,
  `hooks/useAfterDelay.ts`, `routes/_chat.settings.skills.tsx`. The PR's Tools,
  MCP and preset half was left out: upstream shipped its own. Once #17691 or an
  equivalent lands upstream, delete these files and their hook-ins.

## Upstream files with hook-ins

Expect these to conflict first; resolve by keeping upstream and re-adding the
hook-in. Fork copy in linted client code (`no-untranslated-copy`) carries a
reasoned disable comment instead of an entry in upstream's proper-noun list.

- Command Code: `builtInDrivers.ts` (driver and `BUILT_IN_USAGE_DRIVERS`),
  `ProviderRegistry.ts`, `contracts/src/model.ts`, `contracts/src/index.ts`,
  `"commandcode"` in `UsageProviderKind` (`contracts/src/usage.ts`),
  `client-runtime/src/providerClients.ts`, `KNOWN_DRIVERS` in
  `policy/managedProviders.ts`, `settingsSearch.ts`, the exhaustive
  web, mobile and mobile-nitro `usageProviders.ts` tables (and nitro's `usageColors.ts`), and the provider lists in
  `docs/user/install.md` and `permission-modes.md`.
- `ChatComposer.tsx` passes the instance's `usageLimits` to
  `ComposerFooterPrimaryActions`, which renders `<RateLimitMeter />`
  (`ComposerFooterControls.tsx`). `ChatView.tsx` passes `activeContextWindow`
  down the same path to `<ComposerContextMeter />`.
- Telemetry is opt-in: `enabledByDefault` in `AnalyticsService.ts` and the
  `T3CODE_TELEMETRY_ENABLED` fallback in `isRelayTracingEnabled`
  (`shared/src/otelEnvironment.ts`) are `false` where upstream uses
  `!isCiEnvironment(...)`. `// Fork:` tests in `otelEnvironment.test.ts` and
  desktop `ipc/methods/window.test.ts`, server
  `cloud/relayTracing.test.ts`; `docs/user/telemetry.md` and `faq.md`.
- Defaults in `contracts/src/settings.ts`: `chatWidth` is `"wide"`,
  `sidebarWorkingShelfEnabled` is `false`, `inAppNotificationsEnabled` is
  `true`, `compactIdleThreads` is `true` (idle compaction "beforeCacheExpires"),
  and `defaultModelSelection` is Claude Opus 5.5 at high effort. The "(default)"
  label in `AppearanceSettingsPanel.tsx` and the Working section paragraph in
  `docs/user/thread-sidebar.md` follow them. Mobile keeps its own preference.
  Upstream assumes a null default model: `serverSettings.ts` lists it in
  `ATOMIC_SETTINGS_KEYS` and replaces it whole in `makeTest`, and
  `listManageableSettings` (`policy/managedSettings.ts`) keeps nullable settings
  whole. Upstream tests that read these defaults compare against
  `DEFAULT_SERVER_SETTINGS`, or carry a `// Fork:` line.
- Jira (upstream's tracker since #38003): `JiraApi.ts` routes service-account
  emails through Atlassian's API gateway (`isServiceAccount`, `cloudIdOf`).
  `client-runtime/src/issueLinks.ts` also parses Jira chat links through the
  fork file `issue-tracker-jira/src/shared/issueUrl.ts`, a client-safe copy of
  upstream's `parseJiraIssueUrl`.
- `orchestrationV2.ts` — `usage` on `OrchestrationV2Subagent`.
- `Orchestrator.ts` — `modelSelection` on app-owned tasks and the usage roll-up
  in `finalizeAppOwnedSubagentTask`, which reads the child run's attempts and
  provider turns itself (upstream's `DelegatedChildControls` omits them); `ClaudeAdapterV2.ts` — `usage` on
  `updateClaudeSubagentNode`.
- `BitbucketApi.ts` — `anonymous` on the two response errors, set in
  `responseError`, and no host pause for an anonymous 429 in `throttled`;
  `BitbucketPullRequestProvider.ts` — the first line of `bitbucketProviderFailure`,
  exported for its fork test.
- `ThreadTerminalDrawer.tsx` — the single-terminal action buttons sit in a row
  above the terminal; upstream floats them over its top-right corner.
- `SubagentTooltipContent.tsx` (`<SubagentTokenUsageLine />`), `V2LifecycleRow.tsx`
  (model and effort label on each row), `ThreadRelationshipsControl.tsx`
  (Lineage token slot). Upstream removed the subagent group header, so the
  fork's group model summary went with it.
- Settings → Skills (temporary, see above): `contracts/src/rpc.ts`, `index.ts`
  and `clientRpcPermissions.ts`; server `ws.ts`, `server.ts`, `binMain.ts`,
  `binCli.ts`, `auth/RpcAuthorization.ts`, `observability/RpcInstrumentation.ts`,
  the `skills` dependency in `apps/server/package.json`, and a `SkillLibrary`
  mock in `ws.test.ts` and `wireTransferBenchmark.integration.test.ts`;
  `client-runtime/src/state/server.ts` (skill atoms) and `providerSkills.ts`
  plus web `useProviderWorkspaceSnapshotRefresh.ts` (two exports);
  `settingsSearch.ts` and `SettingsSidebarNav.tsx` (the page entry); the first
  paragraph of Skills in `docs/user/tools.md`.
