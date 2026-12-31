// {{ cookiecutter.plugin_name }}: a FuzzyPeanut plugin workload.
//
// Runtime contract (see AGENTS.md, "Workload runtime contract"):
// - The deployment controller mounts a read-only credential bundle at /run/fp/workload:
//   tls.crt, tls.key, gateway-ca.crt, readiness.pk8 and application.json.
// - The workload serves HTTPS on port 8080 and requires a client certificate issued by
//   gateway-ca.crt. Only the Gateway and the controller can reach it.
// - GET /health reports liveness; POST /.well-known/fp/readiness answers the controller's
//   readiness challenge with a short-lived proof signed by readiness.pk8.
// - `fp-plugin-api migrate` applies migrations using the migration role, whose connection
//   URL is in the file named by FP_DATABASE_URL_FILE. The server itself uses the runtime role.

import { SQL } from "bun";
{%- if cookiecutter.example != "none" %}
import { sign } from "node:crypto";
{%- endif %}
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { platformAuthority } from "./auth";
import { Fault, {% if cookiecutter.example != "provides-service" %}MAX_BODY, {% endif %}body, guarded } from "./fault";
import * as greeting from "./greeting";
{%- if cookiecutter.example == "provides-service" %}
import * as mailReceiver from "./mail_receiver";
{%- endif %}
import { migrate } from "./migrate";
{%- if cookiecutter.example == "uses-service" %}
import * as outbox from "./outbox";
{%- endif %}
import { PREFIX } from "./plugin";
import { challenge, readinessKey, readinessProof } from "./readiness";
{%- if cookiecutter.example != "none" %}
import { platformServices } from "./services";
{%- endif %}

const BUNDLE = "/run/fp/workload";
const MIGRATIONS = "/usr/share/fp-plugin/migrations";

/**
 * application.json, written by the deployment controller when it enrolls this exact workload.
 * Its members are camelCase (`databaseUrl`, `authorizationOrigin`, `workloadIdentity`).
 */
export interface Config {
  databaseUrl: string;
  authorizationOrigin: string;
  workloadIdentity: string;
  /** Where this workload calls other applications. Only there when the plugin takes part in such calls. */
  services?: { origin: string };
  /** For a service with `"audit": true` in plugin.json: the organization, and the key that writes to its audit log. */
  organization?: string;
  audit?: { origin: string; issuer: string; key: string };
}

export function config(text: string): Config {
  const value: unknown = JSON.parse(text);
  const texts = (part: unknown, names: string[]) => typeof part === "object" && part !== null
    && Object.keys(part).sort().join() === names.join() && Object.values(part).every((field) => typeof field === "string");
  // The controller adds `organization` and `audit` for a service with `"audit": true` in plugin.json: the key writes to
  // the organization's audit log.
  // It adds `services` when the plugin takes part in calls between applications, which a use with `providers` in
  // plugin.json is enough for. Without it, the plugin runs and those calls are unavailable.
  const { organization = "", audit = { issuer: "", key: "", origin: "" }, services = { origin: "" }, ...fields } =
    (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (!texts(fields, ["authorizationOrigin", "databaseUrl", "workloadIdentity"]) || typeof organization !== "string"
      || !texts(audit, ["issuer", "key", "origin"]) || !texts(services, ["origin"])) {
    throw new Error("invalid application.json");
  }
  const parsed = value as Config;
  if (!parsed.workloadIdentity.startsWith("fp.workload.")) throw new Error("invalid workload identity");
  return parsed;
}

/**
 * Connect with full verification: the server certificate must chain to `ca` and match the host.
 * A `sslrootcert` URL parameter names the CA file, as in libpq; other TLS parameters are ignored.
 */
function database(url: string, ca: string | undefined, max: number): SQL {
  const parsed = new URL(url);
  const rootcert = parsed.searchParams.get("sslrootcert");
  parsed.searchParams.delete("sslrootcert");
  parsed.searchParams.delete("sslmode");
  const roots = ca ?? (rootcert ? readFileSync(rootcert, "utf8") : undefined);
  return new SQL({
    url: parsed.toString(), max,
    tls: { rejectUnauthorized: true, ...(roots ? { ca: roots } : {}), serverName: parsed.hostname },
  });
}

async function runMigrations(): Promise<void> {
  const path = process.env.FP_DATABASE_URL_FILE;
  if (!path) throw new Error("FP_DATABASE_URL_FILE is required");
  const db = database(readFileSync(path, "utf8").trim(), undefined, 1);
  try {
    for (const name of await migrate(db, MIGRATIONS)) console.log(`applied ${name}`);
  } finally {
    await db.close();
  }
}
{%- if cookiecutter.example != "none" %}

/** A parameter of the matched path. */
function parameter(request: Request, name: string): string {
  const value = (request as Request & { params?: Record<string, string> }).params?.[name];
  if (value === undefined) throw new Fault("NOT_FOUND");
  return value;
}
{%- endif %}

async function serve(): Promise<void> {
  const settings = config(readFileSync(join(BUNDLE, "application.json"), "utf8"));
  const ca = readFileSync(join(BUNDLE, "gateway-ca.crt"), "utf8");
  const db = database(settings.databaseUrl, ca, 4);
  const authority = platformAuthority(settings.authorizationOrigin, ca);
  const key = readinessKey(readFileSync(join(BUNDLE, "readiness.pk8")));
  const principal = settings.workloadIdentity;
{%- if cookiecutter.example != "none" %}
  const services = platformServices(settings, ca, (message) => sign(null, message, key));
{%- endif %}

  const health = async () => {
    await db`SELECT 1 FROM greeting LIMIT 0`;
    return new Response(null, { status: 204 });
  };

  const server = Bun.serve({
    port: 8080,
    maxRequestBodySize: {% if cookiecutter.example == "provides-service" %}2 * mailReceiver.MAX_DELIVERY, // Above this Bun cuts the connection; below it `body` answers 413.{% else %}MAX_BODY,{% endif %}
    tls: {
      cert: readFileSync(join(BUNDLE, "tls.crt"), "utf8"),
      key: readFileSync(join(BUNDLE, "tls.key"), "utf8"),
      ca,
      requestCert: true,
      rejectUnauthorized: true,
    },
    routes: {
      [`${PREFIX}/greeting`]: {
        GET: (request) => guarded(() => greeting.read(db, authority, request)),
        PUT: (request) => guarded(() => greeting.write(db, authority, request)),
      },
{%- if cookiecutter.example == "provides-service" %}
      [`${PREFIX}/mail-records`]: { GET: (request) => guarded(() => mailReceiver.records(db, authority, request)) },
      [`${PREFIX}/mail-destinations/:destination`]: {
        PUT: (request) => guarded(() => mailReceiver.setOpen(db, authority, request, parameter(request, "destination"))),
      },
      // The offered route: the paths of contracts/fp.mail.receiver-1.0.0.openapi.json below its prefix.
      [`${PREFIX}/mail-receiver/destinations`]: {
        GET: (request) => guarded(() => mailReceiver.destinations(db, authority, request)),
      },
      [`${PREFIX}/mail-receiver/destinations/:destination`]: {
        GET: (request) => guarded(() => mailReceiver.destination(db, authority, request, parameter(request, "destination"))),
      },
      [`${PREFIX}/mail-receiver/destination`]: { GET: (request) => guarded(() => mailReceiver.check(db, services, request)) },
      [`${PREFIX}/mail-receiver/deliveries`]: { POST: (request) => guarded(() => mailReceiver.deliver(db, services, request)) },
{%- elif cookiecutter.example == "uses-service" %}
      [`${PREFIX}/outbox`]: { GET: (request) => guarded(() => outbox.overview(db, authority, services, request)) },
      [`${PREFIX}/outbox/:message`]: {
        PUT: (request) => guarded(() => outbox.submit(db, authority, request, parameter(request, "message"))),
      },
      [`${PREFIX}/outbox/:message/state`]: {
        PUT: (request) => guarded(() => outbox.decide(db, authority, request, parameter(request, "message"))),
      },
      [`${PREFIX}/connection`]: { PUT: (request) => guarded(() => outbox.connect(db, authority, services, request)) },
{%- endif %}
      "/health": { GET: () => guarded(health) },
      "/.well-known/fp/readiness": {
        POST: (request) => guarded(async () => {
          const jti = challenge(new TextDecoder().decode(await body(request)));
          await health();
          return Response.json({ proof: readinessProof(key, principal, jti, Math.floor(Date.now() / 1000)) });
        }),
      },
    },
    fetch: () => new Fault("NOT_FOUND").response(),
    error: () => new Fault("UNAVAILABLE").response(),
  });
{%- if cookiecutter.example == "uses-service" %}

  for (let worker = 0; worker < outbox.WORKERS; worker += 1) void outbox.work(db, services);
{%- endif %}

  const stop = async () => {
    await server.stop();
    await db.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (import.meta.main) {
  (process.argv[2] === "migrate" ? runMigrations() : serve()).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "startup failed");
    process.exit(1);
  });
}
