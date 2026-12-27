import { Settings, SettingsChange } from "../../../types/settings.ts";
import { can } from "../../auth/permissions.ts";
import { Problem } from "../../http/errors.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import { assertNetworkSettings } from "../../machines/network.ts";
import type { Services } from "../../services.ts";

export function settingsRoutes(services: Services): Route[] {
  const { audit, events, gate, queue, rules, settings, sso } = services;
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/settings",
      tag: "Settings",
      summary: "Every setting of the server",
      response: Settings,
      handle: () => settings.all(),
    }),
    defineRoute({
      method: "PATCH",
      path: "/api/v1/settings",
      tag: "Settings",
      summary: "Changes the settings you send and leaves the others",
      body: SettingsChange,
      response: Settings,
      handle: ({ body, caller, client }) => {
        assertNetworkSettings(body);
        if (body["auth.passwords"] === false && !sso.adminGetsIn()) {
          throw new Problem(
            "conflict",
            "Passwords can only be turned off after an admin signed in with single sign on",
          );
        }
        settings.change(body);
        const all = settings.all();
        audit.write(
          { caller, client },
          { action: "settings.changed", details: body },
        );
        events.publish("settings.changed", all, (to) => can(to, "admin"));
        // Shorter sessions can end some right now.
        gate.lookAgain();
        void rules.refresh();
        queue.look();
        return all;
      },
    }),
  ];
}
