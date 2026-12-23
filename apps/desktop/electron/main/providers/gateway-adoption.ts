/**
 * Adoption of a gateway another instance of this installation is already serving.
 *
 * The installation runs several instances at once (see `../installation.ts`), and
 * every instance used to start its own bridge. The second one could not bind the
 * first one's port, walked to the next free one, and rewrote the provider row —
 * which is shared, because the database is — to *its* port. When that instance
 * quit it took its gateway with it, and the instance still running kept dialling
 * a port nothing listened on: every turn failed with
 * `provider error (transport)` against `127.0.0.1:<its port>/workbuddy/v1`.
 *
 * A gateway is safe to share. It is a loopback HTTP server whose key lives in the
 * user profile, not in the process, so a second instance can dial the first one
 * with the same key. What adoption must not do is share with a *different*
 * bridge: an old `community.workbuddy-connect` copy listens on the same default
 * port with its own key and an older model catalog. So a candidate is taken only
 * when it proves to be this build's gateway — the bridge's own `service` id, the
 * `in-app` owner that only an instance of this app sets, and a `200` the shared
 * loopback key had to open (the health route answers `401` without it).
 */
import type { InAppProvider } from "./types.ts";

/** How many ports past the descriptor's default are worth asking. */
export const ADOPTION_PORT_SCAN = 6;

/** How long one candidate port gets to answer before it is treated as free. */
export const ADOPTION_PROBE_TIMEOUT_MS = 750;

/**
 * The `owner` a bridge reports when an instance of this app started it.
 *
 * `server.cjs` reports the value its starter passed, and the plugin's standalone
 * copy reports `standalone`. Only the former is a gateway this app owns, so only
 * the former may be adopted.
 */
const IN_APP_OWNER = "in-app";

/** The bridge's own stop route; it answers only to the loopback key. */
const SHUTDOWN_PATH = "/shutdown";

/**
 * The port a loopback URL names, or undefined for anything else.
 *
 * The provider row stores `http://127.0.0.1:<port>/<product>/v1`, and the port in
 * it is the address every session dials: reading it back is how another instance
 * finds the gateway without scanning a range, which is what lets the port itself
 * be negotiable.
 */
export function portOfLoopbackUrl(url: string | undefined): number | undefined {
  if (typeof url !== "string") return undefined;
  const match = /^https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)(?:\/|$)/i.exec(url.trim());
  if (!match) return undefined;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
}

function originOf(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** Probe every port at once, in the order given. */
async function probePorts(
  ports: readonly number[],
  input: { provider: InAppProvider; apiKey: string; fetchImpl: typeof fetch; timeoutMs?: number },
): Promise<boolean[]> {
  return await Promise.all(
    ports.map((port) =>
      probeAdoptableGateway({
        provider: input.provider,
        port,
        apiKey: input.apiKey,
        fetchImpl: input.fetchImpl,
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      }),
    ),
  );
}

/**
 * Ports worth asking, nearest first.
 *
 * The remembered port leads because that is where this profile's gateway was
 * last seen; the descriptor's default and the few ports above it follow, because
 * another instance that could not take the default walked that same range and
 * its gateway is still there.
 */
export function adoptionCandidatePorts(
  provider: InAppProvider,
  preferredPort: number,
  scan: number = ADOPTION_PORT_SCAN,
): number[] {
  const ports: number[] = [];
  const remember = (port: number): void => {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return;
    if (!ports.includes(port)) ports.push(port);
  };
  remember(preferredPort);
  for (let step = 0; step < scan; step += 1) remember(provider.defaultPort + step);
  return ports;
}

/**
 * Whether this port is already serving this provider's gateway with our key.
 *
 * Never throws: a port with nothing on it is the normal answer on the first
 * instance, and a timeout is the same answer with worse luck.
 */
export async function probeAdoptableGateway(input: {
  provider: InAppProvider;
  port: number;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}): Promise<boolean> {
  const service = input.provider.service;
  // A descriptor that does not state which bridge it expects cannot prove a
  // candidate is the right one, so it adopts nothing.
  if (service === undefined) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? ADOPTION_PROBE_TIMEOUT_MS);
  try {
    const response = await input.fetchImpl(`${originOf(input.port)}${input.provider.healthPath}`, {
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!response.ok) return false;
    const body: unknown = await response.json().catch(() => undefined);
    if (body === null || typeof body !== "object") return false;
    const reported = body as { ok?: unknown; service?: unknown; owner?: unknown };
    return reported.ok === true && reported.service === service && reported.owner === IN_APP_OWNER;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The port already serving this provider's gateway, or undefined.
 *
 * Candidates are asked in parallel — a probe against a loopback port that nobody
 * owns fails in a millisecond. The **lowest** answering port wins, which is the
 * same rule {@link InAppProviders.settleOnLowestPort} applies: when two instances
 * are both holding a gateway, they converge on one port instead of trading
 * "nearest" answers forever.
 */
export async function findAdoptableGateway(input: {
  provider: InAppProvider;
  preferredPort: number;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
  scan?: number;
}): Promise<number | undefined> {
  const ports = await listLocalGateways(input);
  return ports[0];
}

/**
 * Every candidate port already serving this provider's gateway, ascending.
 *
 * This is what makes "one gateway on this machine" enforceable: before a
 * deliberate restart the whole set is stopped, and a survivor compares its own
 * port with the lowest port in the set.
 */
export async function listLocalGateways(input: {
  provider: InAppProvider;
  preferredPort: number;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
  scan?: number;
}): Promise<number[]> {
  const ports = adoptionCandidatePorts(input.provider, input.preferredPort, input.scan);
  const answers = await probePorts(ports, input);
  return ports.filter((_port, index) => answers[index]).sort((left, right) => left - right);
}

/**
 * Ask one gateway to stop.
 *
 * The bridge answers `POST /shutdown` only to its own loopback key, so this
 * reaches exactly the gateways this profile started — including the ones another
 * instance of the installation owns, which is the point: the settings switch is a
 * machine-wide statement about this provider, not a claim about one instance's
 * child process. A gateway that is already gone answers nothing and that counts
 * as success.
 */
export async function shutdownGateway(input: {
  provider: InAppProvider;
  port: number;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? ADOPTION_PROBE_TIMEOUT_MS);
  try {
    const response = await input.fetchImpl(
      `${originOf(input.port)}${SHUTDOWN_PATH}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: "{}",
        signal: controller.signal,
      },
    );
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
