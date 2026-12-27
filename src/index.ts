import type { KarakuriPlugin } from "@karakuri/plugin-sdk";
import { GoogleLogin } from "./google.js";
import { parseSettings, SETTING_FIELDS } from "./settings.js";
import { createToolDriver } from "./tools.js";

const plugin: KarakuriPlugin = {
  setup(ctx) {
    const invalid = ctx.helpers.invalid;
    ctx.registerSettings({ fields: SETTING_FIELDS, parse: (raw) => parseSettings(raw, invalid) });
    const google = new GoogleLogin({
      client: async () => {
        const id = (await ctx.settings.get()).client_id;
        const secret = (await ctx.settings.secret("client_secret"))?.trim();
        return typeof id === "string" && id && secret ? { id, secret } : undefined;
      },
      invalid,
    });
    ctx.registerToolDriver(
      createToolDriver({
        google,
        saveDir: async () => {
          const dir = (await ctx.settings.get()).save_dir;
          return typeof dir === "string" && dir ? dir : undefined;
        },
        invalid,
        externalText: ctx.helpers.externalText,
      }),
    );
  },
};

export default plugin;
