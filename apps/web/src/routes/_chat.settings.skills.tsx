import { createFileRoute } from "@tanstack/react-router";

import { SkillsSettingsPanel } from "../components/settings/SkillsSettingsPanel";
import { validateSkillsSearch } from "../components/settings/skillsSettings.logic";

/** Fork: Settings → Skills. */
function SettingsSkillsRoute() {
  const { skill } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <SkillsSettingsPanel
      {...(skill === undefined ? {} : { skill })}
      // A skill's page replaces the entry, so Escape from the list still leaves Settings.
      onOpenSkill={(name) =>
        void navigate({
          search: name === null ? {} : { skill: name },
          replace: true,
          resetScroll: false,
        })
      }
    />
  );
}

export const Route = createFileRoute("/_chat/settings/skills")({
  validateSearch: validateSkillsSearch,
  component: SettingsSkillsRoute,
});
