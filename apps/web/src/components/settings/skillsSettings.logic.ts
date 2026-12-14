import type {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderSkill,
  ServerSettings,
  ServerSettingsPatch,
  SkillFolderInfo,
} from "@t3tools/contracts";
import { resolveProviderSkillSourceKind } from "@t3tools/client-runtime/providerSkills";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { msg, type Msg } from "gt-react";

import { getActiveLocale, m, type MessageResolver } from "../../i18n/messages";

/** Fork: `skill` is the skill whose page is open. */
export function validateSkillsSearch(raw: Record<string, unknown>): { skill?: string } {
  return typeof raw.skill === "string" && raw.skill.length > 0 ? { skill: raw.skill } : {};
}

export type SkillGroupKind = "project" | "personal" | "plugin" | "system";

export const SKILL_GROUP_LABELS: Readonly<Record<SkillGroupKind, string | Msg>> = {
  project: msg({ context: "skills section heading" })`This project`,
  personal: msg({ context: "skills section heading, skills in all your projects" })`Global`,
  plugin: msg({ context: "skills section heading" })`Plugins`,
  system: msg({ context: "skills section heading, skills that ship with an agent" })`Built in`,
};

/** What each section means, beside its name. */
export const SKILL_GROUP_HINTS: Readonly<Record<SkillGroupKind, string | Msg>> = {
  project: msg`Lives in this repo`,
  personal: msg`In all your projects`,
  plugin: msg`From the agents' plugins`,
  system: msg`Ships with the agent`,
};

export interface SkillProviderRef {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
}

/**
 * One row of the Skills tab: every provider instance that loads a skill of
 * this name, merged. Skills are switched by name, so two folders holding a
 * skill of the same name are one row; their paths are listed as copies.
 */
export interface SkillRow {
  readonly name: string;
  readonly description: string | undefined;
  readonly group: SkillGroupKind;
  readonly paths: ReadonlyArray<string>;
  readonly providers: ReadonlyArray<SkillProviderRef>;
  /** Off in the provider's own settings (e.g. Claude's `skillOverrides`). */
  readonly disabledByProvider: boolean;
}

function skillGroup(skill: ServerProviderSkill): SkillGroupKind {
  switch (resolveProviderSkillSourceKind(skill)) {
    case "project":
    case "repo":
      return "project";
    case "personal":
      return "personal";
    case "app":
      return "plugin";
    case "system":
    case "other":
      // Some providers report plugin skills with no scope; their folder is the
      // only sign. A repository folder named `plugins` already has a scope.
      return skill.scope?.trim().toLowerCase() === "plugin" ||
        skill.path.replaceAll("\\", "/").includes("/plugins/")
        ? "plugin"
        : "system";
  }
}

const GROUP_ORDER: ReadonlyArray<SkillGroupKind> = ["project", "personal", "plugin", "system"];

const isFilePath = (path: string) => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);

/**
 * The skills every enabled provider on one environment finds, for the checkout at `cwd`.
 * A provider's own list is read where it was launched, so project skills show only from a
 * scan of `cwd`. A skill any provider reaches from a project folder is a project skill.
 */
export function collectSkillRows(
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | null,
): ReadonlyArray<SkillRow> {
  const rows = new Map<
    string,
    {
      name: string;
      description: string | undefined;
      group: SkillGroupKind;
      paths: Set<string>;
      providers: Map<ProviderInstanceId, SkillProviderRef>;
      disabledByProvider: boolean;
    }
  >();
  for (const provider of providers) {
    if (!provider.enabled) continue;
    const snapshot =
      cwd === null
        ? undefined
        : provider.workspaceSnapshots?.find((candidate) => candidate.cwd === cwd);
    for (const skill of snapshot?.skills ?? provider.skills) {
      const key = skill.name.trim().toLowerCase();
      if (key.length === 0) continue;
      const group = skillGroup(skill);
      if (group === "project" && snapshot === undefined) continue;
      const ref: SkillProviderRef = {
        instanceId: provider.instanceId,
        driver: provider.driver,
        displayName: provider.displayName ?? provider.instanceId,
      };
      // Pi reports a synthetic `pi:skill:<name>` id instead of a file.
      const path = isFilePath(skill.path) ? skill.path : null;
      const existing = rows.get(key);
      if (existing === undefined) {
        rows.set(key, {
          name: skill.name.trim(),
          description: skill.description ?? skill.shortDescription,
          group,
          paths: new Set(path === null ? [] : [path]),
          providers: new Map([[provider.instanceId, ref]]),
          disabledByProvider: !skill.enabled,
        });
        continue;
      }
      if (GROUP_ORDER.indexOf(group) < GROUP_ORDER.indexOf(existing.group)) existing.group = group;
      existing.description ??= skill.description ?? skill.shortDescription;
      if (path !== null) existing.paths.add(path);
      existing.providers.set(provider.instanceId, ref);
      // Off only when every provider that has it turned it off itself.
      existing.disabledByProvider &&= !skill.enabled;
    }
  }
  return [...rows.values()]
    .map((row) => ({
      name: row.name,
      description: row.description,
      group: row.group,
      paths: [...row.paths].toSorted(),
      providers: [...row.providers.values()].toSorted((left, right) =>
        left.displayName.localeCompare(right.displayName),
      ),
      disabledByProvider: row.disabledByProvider,
    }))
    .toSorted(
      (left, right) =>
        GROUP_ORDER.indexOf(left.group) - GROUP_ORDER.indexOf(right.group) ||
        left.name.localeCompare(right.name),
    );
}

/** One environment's skill rows, from that environment's providers and checkout. */
export interface EnvironmentSkillRows {
  readonly environmentId: EnvironmentId;
  readonly rows: ReadonlyArray<SkillRow>;
}

/** A skill row across environments: shown from one of them, present on some. */
export interface FleetSkillRow {
  readonly row: SkillRow;
  /** The environment whose copy the row, its details and its page show. */
  readonly environmentId: EnvironmentId;
  /** Every listed environment that has a skill by this name, in list order. */
  readonly on: ReadonlyArray<EnvironmentId>;
}

/**
 * Merge each environment's rows by skill name. A row shows the copy on the
 * first environment listed that has it, so the primary environment goes
 * first; `on` says where else the name is. Plugin and built-in skills belong
 * to their agents, so only the first environment's are kept.
 */
export function mergeEnvironmentSkillRows(
  environments: ReadonlyArray<EnvironmentSkillRows>,
): ReadonlyArray<FleetSkillRow> {
  const byName = new Map<
    string,
    { row: SkillRow; environmentId: EnvironmentId; on: EnvironmentId[] }
  >();
  for (const [index, { environmentId, rows }] of environments.entries()) {
    for (const row of rows) {
      const own = row.group === "project" || row.group === "personal";
      if (!own && index > 0) continue;
      const key = row.name.toLowerCase();
      const existing = byName.get(key);
      if (existing === undefined) {
        byName.set(key, { row, environmentId, on: [environmentId] });
      } else if (!existing.on.includes(environmentId)) {
        existing.on.push(environmentId);
      }
    }
  }
  const order = environments.map((environment) => environment.environmentId);
  return [...byName.values()]
    .map(({ row, environmentId, on }) => ({
      row,
      environmentId,
      on: on.toSorted((left, right) => order.indexOf(left) - order.indexOf(right)),
    }))
    .toSorted(
      (left, right) =>
        GROUP_ORDER.indexOf(left.row.group) - GROUP_ORDER.indexOf(right.row.group) ||
        left.row.name.localeCompare(right.row.name),
    );
}

export function groupSkillRows(
  rows: ReadonlyArray<SkillRow>,
): ReadonlyArray<{ readonly group: SkillGroupKind; readonly rows: ReadonlyArray<SkillRow> }> {
  return GROUP_ORDER.flatMap((group) => {
    const groupRows = rows.filter((row) => row.group === group);
    return groupRows.length === 0 ? [] : [{ group, rows: groupRows }];
  });
}

export function filterSkillRows(rows: ReadonlyArray<SkillRow>, query: string) {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return rows;
  return rows.filter(
    (row) =>
      row.name.toLowerCase().includes(needle) ||
      (row.description?.toLowerCase().includes(needle) ?? false),
  );
}

/** What the server knows about a row's folders: see `skills.inspect`. */
export interface SkillRowDetails {
  /** The copy shown first: the installed one, else the first found; null when none was inspected. */
  readonly folder: SkillFolderInfo | null;
  /** Each distinct folder holding a skill of this name, the shown one first. */
  readonly copies: ReadonlyArray<SkillFolderInfo>;
  /** Some copy holds a script an agent could run. */
  readonly scripts: boolean;
  /** Two copies of the name have different SKILL.md text. */
  readonly conflict: boolean;
  /** Set when the `skills` CLI installed the row's skill, so it can be updated. */
  readonly installed: NonNullable<SkillFolderInfo["installed"]> | null;
  /**
   * The level to remove the skill from: where the CLI installed it, else
   * where a copy sits in the agents' own skill folders. Null for a plugin's
   * or an agent's built-in skill.
   */
  readonly removable: NonNullable<SkillFolderInfo["location"]> | null;
}

const NO_DETAILS: SkillRowDetails = {
  folder: null,
  copies: [],
  scripts: false,
  conflict: false,
  installed: null,
  removable: null,
};

export function skillRowDetails(
  row: SkillRow,
  folders: ReadonlyMap<string, SkillFolderInfo>,
): SkillRowDetails {
  const infos = row.paths.flatMap((path) => {
    const info = folders.get(path);
    return info === undefined ? [] : [info];
  });
  if (infos.length === 0) return NO_DETAILS;
  // Two agents reaching one folder through a link report two paths for one copy.
  const byFolder = new Map(infos.map((info) => [info.folder, info]));
  const copies = [...byFolder.values()].toSorted(
    (left, right) => Number(right.installed !== undefined) - Number(left.installed !== undefined),
  );
  const installed = copies.find((info) => info.installed !== undefined)?.installed ?? null;
  return {
    folder: copies[0] ?? null,
    copies,
    scripts: copies.some((info) => info.scripts),
    conflict: new Set(copies.map((info) => info.hash)).size > 1,
    installed,
    removable: installed?.target ?? copies.find((info) => info.location)?.location ?? null,
  };
}

/**
 * A group's rows split by the source the `skills` CLI installed them from,
 * so a pack of skills reads as one block with one switch. Rows with no
 * recorded source come first, under no heading.
 */
export function splitRowsBySource<Row>(
  rows: ReadonlyArray<Row>,
  sourceOf: (row: Row) => string | null,
): ReadonlyArray<{ readonly source: string | null; readonly rows: ReadonlyArray<Row> }> {
  const bySource = new Map<string | null, Row[]>();
  for (const row of rows) {
    const source = sourceOf(row);
    const list = bySource.get(source) ?? [];
    list.push(row);
    bySource.set(source, list);
  }
  return [...bySource.entries()]
    .toSorted(([left], [right]) =>
      left === null ? -1 : right === null ? 1 : left.localeCompare(right),
    )
    .map(([source, sourceRows]) => ({ source, rows: sourceRows }));
}

/** An enabled agent on the page, as its icon and name show it. */
export interface SkillAgent {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  /** Always true: only enabled agents are listed. The instance badge reads it. */
  readonly enabled: boolean;
}

/**
 * The enabled agents a skill can be missing from. One that lists no skills at
 * all has no skill support to compare, so it would mark every row.
 */
export function skillAgents(providers: ReadonlyArray<ServerProvider>): ReadonlyArray<SkillAgent> {
  return providers
    .filter(
      (provider) =>
        provider.enabled &&
        (provider.skills.length > 0 ||
          (provider.workspaceSnapshots ?? []).some((snapshot) => snapshot.skills.length > 0)),
    )
    .map((provider) => ({
      instanceId: provider.instanceId,
      driverKind: provider.driver,
      displayName: provider.displayName ?? provider.instanceId,
      ...(provider.accentColor === undefined ? {} : { accentColor: provider.accentColor }),
      enabled: true,
    }));
}

/** Which enabled agents load a skill, and which don't. */
export interface SkillAvailability {
  /** Every enabled agent loads it, so the row shows no agent at all. */
  readonly everyone: boolean;
  readonly agents: ReadonlyArray<SkillAgent>;
  readonly missing: ReadonlyArray<SkillAgent>;
}

export function skillAvailability(
  row: SkillRow,
  agents: ReadonlyArray<SkillAgent>,
): SkillAvailability {
  const loads = new Set(row.providers.map((provider) => provider.instanceId));
  const present = agents.filter((agent) => loads.has(agent.instanceId));
  const missing = agents.filter((agent) => !loads.has(agent.instanceId));
  return { everyone: agents.length > 0 && missing.length === 0, agents: present, missing };
}

export function availabilityNote(
  value: SkillAvailability,
  resolve: MessageResolver = m,
  locale: string = getActiveLocale(),
): string {
  if (value.everyone) return resolve(msg`Available to all your agents`);
  if (value.agents.length === 0) return resolve(msg`No enabled agent loads this skill`);
  const agents = new Intl.ListFormat(locale, { type: "conjunction" }).format(
    value.missing.map((agent) => agent.displayName),
  );
  return resolve(msg`Not available to ${{ agents }}`);
}

/**
 * What to do about a skill that needs a look, or null. Only a name used by
 * different skills does: its one switch can't tell them apart, and removing
 * or renaming a copy fixes it. Which agents load a skill is shown, not flagged.
 */
export function skillConflict(
  row: SkillRow,
  details: SkillRowDetails,
  resolve: MessageResolver = m,
): string | null {
  return details.conflict
    ? resolve(
        msg`Different skills are named “${{ name: row.name }}”, and its switch turns them all on or off. Remove or rename the copy you don't want.`,
      )
    : null;
}

/** Rows with no recorded source show first; a pack collapses past this many rows. */
export const SOURCE_GROUP_PREVIEW = 3;

/** The tree's usual order (folders first, then names), with the root SKILL.md on top. */
export function compareSkillFiles(
  left: {
    readonly path: string;
    readonly isDirectory: boolean;
    readonly segments: readonly string[];
  },
  right: {
    readonly path: string;
    readonly isDirectory: boolean;
    readonly segments: readonly string[];
  },
): number {
  const pinned = Number(right.path === "SKILL.md") - Number(left.path === "SKILL.md");
  if (pinned !== 0) return pinned;
  const shared = Math.min(left.segments.length, right.segments.length);
  for (let depth = 0; depth < shared; depth += 1) {
    const a = left.segments[depth] ?? "";
    const b = right.segments[depth] ?? "";
    if (a === b) continue;
    const aFolder = depth < left.segments.length - 1 || left.isDirectory;
    const bFolder = depth < right.segments.length - 1 || right.isDirectory;
    if (aFolder !== bFolder) return aFolder ? -1 : 1;
    return (
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }) || (a < b ? -1 : 1)
    );
  }
  return left.segments.length - right.segments.length;
}

const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

/** SKILL.md without its header, for the rendered view. */
export function skillBody(contents: string): string {
  const match = FRONTMATTER.exec(contents);
  return (match === null ? contents : contents.slice(match[0].length)).replace(
    /^(?:[ \t]*\r?\n)*/,
    "",
  );
}

/** The environment's list with one skill switched. Sorted so equal lists compare equal. */
function withSkillDisabled(
  disabledSkills: ReadonlyArray<string>,
  name: string,
  disabled: boolean,
): ReadonlyArray<string> {
  const next = new Set(
    disabledSkills.filter((entry) => entry.toLowerCase() !== name.toLowerCase()),
  );
  if (disabled) next.add(name);
  return [...next].sort();
}

/**
 * Switch skills on or off for the environment, or for one project. A project
 * switch that matches the environment is dropped, since it overrides nothing.
 * A project patch replaces that project's whole entry, so it builds on `settings`.
 */
export function skillsDisabledPatch(
  settings: Pick<ServerSettings, "disabledSkills" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
  names: ReadonlyArray<string>,
  disabled: boolean,
): ServerSettingsPatch {
  if (projectId === null) {
    return {
      disabledSkills: [
        ...names.reduce(
          (list, name) => withSkillDisabled(list, name, disabled),
          settings.disabledSkills,
        ),
      ],
    };
  }
  // Null-prototype, so a skill named like an Object property (`__proto__`) is a key like any other.
  const switches: Record<string, boolean> = Object.assign(
    Object.create(null),
    settings.projectSettingsOverrides[projectId]?.disabledSkills,
  );
  for (const name of names) {
    for (const existing of Object.keys(switches)) {
      if (existing.toLowerCase() === name.toLowerCase()) delete switches[existing];
    }
    // Spelled as the environment spells it, so the switch reads as the same skill.
    const spelling =
      settings.disabledSkills.find((entry) => entry.toLowerCase() === name.toLowerCase()) ?? name;
    if (disabled !== isSkillDisabled(settings.disabledSkills, name)) switches[spelling] = disabled;
  }
  const { disabledSkills: _previous, ...rest } = settings.projectSettingsOverrides[projectId] ?? {};
  const next = Object.keys(switches).length === 0 ? rest : { ...rest, disabledSkills: switches };
  return {
    projectSettingsOverrides: { [projectId]: Object.keys(next).length === 0 ? null : next },
  };
}
