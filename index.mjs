// Magpie OpenCode v1 plugin entry for Pod Monitor.
// Zero side effects on import: local server starts only when Magpie invokes plugin.server().

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
let starting = null;

const plugin = {
  id: "magpie-monitor",
  server: async (_input, options) => {
    if (!starting) {
      const n = Number(options?.port);
      const port = Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
      starting = import(pathToFileURL(path.join(here, "server.mjs")).href)
        .then((m) =>
          m.startServer({
            port,
            sampleIntervalSec: options?.sampleIntervalSec,
            historyPoints: options?.historyPoints,
            safeMemoryPct: options?.safeMemoryPct,
            fallbackSessionMb: options?.fallbackSessionMb,
            gateway: options?.gateway,
          })
        )
        .then((boundPort) => ({ ok: true, port: boundPort }))
        .catch((err) => {
          starting = null;
          console.error("[magpie-monitor] server failed to start:", err?.message || err);
          throw err;
        });
    }
    return await starting;
  },
};

export default plugin;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  plugin.server().catch((err) => {
    console.error(`[magpie-monitor] not started: ${err?.message || err}`);
    process.exit(1);
  });
}
