/**
 * Fork: Settings → Skills, ported from an open upstream pull request. Drop it once
 * upstream ships skill installs (see docs/internals/fork-touchpoints.md).
 */
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProjectId,
  type ServerProvider,
  type ServerSettingsPatch,
  type SkillFolderInfo,
  type SkillInstallTarget,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { T, useGT, useMessages, Var } from "gt-react";
import { AlertTriangleIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { useAfterDelay } from "../../hooks/useAfterDelay";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { RefreshIcon } from "../ui/refresh-icon";
import { Skeleton } from "../ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AddSkillsDialog } from "./AddSkillsDialog";
import { SettingsGroup } from "./SettingsGroup";
import { SkillDetail } from "./SkillDetail";
import {
  type SkillEnvironment,
  useCheckoutScans,
  useEnvironmentProviders,
  useEnvironmentSkillFolders,
} from "./SkillEnvironments";
import { SkillListSection, type SkillListRow } from "./SkillList";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  collectSkillRows,
  type FleetSkillRow,
  filterSkillRows,
  groupSkillRows,
  mergeEnvironmentSkillRows,
  SKILL_GROUP_HINTS,
  SKILL_GROUP_LABELS,
  skillAgents,
  skillConflict,
  type SkillGroupKind,
  type SkillRow,
  skillRowDetails,
  skillsDisabledPatch,
  splitRowsBySource,
} from "./skillsSettings.logic";
import { useScopedSettings, useScopedSettingsWriteAllowed } from "./useScopedSettings";

const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];
const EMPTY_FOLDERS: ReadonlyMap<string, SkillFolderInfo> = new Map();
/** A scan that finishes sooner than this shows no placeholder at all. */
const SKELETON_DELAY_MS = 150;

interface ToolsTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId: ProjectId | null;
  readonly cwd: string | null;
}

/**
 * The environments and project checkouts a Tools change writes to. Project
 * scope writes the project's override on each member's environment, so one
 * edit reaches the project everywhere it is checked out.
 */
function useToolsTargets(): ReadonlyArray<ToolsTarget> {
  const { scope, connectedEnvironments } = useSettingsScope();
  const connected = new Map(
    connectedEnvironments.map((environment) => [environment.environmentId, environment]),
  );
  if (scope.kind === "project" || scope.kind === "checkout") {
    return scope.members.flatMap((member) => {
      const environment = connected.get(member.environmentId);
      return environment
        ? [
            {
              environmentId: member.environmentId,
              label: environment.label,
              projectId: member.id,
              cwd: member.workspaceRoot,
            },
          ]
        : [];
    });
  }
  return connectedEnvironments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    projectId: null,
    cwd: null,
  }));
}

type ToolsSettingsSnapshot = NonNullable<
  ReturnType<typeof useSettingsScope>["connectedEnvironments"][number]["serverConfig"]
>["settings"];

/**
 * Write a Tools change to every target: `apply` returns the patch for the environment key or
 * the project's entry. A patch replaces a whole list or entry, so it builds on what this page
 * last wrote, not the last push: a second click before the first save returns must not undo it.
 */
function usePersistToolsPatch() {
  const targets = useToolsTargets();
  const { connectedEnvironments } = useSettingsScope();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "update tools",
  });
  const written = useRef(
    new Map<
      string,
      { readonly base: ToolsSettingsSnapshot; readonly next: ToolsSettingsSnapshot }
    >(),
  );
  return (
    apply: (input: {
      readonly settings: ToolsSettingsSnapshot;
      readonly projectId: ProjectId | null;
    }) => ServerSettingsPatch | null,
  ) => {
    for (const target of targets) {
      const pushed = connectedEnvironments.find(
        (environment) => environment.environmentId === target.environmentId,
      )?.serverConfig?.settings;
      if (!pushed) continue;
      const pending = written.current.get(target.environmentId);
      // Once the server pushes newer settings, they are the base again.
      const settings = pending !== undefined && pending.base === pushed ? pending.next : pushed;
      const patch = apply({ settings, projectId: target.projectId });
      if (patch === null) continue;
      written.current.set(target.environmentId, {
        base: pushed,
        next: applyServerSettingsPatch(settings, patch),
      });
      void updateSettings({ environmentId: target.environmentId, input: { patch } });
    }
  };
}

/** Settings → Skills: what each agent loads, and installs from a source. */
export function SkillsSettingsPanel({
  skill,
  onOpenSkill,
}: {
  /** The skill whose page is open in place of the list. */
  readonly skill?: string;
  readonly onOpenSkill: (name: string | null) => void;
}) {
  return (
    <SettingsPageContainer>
      <SkillsPanel tabs={null} openName={skill ?? null} onOpen={onOpenSkill} />
    </SettingsPageContainer>
  );
}

// ── Skills ───────────────────────────────────────────────────────────

function SkillsPanel({
  tabs,
  openName,
  onOpen,
}: {
  tabs: ReactNode;
  openName: string | null;
  onOpen: (name: string | null) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const { scope, target, connectedEnvironments } = useSettingsScope();
  const environmentId = target?.environmentId ?? null;
  const targets = useToolsTargets();
  const cwd = targets.find((candidate) => candidate.environmentId === environmentId)?.cwd ?? null;
  // Every environment the scope covers, the representative one first: rows
  // show its copy of a skill when it has one.
  const environments: ReadonlyArray<SkillEnvironment> = [
    ...targets.filter((candidate) => candidate.environmentId === environmentId),
    ...targets.filter((candidate) => candidate.environmentId !== environmentId),
  ].flatMap((candidate) => {
    const connected = connectedEnvironments.find(
      (environment) => environment.environmentId === candidate.environmentId,
    );
    return connected === undefined
      ? []
      : [
          {
            environmentId: candidate.environmentId,
            label: connected.label,
            serverConfig: connected.serverConfig,
            cwd: candidate.cwd,
          },
        ];
  });
  const fleet = environments.length > 1;
  const environmentProviders = useEnvironmentProviders(environments);
  const providers =
    environmentProviders.find((entry) => entry.environmentId === environmentId)?.providers ??
    EMPTY_PROVIDERS;
  const disabledSkills = useScopedSettings((settings) => settings.disabledSkills);
  const canWrite = useScopedSettingsWriteAllowed();
  const persist = usePersistToolsPatch();
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [query, setQuery] = useState("");
  const [onlyAttention, setOnlyAttention] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const refreshing = useCheckoutScans(environments, environmentProviders) || rescanning;
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  // Installs go to the checkout shown, or to the environment's home folders.
  const installTarget: SkillInstallTarget | null =
    environmentId === null
      ? null
      : isProjectScope
        ? cwd === null
          ? null
          : { kind: "project", cwd }
        : { kind: "environment" };
  const canInstall = useAtomValue(serverEnvironment.installSkills.permissionAtom(environmentId));
  const installers = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const exportSkill = useAtomCommand(serverEnvironment.exportSkill, { reportFailure: false });
  const importSkill = useAtomCommand(serverEnvironment.importSkill, { reportFailure: false });
  const [syncing, setSyncing] = useState<ReadonlySet<string>>(new Set());
  const updateSkill = useAtomCommand(serverEnvironment.updateSkill, { reportFailure: false });
  const removeSkill = useAtomCommand(serverEnvironment.removeSkill, { reportFailure: false });
  const [adding, setAdding] = useState(false);
  const [removingSkill, setRemovingSkill] = useState<{
    readonly name: string;
    /** Each environment's copy to remove. */
    readonly inputs: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly name: string;
      readonly target: SkillInstallTarget;
    }>;
    /** The `skills` CLI installed the shown copy, so its lock entry goes too. */
    readonly installed: boolean;
  } | null>(null);
  const [skillActionError, setSkillActionError] = useState<string | null>(null);
  const inspected = useEnvironmentSkillFolders(environments);
  const foldersOf = (id: EnvironmentId) => inspected.folders.get(id) ?? EMPTY_FOLDERS;
  const scopeLabel = isProjectScope
    ? scope.kind === "project" || scope.kind === "checkout"
      ? scope.group.displayName
      : ""
    : scope.kind === "environment"
      ? scope.label
      : gt`this environment`;

  // Rescans every environment in scope, or with `fresh` false fetches each
  // checkout's current scan.
  const refresh = async (fresh: boolean) => {
    if (environments.length === 0) return;
    setRescanning(true);
    await Promise.all(
      environments.map(async ({ environmentId: id, cwd: checkout }) => {
        const enabled = (
          environmentProviders.find((entry) => entry.environmentId === id)?.providers ??
          EMPTY_PROVIDERS
        ).filter((provider) => provider.enabled);
        const scan = (provider: ServerProvider, freshScan: boolean) =>
          refreshProviders({
            environmentId: id,
            input: {
              instanceId: provider.instanceId,
              ...(checkout === null ? {} : { cwd: checkout }),
              ...(freshScan ? { fresh: true } : {}),
            },
          });
        if (checkout === null || !fresh) {
          await Promise.all(enabled.map((provider) => scan(provider, fresh)));
          return;
        }
        // A fresh scan of a folder drops every other agent's scan of it.
        const [first, ...rest] = enabled;
        if (first !== undefined) await scan(first, true);
        await Promise.all(rest.map((provider) => scan(provider, false)));
      }),
    );
    setRescanning(false);
    inspected.refresh();
  };

  // The server rescans a changed checkout, but sends its skills only when asked.
  const afterSkillChange = () => {
    if (environments.some((environment) => environment.cwd !== null)) void refresh(false);
    else inspected.refresh();
  };

  /** A skill's level on one environment: where it lives there, to update or remove it. */
  type SkillAction = {
    readonly environmentId: EnvironmentId;
    readonly name: string;
    readonly target: SkillInstallTarget;
  };

  const runSkillAction = async (
    action: "update" | "remove",
    inputs: ReadonlyArray<SkillAction>,
  ) => {
    setSkillActionError(null);
    const failures = await Promise.all(
      inputs.map(async ({ environmentId: id, ...input }) => {
        const label = environmentLabel(id);
        if (action === "remove") {
          const result = await removeSkill({ environmentId: id, input });
          return result._tag === "Failure"
            ? `${label}: ${formatEnvironmentQueryError(result.cause, messages)}`
            : null;
        }
        const result = await updateSkill({ environmentId: id, input });
        if (result._tag === "Failure")
          return `${label}: ${formatEnvironmentQueryError(result.cause, messages)}`;
        // The CLI reports a skill it couldn't reinstall as a result, not an error.
        const failed = result.value.outcomes.find((outcome) => outcome.status !== "installed");
        return failed === undefined ? null : `${label}: ${failed.error ?? failed.status}`;
      }),
    );
    afterSkillChange();
    const errors = failures.filter((message) => message !== null).join(" ");
    const name = inputs[0]?.name;
    if (errors.length > 0 && name !== undefined) {
      setSkillActionError(
        action === "update"
          ? gt`Couldn't update ${{ name }}. ${{ errors }}`
          : gt`Couldn't remove ${{ name }}. ${{ errors }}`,
      );
    }
  };

  const environmentLabel = (id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id)?.label ??
    gt({ context: "fallback name for an environment without a label" })`Environment`;

  // Each environment's rows, merged by name: a row shows the first copy found.
  const fleetRows = mergeEnvironmentSkillRows(
    environments.map((environment) => ({
      environmentId: environment.environmentId,
      rows: collectSkillRows(
        environmentProviders.find((entry) => entry.environmentId === environment.environmentId)
          ?.providers ?? EMPTY_PROVIDERS,
        environment.cwd,
      ),
    })),
  );
  const fleetByName = new Map(fleetRows.map((entry) => [entry.row.name, entry]));
  const rows = fleetRows.map((entry) => entry.row);
  // Agents on the environment whose copy a row shows.
  const agentsByEnvironment = new Map(
    environmentProviders.map((entry) => [entry.environmentId, skillAgents(entry.providers)]),
  );
  const agents = skillAgents(providers);
  const fleetOf = (row: SkillRow): FleetSkillRow =>
    fleetByName.get(row.name) ?? {
      row,
      environmentId: environmentId ?? ("" as EnvironmentId),
      on: [],
    };
  const detailsByName = new Map(
    fleetRows.map((entry) => [
      entry.row.name,
      skillRowDetails(entry.row, inspected.folders.get(entry.environmentId) ?? EMPTY_FOLDERS),
    ]),
  );
  const detailsOf = (row: SkillRow) =>
    detailsByName.get(row.name) ?? skillRowDetails(row, foldersOf(fleetOf(row).environmentId));
  const attentionNames = new Set(
    rows
      .filter((row) => {
        const details = detailsByName.get(row.name);
        return details !== undefined && skillConflict(row, details, messages) !== null;
      })
      .map((row) => row.name),
  );
  const visibleRows = filterSkillRows(rows, query).filter(
    (row) => !onlyAttention || attentionNames.has(row.name),
  );
  const groups = groupSkillRows(visibleRows);
  const totals = new Map<SkillGroupKind, number>();
  for (const row of rows) totals.set(row.group, (totals.get(row.group) ?? 0) + 1);

  const setSkillsDisabled = (skillRows: ReadonlyArray<SkillRow>, disabled: boolean) =>
    persist(({ settings, projectId }) =>
      skillsDisabledPatch(
        settings,
        projectId,
        skillRows.map((row) => row.name),
        disabled,
      ),
    );
  const projectOverrides = (name: string) =>
    isProjectScope &&
    targets.some(
      (candidate) =>
        candidate.projectId !== null &&
        Object.hasOwn(
          target?.settings.projectSettingsOverrides[candidate.projectId]?.disabledSkills ?? {},
          name,
        ),
    );

  /**
   * The environments in scope that lack a skill and can take a copy of it:
   * the user's own skills only, onto environments that let this client
   * manage providers.
   */
  const syncTargetsOf = (row: SkillRow) => {
    if (!fleet || (row.group !== "project" && row.group !== "personal")) return [];
    const { on } = fleetOf(row);
    return environments.filter(
      (environment) =>
        !on.includes(environment.environmentId) &&
        installers.has(environment.environmentId) &&
        (row.group === "personal" || environment.cwd !== null),
    );
  };
  const syncOf = (row: SkillRow) => {
    const missing = syncTargetsOf(row);
    const { environmentId: from } = fleetOf(row);
    const removable = detailsOf(row).removable;
    if (missing.length === 0 || removable === null || syncing.has(row.name)) return null;
    return () => void syncSkill(row.name, from, removable, missing);
  };
  // Commands settle to results rather than throwing, so no `finally` (the React Compiler can't compile one).
  const doneSyncing = (name: string) => {
    setSyncing((current) => {
      const next = new Set(current);
      next.delete(name);
      return next;
    });
    afterSkillChange();
  };
  const syncSkill = async (
    name: string,
    from: EnvironmentId,
    level: SkillInstallTarget,
    to: ReadonlyArray<SkillEnvironment>,
  ) => {
    setSkillActionError(null);
    setSyncing((current) => new Set([...current, name]));
    const bundle = await exportSkill({ environmentId: from, input: { name, target: level } });
    if (bundle._tag === "Failure") {
      setSkillActionError(
        gt`Couldn't copy ${{ name }} from ${{ environment: environmentLabel(from) }}: ${{ error: formatEnvironmentQueryError(bundle.cause, messages) }}`,
      );
      doneSyncing(name);
      return;
    }
    const failures = await Promise.all(
      to.map(async (environment) => {
        const result = await importSkill({
          environmentId: environment.environmentId,
          input: {
            bundle: bundle.value,
            // Project skills go into the project's checkout on each environment.
            target:
              level.kind === "project" && environment.cwd !== null
                ? { kind: "project", cwd: environment.cwd }
                : { kind: "environment" },
          },
        });
        return result._tag === "Failure"
          ? `${environment.label}: ${formatEnvironmentQueryError(result.cause, messages)}`
          : null;
      }),
    );
    const errors = failures.filter((message) => message !== null).join(" ");
    if (errors.length > 0) setSkillActionError(gt`Couldn't copy ${{ name }}. ${{ errors }}`);
    doneSyncing(name);
  };

  /** Update and remove reach every environment in scope that has the skill. */
  const actionTargetsOf = (row: SkillRow, kind: "update" | "remove"): ReadonlyArray<SkillAction> =>
    fleetOf(row).on.flatMap((id) => {
      if (!installers.has(id)) return [];
      const environmentRow = collectSkillRows(
        environmentProviders.find((entry) => entry.environmentId === id)?.providers ??
          EMPTY_PROVIDERS,
        environments.find((environment) => environment.environmentId === id)?.cwd ?? null,
      ).find((candidate) => candidate.name.toLowerCase() === row.name.toLowerCase());
      if (environmentRow === undefined) return [];
      const details = skillRowDetails(environmentRow, foldersOf(id));
      const level = kind === "update" ? details.installed?.target : details.removable;
      return level === undefined || level === null
        ? []
        : [{ environmentId: id, name: environmentRow.name, target: level }];
    });
  const updateOf = (row: SkillRow) => {
    const inputs = actionTargetsOf(row, "update");
    return inputs.length === 0 ? null : () => void runSkillAction("update", inputs);
  };
  const removeOf = (row: SkillRow) => {
    const inputs = actionTargetsOf(row, "remove");
    if (inputs.length === 0) return null;
    const installed = detailsOf(row).installed !== null;
    return () => setRemovingSkill({ name: row.name, inputs, installed });
  };
  const listItem = (row: SkillRow): SkillListRow => ({
    row,
    details: detailsOf(row),
    disabled: isSkillDisabled(disabledSkills, row.name),
    overridden: projectOverrides(row.name),
    ...(fleet ? { on: fleetOf(row).on } : {}),
  });

  const opened = openName === null ? null : (rows.find((row) => row.name === openName) ?? null);
  const showSkeleton = useAfterDelay(rows.length === 0 && refreshing, SKELETON_DELAY_MS);

  return (
    <>
      {opened !== null && environmentId !== null ? (
        <SkillDetail
          key={opened.name}
          row={opened}
          details={detailsOf(opened)}
          agents={agentsByEnvironment.get(fleetOf(opened).environmentId) ?? agents}
          environmentId={fleetOf(opened).environmentId}
          {...(fleet
            ? {
                fleet: {
                  on: fleetOf(opened).on,
                  environments,
                  shownFrom: fleetOf(opened).environmentId,
                },
              }
            : {})}
          onBack={() => onOpen(null)}
          onUpdate={updateOf(opened)}
          onRemove={removeOf(opened)}
          onSync={syncOf(opened)}
          syncing={syncing.has(opened.name)}
        />
      ) : openName !== null ? (
        // A link or Back to a skill that isn't here (yet, or any more).
        <SettingsSection title={gt`Skills`}>
          <SettingsRow
            title={
              refreshing || rows.length === 0
                ? gt`Loading skills…`
                : gt`No skill named “${{ name: openName }}” here.`
            }
          />
        </SettingsSection>
      ) : (
        <>
          <SettingsSection
            {...searchableSetting("skills")}
            hideTitle
            variant="plain"
            className="px-3 sm:px-4"
          >
            <div className="flex flex-wrap items-center gap-2">
              {tabs}
              <InputGroup className="min-w-48 flex-1">
                <InputGroupAddon>
                  <SearchIcon />
                </InputGroupAddon>
                <InputGroupInput
                  size="sm"
                  placeholder={gt`Search skills…`}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  aria-label={gt`Search skills`}
                />
              </InputGroup>
              {attentionNames.size > 0 || onlyAttention ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="sm"
                        variant={onlyAttention ? "secondary" : "outline"}
                        aria-pressed={onlyAttention}
                        aria-label={gt`Show only skills whose name is used more than once (${{ count: attentionNames.size }})`}
                        onClick={() => setOnlyAttention((value) => !value)}
                      />
                    }
                  >
                    <AlertTriangleIcon aria-hidden className="text-warning-foreground" />
                    {attentionNames.size}
                  </TooltipTrigger>
                  <TooltipPopup side="top" className="max-w-xs">
                    {onlyAttention
                      ? gt`Show all skills.`
                      : gt`Show only skills whose name is used by different skills. One switch turns all of them on or off.`}
                  </TooltipPopup>
                </Tooltip>
              ) : null}
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="icon-sm"
                      variant="outline"
                      aria-label={refreshing ? gt`Rescanning skills` : gt`Rescan skills`}
                      disabled={refreshing || environmentId === null}
                      onClick={() => void refresh(true)}
                    />
                  }
                >
                  <RefreshIcon refreshing={refreshing} />
                </TooltipTrigger>
                <TooltipPopup side="top">
                  <T>Rescan skill folders</T>
                </TooltipPopup>
              </Tooltip>
              {installTarget !== null && canInstall ? (
                <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
                  <PlusIcon className="size-3.5" aria-hidden />
                  <T>Add skills</T>
                </Button>
              ) : null}
            </div>
            {skillActionError !== null ? (
              <p className="mt-2 text-xs text-destructive-foreground">{skillActionError}</p>
            ) : null}
          </SettingsSection>
          {showSkeleton ? <SkillsSkeleton /> : null}
          {rows.length === 0 && !refreshing ? (
            <SettingsSection title={gt`Skills`}>
              <SettingsRow
                title={gt`No skills yet`}
                description={gt`Agents load skills from folders like ${{ personal: "~/.agents/skills" }} and ${{ project: ".claude/skills" }}. Add skills from a source, or put one there and rescan.`}
              />
            </SettingsSection>
          ) : rows.length > 0 && groups.length === 0 ? (
            <SettingsSection title={gt`Skills`}>
              <SettingsRow
                title={
                  onlyAttention && query.trim() === ""
                    ? gt`No two skills share a name.`
                    : gt`No skills match “${{ query: query.trim() }}”`
                }
              />
            </SettingsSection>
          ) : (
            groups.map(({ group, rows: groupRows }) => (
              <SkillListSection
                key={group}
                title={messages(SKILL_GROUP_LABELS[group])}
                hint={messages(SKILL_GROUP_HINTS[group])}
                total={totals.get(group) ?? groupRows.length}
                groups={splitRowsBySource(
                  groupRows.map(listItem),
                  (item) => item.details.installed?.source ?? null,
                )}
                emptyText={gt`No matching skills.`}
                agents={agents}
                environments={environments}
                canWrite={canWrite}
                onToggle={(skillRows, enabled) => setSkillsDisabled(skillRows, !enabled)}
                onOpen={onOpen}
              />
            ))
          )}
          <p className="px-3 text-xs text-muted-foreground sm:px-4">
            <T>
              Turning a skill off hides it from Claude, Codex and OpenCode, and from the composer's
              skill menu. Other agents may still load it on their own. Changes apply to new
              sessions.
            </T>
          </p>
        </>
      )}
      {adding && environmentId !== null && installTarget !== null ? (
        <AddSkillsDialog
          open
          onOpenChange={setAdding}
          environmentId={environmentId}
          target={installTarget}
          scopeLabel={scopeLabel}
          onInstalled={afterSkillChange}
        />
      ) : null}
      <AlertDialog
        open={removingSkill !== null}
        onOpenChange={(open) => !open && setRemovingSkill(null)}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{removingSkill?.name}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <RemoveSkillDescription
                name={removingSkill?.name}
                installed={removingSkill?.installed ?? false}
                environments={
                  removingSkill !== null && removingSkill.inputs.length > 1
                    ? removingSkill.inputs
                        .map((input) => environmentLabel(input.environmentId))
                        .join(", ")
                    : null
                }
                inProject={removingSkill?.inputs[0]?.target.kind === "project"}
              />
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                if (removingSkill) {
                  void runSkillAction("remove", removingSkill.inputs);
                  if (removingSkill.name === openName) onOpen(null);
                }
                setRemovingSkill(null);
              }}
            >
              <T context="verb, deletes the skill">Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function RemoveSkillDescription({
  name,
  installed,
  environments,
  inProject,
}: {
  name: string | undefined;
  installed: boolean;
  /** The environments' names, when the skill is removed from several. */
  environments: string | null;
  inProject: boolean;
}) {
  if (installed) {
    return environments !== null ? (
      <T>
        Deletes the skill's folder and every agent's link to it, as <code>npx skills remove</code>{" "}
        does on <Var>{environments}</Var>.
      </T>
    ) : inProject ? (
      <T>
        Deletes the skill's folder and every agent's link to it, as <code>npx skills remove</code>{" "}
        does in this project.
      </T>
    ) : (
      <T>
        Deletes the skill's folder and every agent's link to it, as <code>npx skills remove</code>{" "}
        does on this environment.
      </T>
    );
  }
  return environments !== null ? (
    <T>
      Deletes <Var>{name}</Var> from every agent's skill folder on <Var>{environments}</Var>. It
      wasn't installed from a source, so it can't be added back from here.
    </T>
  ) : inProject ? (
    <T>
      Deletes <Var>{name}</Var> from every agent's skill folder in this project. It wasn't installed
      from a source, so it can't be added back from here.
    </T>
  ) : (
    <T>
      Deletes <Var>{name}</Var> from every agent's skill folder on this environment. It wasn't
      installed from a source, so it can't be added back from here.
    </T>
  );
}

/** Placeholder rows for a slow first scan, laid out like the sections they stand in for. */
function SkillsSkeleton() {
  return (
    <div aria-hidden className="space-y-2.5">
      <div className="flex min-h-7 items-center px-3 sm:px-4">
        <Skeleton className="h-3.5 w-24" />
      </div>
      <SettingsGroup>
        <ul className="divide-y divide-border/50">
          {[0, 1, 2, 3].map((row) => (
            <li key={row} className="flex items-center gap-3 px-3 py-2.5 sm:px-4">
              <span className="min-w-0 flex-1 space-y-2">
                <Skeleton className="h-3.5 w-28" />
                <Skeleton className="h-3 w-3/4" />
              </span>
              <Skeleton shape="pill" className="h-4 w-14" />
            </li>
          ))}
        </ul>
      </SettingsGroup>
    </div>
  );
}

// ── MCP servers ──────────────────────────────────────────────────────
