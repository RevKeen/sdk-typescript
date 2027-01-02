/**
 * Local metering (REV-18806): record usage and read balances without waiting
 * for RevKeen, with the merchant's own Redis.
 *
 *   const metering = createMetering(revkeen, { redis: new Redis(process.env.REDIS_URL) });
 *   const customer = metering.customer({ external_customer_id: "user_123" });
 *   const usage = await customer.meter("ai_tokens"); // { used, credited, balance, ... }
 *   await customer.track({ name: "ai_usage", quantity: 1200, idempotency_key: job.id });
 *
 * Before an expensive job, hold its quantity so that parallel requests cannot overspend:
 *
 *   const hold = await customer.reserve("ai_tokens", { quantity: 2000, limit: "included" });
 *   if (!hold.allowed) return tooMuchUsage();
 *   await customer.track({ ..., reservation: hold.id }); // or customer.release(hold.id)
 *
 * Check what a customer has bought or been granted:
 *
 *   if (await customer.benefit("pro_features")) showProFeatures();
 *
 * Apply a change of access at once instead of within 30 seconds, in your webhook endpoint:
 *
 *   await metering.applyWebhook(constructEvent(body, signature, secret));
 *
 * Without `redis` the same calls work, except `reserve`: usage waits in memory
 * and balances are read from RevKeen. RevKeen's invoice and hard cap stay final either way.
 */
import { createHash, randomUUID } from "node:crypto";
import { RevKeenError } from "./core/errors.js";
import type { RevKeenAPIError } from "./core/errors.js";
import type {
  RevKeenOperationMetadata,
  RevKeenRequestOptions,
} from "./core/request-options.js";
import type { UsageEvent } from "./generated/types.gen.js";
import * as scripts from "./metering/scripts.js";

/** What this needs from a Redis client. An `ioredis` connection fits as it is. */
export interface MeteringRedis {
  eval(script: string, keys: number, ...args: string[]): Promise<unknown>;
  evalsha(sha: string, keys: number, ...args: string[]): Promise<unknown>;
}

/** A `RevKeenClient`. */
export interface MeteringClient {
  readonly baseUrl: string;
  requestData<T>(
    options: Record<string, unknown> | undefined,
    requestOptions: RevKeenRequestOptions | undefined,
    operation: RevKeenOperationMetadata,
  ): Promise<T>;
}

export type MeteringEvent = Omit<
  UsageEvent,
  "customer_id" | "external_customer_id" | "subscription_id"
> & {
  /** The `id` of a reservation this event replaces, whatever its own quantity is. */
  reservation?: string;
};

export interface ReserveOptions {
  /** How much the job may use at most. On a `count` meter: how many events. */
  quantity: number;
  /** `"included"`: the included allowance. A number: that much usage in the billing period. */
  limit: "included" | number;
  /** Frees the hold if the job never reports back. 1 to 3600; default 300. */
  expires_in_seconds?: number;
}

export type Reservation =
  | {
      allowed: true;
      /** Pass it to `track` as `reservation`, or to `release`. */
      id: string;
      /** What is left under the limit after this hold and all others. */
      available: number;
    }
  | {
      allowed: false;
      id: null;
      available: number;
      reason: "limit_reached" | "no_subscription";
    };

export interface DeliveredEvent {
  event: UsageEvent;
  /** `skipped`: RevKeen kept the event, but no meter counts it. */
  status: "ingested" | "duplicate" | "skipped" | "failed" | "conflict";
  reason?: string;
}

export interface MeteringOptions {
  /** Keep balances and unsent usage here. One primary; Redis Cluster is not supported. */
  redis?: MeteringRedis;
  /** Separates merchants that share one Redis. The API address is always part of the key. */
  namespace?: string;
  /** Usage RevKeen has recorded. */
  onAccepted?: (events: DeliveredEvent[]) => void;
  /** Usage RevKeen refused. It will not be billed. Default: a console warning. */
  onRejected?: (events: DeliveredEvent[]) => void;
  /** Work in the background failed and will be tried again. Default: a console warning. */
  onError?: (error: unknown) => void;
}

/** Use the same form for one customer everywhere: each form has its own local balance. */
export type MeteringCustomerRef = (
  | { customer_id: string; external_customer_id?: never }
  | { external_customer_id: string; customer_id?: never }
) & {
  /** Required when the customer has two subscriptions on one meter. */
  subscription_id?: string;
};

export interface MeterBalance {
  meter_id: string;
  /** The meter's own calculation over the open billing period. */
  used: number;
  /** The included allowance. */
  credited: number;
  /**
   * `credited` less the usage that counts against the allowance. Usage at another
   * price on the meter (a filtered price) and usage in a free trial do not, so
   * this can be more than `credited - used`. Negative once the counted usage
   * passes the allowance.
   */
  balance: number;
  period_start: string;
  period_end: string;
  /** When RevKeen's part of the figure was read. Usage from this Redis is added on top. */
  as_of: string;
  source: "local" | "api";
}

export interface CustomerBenefit {
  benefit_id: string;
  benefit_key: string;
  /** `partial`: a payment is long overdue, and RevKeen has restricted the access. */
  access_level: "full" | "partial";
  expires_at: string | null;
  /** When this was read from RevKeen. */
  as_of: string;
  source: "local" | "api";
}

type SyncBenefit = Omit<CustomerBenefit, "as_of" | "source">;

interface BenefitsAnswer {
  status: "ok" | "customer_not_found";
  customer_id: string | null;
  benefits?: SyncBenefit[];
}

interface HeldBenefits {
  list: SyncBenefit[];
  as_of: string;
  source: "local" | "api";
}

interface SyncMeter {
  meter_id: string;
  slug: string | null;
  event_name: string;
  aggregation: string;
  active: boolean;
  filter_conditions: Array<{
    property: string;
    operator: string;
    value: unknown;
  }>;
  value_key: string | null;
  unique_count_key: string | null;
  local: boolean;
}

interface Settings {
  version: string;
  meters: SyncMeter[];
  benefits: Array<{ benefit_id: string; benefit_key: string }>;
}

interface CustomerId {
  customer_id?: string;
  external_customer_id?: string;
}

interface TotalsItem extends CustomerId {
  subscription_id?: string;
  meter_id: string;
  pending_keys: string[];
  unique_values: string[];
}

type Total =
  | {
      status:
        | "customer_not_found"
        | "no_subscription"
        | "subscription_required";
    }
  | {
      status: "ok";
      customer_id: string;
      subscription_id: string;
      aggregation: string;
      total: string;
      included_used_quantity: string;
      /** Only while a free trial is running. */
      trial_end?: string;
      event_count: number;
      included_quantity: number;
      period_start: string;
      period_end: string;
      recorded_keys: string[];
      counted_values: string[];
    };

interface Changes {
  data: Array<{ customer_id: string; meter_id: string }>;
  cursor: string;
  has_more: boolean;
  reset: boolean;
  benefit_customers: string[];
  benefits_reset: boolean;
  settings_version: string;
  poll_after_seconds: number;
}

/** One queued event. `s` is the local balance it was added to, if any. */
interface Queued {
  s: string;
  e: UsageEvent;
}

interface Outcome extends DeliveredEvent {
  row: string;
  retry: boolean;
}

const MAX_ITEMS = 100;
/** Of the 1,000 keys and values one request may carry; each key can bring a value. */
const MAX_KEYS_PER_ITEM = 400;
const MAX_WEIGHT = 1000;
const MAX_ID_LENGTH = 255;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SEND_BATCH = 100;
const SEND_AFTER_MS = 1000;
const SEND_LOCK_MS = 60_000;
const COLLECT_READS_MS = 5;
const REDIS_TIMEOUT_MS = 1000;
const READ_TIMEOUT_MS = 5000;
const PULL_CHECK_MS = 5000;
const SETTINGS_MS = 30_000;
/** A plan change is not announced, so a balance in use is fetched again this often. */
const REFRESH_MS = 300_000;
/** The first part of a benefit's `stateId`, where a balance has its meter. */
const BENEFITS_ID = "benefits";
/** Not a balance: the one FORGET call that runs at a time. */
const UNSEEN = "unseen";
/**
 * Access can end by the passing of time alone, and nothing is asked while nobody
 * reads. So an older copy is not used while RevKeen can be reached. One in use is
 * fetched again a minute earlier, so that its readers do not wait.
 */
const BENEFITS_MAX_AGE_MS = 300_000;
const BENEFITS_REFRESH_MS = 240_000;
/** After RevKeen failed to answer, use older copies this long before asking again. */
const BENEFITS_RETRY_MS = 10_000;
const MAX_AGE_MS = scripts.HELD_FOR_MS;
/** Announced as changed for this long without a new total: wait for one. */
const MAX_DIRTY_MS = 60_000;
const NONE_MS = 30_000;
const HOLD_SECONDS = 300;
const MAX_HOLD_SECONDS = 3600;
const NO_SUBSCRIPTION: Reservation = {
  allowed: false,
  id: null,
  available: 0,
  reason: "no_subscription",
};
const MAX_BACKOFF_MS = 60_000;

const operation = (
  method: "GET" | "POST",
  path: string,
  operationId: string,
): RevKeenOperationMetadata => ({
  method,
  path,
  operationId,
  idempotent: false,
  requiresIdempotencyKey: false,
});
const SEND = operation("POST", "/usage-events", "usage_events_ingest");
const TOTALS = operation(
  "POST",
  "/usage/sync/totals",
  "usage_sync_totals_read",
);
const GET_SETTINGS = operation(
  "GET",
  "/usage/sync/settings",
  "usage_sync_settings_read",
);
const GET_BENEFITS = operation(
  "POST",
  "/usage/sync/benefits",
  "usage_sync_benefits_read",
);
const CHANGES = operation(
  "GET",
  "/usage/sync/changes",
  "usage_sync_changes_list",
);

class RedisUnavailable extends Error {}

/**
 * Not `instanceof`: an app that loads the package with both `require` and `import`
 * has two copies of the error classes, and the client may use the other one.
 */
const isApiError = (error: unknown): error is RevKeenAPIError =>
  error instanceof Error &&
  typeof (error as Partial<RevKeenAPIError>).status === "number" &&
  "body" in error;

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const iso = (ms: string | number) => new Date(Number(ms)).toISOString();

export function createMetering(
  client: MeteringClient,
  options: MeteringOptions = {},
): Metering {
  return new Metering(client, options);
}

export class Metering {
  private readonly redis: Scripts | null;
  private readonly queue: MemoryQueue | RedisQueue;
  private settings: { value: Settings; at: number } | null = null;
  private loadingSettings: Promise<Settings> | null = null;
  private readonly totals = new Collector<TotalsItem, Total>(
    async (items) =>
      (await this.request<{ data: Total[] }>({ body: { items } }, TOTALS)).data,
    (item) => item.pending_keys.length + item.unique_values.length,
  );
  private readonly benefits = new Collector<CustomerId, BenefitsAnswer>(
    async (customers) =>
      (
        await this.request<{ data: BenefitsAnswer[] }>(
          { body: { customers } },
          GET_BENEFITS,
        )
      ).data,
  );
  private readonly loading = new Map<string, Promise<unknown>>();
  private sendTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private nextPull = 0;
  private benefitsRetryAt = 0;
  private closed = false;
  /** "<S>\n<reservation or "">": usage sent without Redis, which its copies do not show yet. */
  private readonly unseen = new Set<string>();

  constructor(
    private readonly client: MeteringClient,
    private readonly options: MeteringOptions,
  ) {
    const host = client.baseUrl.replace(/^https?:\/\//, "");
    this.redis = options.redis
      ? new Scripts(
          options.redis,
          `revkeen:v1:${host}:${options.namespace ?? ""}:`,
        )
      : null;
    this.queue = this.redis ? new RedisQueue(this.redis) : new MemoryQueue();
    // Send what a stopped process left behind.
    if (this.redis) this.sendSoon(0);
  }

  customer(ref: MeteringCustomerRef): MeteringCustomer {
    if (!ref.customer_id === !ref.external_customer_id) {
      throw new RevKeenError(
        "Pass exactly one of customer_id and external_customer_id.",
      );
    }
    // Checked here because one bad ID would fail a request shared with other customers.
    const external = ref.external_customer_id?.trim();
    if (
      external !== undefined &&
      (external === "" || external.length > MAX_ID_LENGTH)
    ) {
      throw new RevKeenError(
        `external_customer_id must have 1 to ${MAX_ID_LENGTH} characters.`,
      );
    }
    for (const field of ["customer_id", "subscription_id"] as const) {
      if (ref[field] !== undefined && !UUID.test(ref[field]))
        throw new RevKeenError(`${field} must be a UUID.`);
    }
    return new MeteringCustomer(
      this,
      external === undefined
        ? ref
        : ({ ...ref, external_customer_id: external } as MeteringCustomerRef),
    );
  }

  /** Resolves when no usage is waiting. Call it before a serverless function stops. */
  async flush(): Promise<void> {
    const deadline = Date.now() + SEND_LOCK_MS;
    while (!(await this.sendAll())) {
      if (Date.now() > deadline) {
        throw new RevKeenError(
          "Another process is still sending usage. Nothing is lost; it stays queued.",
        );
      }
      await pause(50);
    }
  }

  /** Send what is waiting and stop. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.sendTimer) clearTimeout(this.sendTimer);
    this.sendTimer = null;
    await this.flush();
  }

  /** @internal */
  async track(ref: MeteringCustomerRef, input: MeteringEvent): Promise<void> {
    if (this.closed) throw new RevKeenError("This metering client is closed.");
    // RevKeen trims the key and answers with the trimmed one.
    const key = input.idempotency_key?.trim();
    if (!key)
      throw new RevKeenError(
        "idempotency_key is required: it stops an event from being billed twice.",
      );
    if (input.quantity !== undefined && !Number.isFinite(input.quantity)) {
      throw new RevKeenError("quantity must be a finite number.");
    }
    const { reservation, ...fields } = input;
    const hold =
      reservation === undefined ? "" : parseHoldId(reservation).entry;
    const event: UsageEvent = { ...fields, ...ref, idempotency_key: key };

    if (this.queue instanceof MemoryQueue) {
      this.queue.push({ s: "", e: event });
      return this.sendSoon();
    }
    let s = "";
    try {
      // RevKeen cannot be asked about a longer key, so it could never be settled.
      const part =
        key.length > MAX_ID_LENGTH
          ? null
          : matchEvent((await this.getSettings()).meters, event);
      if (part) s = stateId(part.meter.meter_id, ref);
      await this.queue.push(
        { s, e: event },
        part,
        `${ref.customer_id ?? ""}|${ref.external_customer_id ?? ""}`,
        hold,
      );
    } catch {
      // Redis is down, or RevKeen's settings were never read: send it now. If
      // Redis did take it, the same idempotency key keeps it from counting twice.
      let sent = false;
      let outcome: Outcome;
      try {
        [outcome] = await this.deliver([JSON.stringify({ s: "", e: event })]);
        sent = !outcome.retry;
      } finally {
        // Also when the answer was lost: RevKeen may have recorded it. The hold
        // stays then, because the caller sends the event again.
        if (s) {
          this.unseen.add(`${s}\n${sent ? hold : ""}`);
          this.sendSoon();
        }
      }
      if (outcome.retry)
        throw new RevKeenError(
          outcome.reason ?? "RevKeen could not record this event.",
        );
      this.report([outcome]);
      return;
    }
    this.sendSoon();
    this.pullSoon();
  }

  /** @internal */
  async meter(
    ref: MeteringCustomerRef,
    selector: string,
  ): Promise<MeterBalance | null> {
    const meter = await this.findMeter(selector);
    const id = stateId(meter.meter_id, ref);
    if (!this.redis || !meter.local) return this.readFromApi(ref, meter);
    try {
      const local = await this.readLocal(id, meter);
      if (local === null) return null;
      this.pullSoon();
      if (local?.fresh) {
        if (local.refresh) this.load(id).catch((error) => this.fail(error));
        return local.balance;
      }
      let total: Total;
      try {
        total = await this.load(id);
      } catch (error) {
        if (error instanceof RedisUnavailable || !local) throw error;
        return local.balance; // RevKeen is down: `as_of` says how old it is.
      }
      if (total.status !== "ok") return toBalance(meter, total, Date.now());
      const loaded = await this.readLocal(id, meter);
      return loaded?.balance ?? toBalance(meter, total, Date.now());
    } catch (error) {
      if (error instanceof RedisUnavailable)
        return this.readFromApi(ref, meter);
      throw error;
    }
  }

  /**
   * Apply a webhook event that `constructEvent` has checked. A
   * `customer.state_changed` reads the customer's benefits and balances again,
   * so that events arriving out of order cannot bring an old state back. Other
   * events, and customers this Redis does not hold, are ignored. Never throws:
   * a change it could not apply is found within about 30 seconds.
   */
  async applyWebhook(event: { type: string; data: unknown }): Promise<void> {
    if (
      !this.redis ||
      !/^(billing\.)?customer\.state_changed$/.test(event.type)
    )
      return;
    try {
      const data = event.data as Record<string, unknown>;
      // Some endpoints still receive the older format: no wrapper, camelCase.
      const state = (
        typeof data.object === "object" ? data.object : data
      ) as Record<string, unknown>;
      const customer = state.id ?? state.customer_id ?? state.customerId;
      await this.redis.run("CHANGED", String(customer));
      await this.loadDirty();
    } catch (error) {
      this.fail(error);
    }
  }

  /** @internal */
  async benefit(
    ref: MeteringCustomerRef,
    selector: string,
  ): Promise<CustomerBenefit | null> {
    const { benefit_id } = await this.findSetting(
      "benefit",
      selector,
      (settings) =>
        settings.benefits.find((benefit) => benefit.benefit_id === selector) ??
        settings.benefits.find((benefit) => benefit.benefit_key === selector),
    );
    const { list, as_of, source } = await this.readBenefits(ref);
    const benefit = list.find((held) => held.benefit_id === benefit_id);
    return benefit && !hasExpired(benefit)
      ? { ...benefit, as_of, source }
      : null;
  }

  /** @internal */
  async reserve(
    ref: MeteringCustomerRef,
    selector: string,
    { quantity, limit, expires_in_seconds = HOLD_SECONDS }: ReserveOptions,
  ): Promise<Reservation> {
    if (!this.redis) throw new RevKeenError("reserve needs the redis option.");
    if (!(Number.isFinite(quantity) && quantity > 0)) {
      throw new RevKeenError("quantity must be a number above 0.");
    }
    if (limit !== "included" && !(Number.isFinite(limit) && limit >= 0)) {
      throw new RevKeenError('limit must be "included" or a number from 0.');
    }
    if (!(expires_in_seconds >= 1 && expires_in_seconds <= MAX_HOLD_SECONDS)) {
      throw new RevKeenError(
        `expires_in_seconds must be from 1 to ${MAX_HOLD_SECONDS}.`,
      );
    }
    const meter = await this.findMeter(selector);
    if (!meter.local || !["sum", "count"].includes(meter.aggregation)) {
      throw new RevKeenError(
        `'${selector}' cannot be reserved. Only sum and count meters without a value formula or a filtered price can.`,
      );
    }
    const s = stateId(meter.meter_id, ref);
    const entry = `${randomUUID()}|${quantity}`;
    try {
      let local = await this.readLocal(s, meter);
      this.pullSoon();
      // A second round is needed only if the balance was dropped in between.
      for (let round = 0; round < 2 && local !== null; round++) {
        if (!local?.fresh || local.refresh) {
          const total = await this.load(s).catch((error) => {
            // RevKeen is down: a copy of up to five minutes old still counts.
            if (error instanceof RedisUnavailable || !local || local.refresh)
              throw error;
          });
          if (total && !toBalance(meter, total, Date.now()))
            return NO_SUBSCRIPTION;
        }
        const held = (await this.redis.run(
          "RESERVE",
          s,
          entry,
          String(quantity),
          limit === "included" ? "" : String(limit),
          String(expires_in_seconds * 1000),
        )) as [number, string] | null;
        if (held) {
          const available = Math.max(0, Number(held[1]));
          return held[0] === 1
            ? { allowed: true, id: holdId(s, entry), available }
            : { allowed: false, id: null, available, reason: "limit_reached" };
        }
        local = undefined;
      }
      if (local === null) return NO_SUBSCRIPTION;
    } catch (error) {
      if (!(error instanceof RedisUnavailable)) throw error;
      throw new RevKeenError(`The limit cannot be checked. ${error.message}`);
    }
    throw new RevKeenError("The balance changed too often to reserve on it.");
  }

  /** @internal */
  async release(id: string): Promise<void> {
    const { s, entry } = parseHoldId(id);
    try {
      await this.redis?.run("FREE", s, entry);
    } catch (error) {
      this.fail(error); // It expires by itself.
    }
  }

  /** @internal */
  async warmup(ref: MeteringCustomerRef, selectors?: string[]): Promise<void> {
    if (!this.redis) return;
    const settings = await this.getSettings();
    const meters = selectors
      ? await Promise.all(selectors.map((selector) => this.findMeter(selector)))
      : settings.meters.filter((meter) => meter.active);
    await Promise.all([
      ...meters
        .filter((meter) => meter.local)
        .map((meter) => this.load(stateId(meter.meter_id, ref))),
      ...(!selectors && settings.benefits.length > 0
        ? [
            this.loadBenefits(benefitsId(ref)).catch((error) => {
              // Balances need no `customers:read`; `benefit` says so when it is used.
              if (!isApiError(error) || error.status !== 403) throw error;
            }),
          ]
        : []),
    ]);
  }

  // --- Settings ------------------------------------------------------------

  private async getSettings(): Promise<Settings> {
    if (this.settings && Date.now() - this.settings.at < SETTINGS_MS)
      return this.settings.value;
    this.loadingSettings ??= this.loadSettings().finally(() => {
      this.loadingSettings = null;
    });
    return this.loadingSettings;
  }

  private async loadSettings(force = false): Promise<Settings> {
    try {
      const stored =
        !force && this.redis
          ? ((await this.redis.run("SETTINGS", "")) as string)
          : "";
      const value = stored
        ? (JSON.parse(stored) as Settings)
        : await this.request<Settings>(undefined, GET_SETTINGS);
      if (!stored && this.redis)
        await this.redis.run("SETTINGS", JSON.stringify(value));
      this.settings = { value, at: Date.now() };
      return value;
    } catch (error) {
      if (this.settings && !force) return this.settings.value;
      if (error instanceof RedisUnavailable) {
        const value = await this.request<Settings>(undefined, GET_SETTINGS);
        this.settings = { value, at: Date.now() };
        return value;
      }
      throw error;
    }
  }

  private findMeter(selector: string): Promise<SyncMeter> {
    return this.findSetting(
      "meter",
      selector,
      (settings) =>
        settings.meters.find((meter) => meter.meter_id === selector) ??
        settings.meters.find((meter) => meter.slug === selector),
    );
  }

  private async findSetting<T>(
    kind: "meter" | "benefit",
    selector: string,
    find: (settings: Settings) => T | undefined,
  ): Promise<T> {
    let found = find(await this.getSettings());
    if (!found && Date.now() - (this.settings?.at ?? 0) > 1000)
      found = find(await this.loadSettings(true));
    if (!found)
      throw new RevKeenError(
        `No ${kind} with the ${kind === "meter" ? "slug" : "key"} or ID '${selector}'.`,
      );
    return found;
  }

  // --- Balances ------------------------------------------------------------

  private async readFromApi(
    ref: MeteringCustomerRef,
    meter: SyncMeter,
  ): Promise<MeterBalance | null> {
    const at = Date.now();
    const total = await this.totals.fetch({
      ...ref,
      meter_id: meter.meter_id,
      pending_keys: [],
      unique_values: [],
    });
    return toBalance(meter, total, at);
  }

  /** null: nothing to show. undefined: not loaded. */
  private async readLocal(id: string, meter: SyncMeter) {
    await this.forgetUnseen();
    const [
      loaded,
      cur,
      credited,
      start,
      end,
      ,
      asOf,
      dirtyAt,
      none,
      ,
      now,
      counted,
    ] = (await this.redis!.run("READ", id)) as Array<string | null>;
    if (none) return null;
    // `counted` is null when only a new total from RevKeen can tell what is left.
    if (!loaded || counted === null) return undefined;
    const age = Number(now) - Number(asOf);
    const ended = Number(now) >= Number(end);
    return {
      balance: {
        meter_id: meter.meter_id,
        used: Number(cur),
        credited: Number(credited),
        balance: Number(credited) - Number(counted),
        period_start: iso(start!),
        period_end: iso(end!),
        as_of: iso(asOf!),
        source: "local",
      } satisfies MeterBalance as MeterBalance,
      refresh: age > REFRESH_MS,
      fresh:
        age < MAX_AGE_MS &&
        !(dirtyAt && Number(now) - Number(dirtyAt) > MAX_DIRTY_MS) &&
        !(ended && (Number(asOf) < Number(end) || age > SETTINGS_MS)),
    };
  }

  /**
   * After usage was sent without Redis, drop the balances it belongs to, so that
   * every server asks RevKeen for them again, and free the holds it replaced.
   */
  private async forgetUnseen(): Promise<void> {
    while (this.unseen.size > 0 || this.loading.has(UNSEEN)) {
      await this.once(UNSEEN, async () => {
        const batch = [...this.unseen].slice(0, MAX_ITEMS);
        // Removed first: usage sent while this runs must be added again.
        for (const entry of batch) this.unseen.delete(entry);
        try {
          await this.redis!.run(
            "FORGET",
            ...batch.flatMap((entry) => {
              const end = entry.lastIndexOf("\n");
              return [entry.slice(0, end), entry.slice(end + 1)];
            }),
          );
        } catch (error) {
          for (const entry of batch) this.unseen.add(entry);
          throw error;
        }
      });
    }
  }

  /** Fetch RevKeen's total and put the events it does not include yet on top. */
  private load(id: string): Promise<Total> {
    return this.once(id, () => this.loadOnce(id));
  }

  private once<T>(id: string, run: () => Promise<T>): Promise<T> {
    let running = this.loading.get(id) as Promise<T> | undefined;
    if (!running) {
      running = run().finally(() => this.loading.delete(id));
      this.loading.set(id, running);
    }
    return running;
  }

  private async loadOnce(id: string): Promise<Total> {
    const redis = this.redis!;
    for (;;) {
      const [[gen, chg, at, keys, values]] = (await redis.run(
        "BEGIN",
        String(MAX_KEYS_PER_ITEM),
        id,
      )) as Array<[string, string, string, string[], string[]]>;
      const total = await this.totals.fetch({
        ...parseStateId(id),
        pending_keys: keys,
        unique_values: values,
      });
      if (total.status !== "ok") {
        await redis.run(
          "NONE",
          id,
          String(total.status === "subscription_required" ? 0 : NONE_MS),
        );
        return total;
      }
      await redis.run(
        "APPLY",
        id,
        gen,
        chg,
        at,
        total.aggregation,
        total.total,
        String(total.event_count),
        String(total.included_quantity),
        String(Date.parse(total.period_start)),
        String(Date.parse(total.period_end)),
        total.subscription_id,
        total.customer_id,
        total.included_used_quantity,
        total.trial_end ? String(Date.parse(total.trial_end)) : "",
        String(total.recorded_keys.length),
        ...total.recorded_keys,
        ...total.counted_values,
      );
      // A long backlog that RevKeen has recorded is settled a part at a time.
      if (keys.length < MAX_KEYS_PER_ITEM || total.recorded_keys.length === 0)
        return total;
    }
  }

  // --- Benefits ------------------------------------------------------------

  private async readBenefits(ref: MeteringCustomerRef): Promise<HeldBenefits> {
    const { redis } = this;
    if (!redis) return this.benefitsFromApi(ref);
    const id = benefitsId(ref);
    const readLocal = async () => {
      const [loaded, , , , , , asOf, dirtyAt, none, benefits, now] =
        (await redis.run("READ", id)) as Array<string | null>;
      if (!none && !loaded) return undefined;
      const held: HeldBenefits = {
        list: none ? [] : (JSON.parse(benefits!) as SyncBenefit[]),
        as_of: iso(none ? now! : asOf!),
        source: "local",
      };
      const age = none ? 0 : Number(now) - Number(asOf);
      return {
        held,
        refresh: age > BENEFITS_REFRESH_MS,
        // One that has run out may hide another way the customer holds the same benefit.
        fresh:
          age < BENEFITS_MAX_AGE_MS &&
          !(dirtyAt && Number(now) - Number(dirtyAt) > MAX_DIRTY_MS) &&
          !held.list.some(hasExpired),
      };
    };
    try {
      const local = await readLocal();
      this.pullSoon();
      const failing = Date.now() < this.benefitsRetryAt;
      if (local && (local.fresh || failing)) {
        if (local.refresh && !failing)
          this.loadBenefits(id).catch((error) => this.fail(error));
        return local.held;
      }
      let loaded: HeldBenefits;
      try {
        loaded = await this.loadBenefits(id);
      } catch (error) {
        if (error instanceof RedisUnavailable || !local) throw error;
        // RevKeen is down: `as_of` says how old it is, and the next reads do not wait.
        this.benefitsRetryAt = Date.now() + BENEFITS_RETRY_MS;
        return local.held;
      }
      return (await readLocal())?.held ?? loaded;
    } catch (error) {
      if (error instanceof RedisUnavailable) return this.benefitsFromApi(ref);
      throw error;
    }
  }

  private async benefitsFromApi(
    ref: MeteringCustomerRef,
  ): Promise<HeldBenefits> {
    const as_of = iso(Date.now());
    const { subscription_id: _, ...customer } = ref;
    const { benefits } = await this.benefits.fetch(customer);
    return { list: benefits ?? [], as_of, source: "api" };
  }

  private loadBenefits(id: string): Promise<HeldBenefits> {
    return this.once(id, async () => {
      const redis = this.redis!;
      const [[gen, chg, at]] = (await redis.run("BEGIN", "1", id)) as Array<
        [string, string, string]
      >;
      const { meter_id: _, ...customer } = parseStateId(id);
      const answer = await this.benefits.fetch(customer);
      const list = answer.benefits ?? [];
      if (answer.status === "ok")
        await redis.run(
          "BENEFITS",
          id,
          gen,
          chg,
          at,
          answer.customer_id!,
          JSON.stringify(list),
        );
      else await redis.run("NONE", id, String(NONE_MS));
      return { list, as_of: iso(at), source: "api" };
    });
  }

  private request<T>(
    options: Record<string, unknown> | undefined,
    op: RevKeenOperationMetadata,
  ): Promise<T> {
    return this.client.requestData<T>(
      options,
      {
        connectTimeout: READ_TIMEOUT_MS,
        readTimeout: READ_TIMEOUT_MS,
        retry: { maxAttempts: 1 },
      },
      op,
    );
  }

  // --- Changes made elsewhere ----------------------------------------------

  /** One process at a time asks RevKeen what changed; the rest see it in Redis. */
  private pullSoon(): void {
    if (Date.now() < this.nextPull) return;
    this.nextPull = Date.now() + PULL_CHECK_MS;
    this.pull().catch((error) => this.fail(error));
  }

  private async pull(): Promise<void> {
    const redis = this.redis!;
    let cursor = (await redis.run("PULL", String(SETTINGS_MS))) as string | 0;
    if (cursor === 0) return;
    for (let more = true; more; ) {
      const page: Changes = await this.request<Changes>(
        cursor ? { query: { cursor } } : undefined,
        CHANGES,
      );
      const settings = this.settings?.value;
      if (settings?.version !== page.settings_version)
        await this.loadSettings(true);
      // Without a cursor there is no telling what was missed since a balance was read.
      const pairs = [
        ...page.data.map((change) => [
          change.customer_id,
          `${change.meter_id}|`,
        ]),
        // Their subscription may have changed, and the allowance with it.
        ...page.benefit_customers.map((customer) => [customer, ""]),
      ];
      await redis.run(
        "FEED",
        page.cursor,
        page.reset || page.benefits_reset || !cursor ? "1" : "0",
        String(scripts.HELD_FOR_MS),
        String(pairs.length),
        ...pairs.flat(),
      );
      cursor = page.cursor;
      more = page.has_more;
    }
    await this.loadDirty();
  }

  private async loadDirty(): Promise<void> {
    const redis = this.redis!;
    for (;;) {
      const ids =
        ((await redis.run("DIRTY", String(MAX_ITEMS))) as string[]) ?? [];
      if (ids.length === 0) return;
      const results = await Promise.allSettled(
        ids.map(
          (id): Promise<unknown> =>
            id.startsWith(`${BENEFITS_ID}|`)
              ? this.loadBenefits(id)
              : this.load(id),
        ),
      );
      const failed = ids.filter((_, i) => results[i].status === "rejected");
      if (failed.length > 0) {
        await redis.run("REDIRTY", ...failed);
        throw (
          results.find(
            (result) => result.status === "rejected",
          ) as PromiseRejectedResult
        ).reason;
      }
    }
  }

  // --- Sending usage -------------------------------------------------------

  private sendSoon(after = SEND_AFTER_MS): void {
    if (this.sendTimer || this.closed) return;
    this.sendTimer = setTimeout(() => {
      this.sendTimer = null;
      this.sendAll().then(
        (done) => {
          this.failures = 0;
          if (!done) this.sendSoon();
        },
        (error) => {
          this.failures += 1;
          const wait = isApiError(error)
            ? (error.rateLimit.retryAfterSeconds ?? 0) * 1000
            : 0;
          this.sendSoon(
            Math.max(
              wait,
              Math.min(MAX_BACKOFF_MS, SEND_AFTER_MS * 2 ** this.failures),
            ),
          );
          if (this.failures === 1) this.fail(error);
        },
      );
    }, after);
    // Usage in Redis outlives this process, so it need not keep the process alive.
    if (this.redis) this.sendTimer.unref?.();
  }

  /** false: another process is sending part of it. */
  private async sendAll(): Promise<boolean> {
    await this.forgetUnseen();
    const results = await Promise.allSettled(
      Array.from({ length: scripts.SHARDS }, (_, shard) =>
        this.sendShard(shard),
      ),
    );
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
    return results.every(
      (result) => (result as PromiseFulfilledResult<boolean>).value,
    );
  }

  /** One customer's events stay in one shard, and a shard is sent in order: a `last` meter needs it. */
  private async sendShard(shard: number): Promise<boolean> {
    // Its own token each time: flush() and the timer can run at once in one process.
    const token = randomUUID();
    for (;;) {
      const rows = await this.queue.take(shard, token);
      if (rows === null) return false;
      if (rows.length === 0) return true;
      let outcomes: Outcome[];
      try {
        outcomes = await this.deliver(rows);
      } catch (error) {
        await this.queue.unlock(shard, token);
        throw error;
      }
      const done = outcomes.filter((outcome) => !outcome.retry);
      const kept = await this.queue.settle(shard, token, rows.length, outcomes);
      // Not kept: this process was too slow, and another one is sending the same events.
      if (kept) this.report(done);
      // RevKeen already counts a duplicate, so a balance read before it may count it twice:
      // read those balances again now, not at the next sync.
      if (kept && done.some((outcome) => outcome.status === "duplicate"))
        await this.loadDirty().catch((error) => this.fail(error));
      if (done.length < outcomes.length) {
        await this.queue.unlock(shard, token);
        throw new RevKeenError(
          outcomes.find((outcome) => outcome.retry)?.reason ??
            "RevKeen could not record usage.",
        );
      }
    }
  }

  private async deliver(rows: string[]): Promise<Outcome[]> {
    const events = rows.map((row) => parseRow(row).e);
    let results: Array<{
      index: number;
      status: DeliveredEvent["status"];
      reason?: string;
      retryable?: boolean;
    }>;
    try {
      ({ data: results } = await this.client.requestData<{
        data: typeof results;
      }>({ body: { events } }, undefined, SEND));
    } catch (error) {
      if (!isApiError(error)) throw error;
      const data = (error.body as { data?: typeof results } | null)?.data;
      if (Array.isArray(data)) {
        results = data; // Every event failed; each says why.
      } else if ([400, 413, 422].includes(error.status)) {
        // The request itself was refused. Find the event it was refused for.
        if (rows.length === 1)
          return [
            {
              row: rows[0],
              event: events[0],
              status: "failed",
              reason: error.message,
              retry: false,
            },
          ];
        const half = Math.ceil(rows.length / 2);
        return [
          ...(await this.deliver(rows.slice(0, half))),
          ...(await this.deliver(rows.slice(half))),
        ];
      } else {
        throw error;
      }
    }
    const byIndex = new Map(results.map((result) => [result.index, result]));
    return rows.map((row, index) => {
      const result = byIndex.get(index);
      // No answer for an event is not a refusal: send it again.
      if (!result)
        return { row, event: events[index], status: "failed", retry: true };
      return {
        row,
        event: events[index],
        status: result.status,
        ...(result.reason ? { reason: result.reason } : {}),
        retry: result.status === "failed" && result.retryable === true,
      };
    });
  }

  private report(outcomes: Outcome[]): void {
    const [accepted, rejected]: [DeliveredEvent[], DeliveredEvent[]] = [[], []];
    for (const { event, status, reason } of outcomes) {
      (status === "failed" || status === "conflict" ? rejected : accepted).push(
        { event, status, ...(reason ? { reason } : {}) },
      );
    }
    try {
      if (accepted.length > 0) this.options.onAccepted?.(accepted);
      if (rejected.length > 0) {
        if (this.options.onRejected) this.options.onRejected(rejected);
        else
          console.warn(
            `RevKeen refused ${rejected.length} usage event(s), which will not be billed. First reason: ${rejected[0].reason}`,
          );
      }
    } catch (error) {
      this.fail(error);
    }
  }

  private fail(error: unknown): void {
    if (this.options.onError) this.options.onError(error);
    else
      console.warn(
        "RevKeen metering will try again:",
        error instanceof Error ? error.message : error,
      );
  }
}

export class MeteringCustomer {
  constructor(
    private readonly metering: Metering,
    private readonly ref: MeteringCustomerRef,
  ) {}

  /** The balance on a meter, by slug or ID. null when the customer has no subscription that counts it. */
  meter(selector: string): Promise<MeterBalance | null> {
    return this.metering.meter(this.ref, selector);
  }

  /**
   * A benefit the customer has now, by key or ID, or null. Needs an API key that
   * holds `customers:read`. A change at RevKeen shows within about 30 seconds.
   */
  benefit(selector: string): Promise<CustomerBenefit | null> {
    return this.metering.benefit(this.ref, selector);
  }

  /**
   * Record usage. It shows in `meter` at once and is sent to RevKeen within about a
   * second. While Redis is down it is sent at once, and shows when Redis is back.
   */
  track(event: MeteringEvent): Promise<void> {
    return this.metering.track(this.ref, event);
  }

  /**
   * Hold a quantity before an expensive job. `allowed` is false when it does not
   * fit under the limit next to recorded usage and every other hold. Throws when
   * the limit cannot be checked, such as when Redis is down.
   */
  reserve(selector: string, options: ReserveOptions): Promise<Reservation> {
    return this.metering.reserve(this.ref, selector, options);
  }

  /** Give a reservation back when the job did not run. */
  release(reservationId: string): Promise<void> {
    return this.metering.release(reservationId);
  }

  /**
   * Read balances from RevKeen now, before the first request or after a plan
   * change. Without `meters` it reads every meter, and the benefits.
   */
  warmup(meters?: string[]): Promise<void> {
    return this.metering.warmup(this.ref, meters);
  }
}

// --- Matching an event to a meter, as RevKeen does on arrival ---------------

interface Part {
  meter: SyncMeter;
  quantity: number;
  unique: string;
}

/** null: RevKeen will not count it, or only RevKeen can tell. */
function matchEvent(meters: SyncMeter[], event: UsageEvent): Part | null {
  const properties = (event.metadata ?? {}) as Record<string, unknown>;
  const meterId = event.meter_id?.trim();
  const name = event.name?.trim();
  const candidates = meterId
    ? meters.filter((meter) => meter.meter_id === meterId)
    : meters.filter(
        (meter) =>
          meter.active &&
          meter.event_name === name &&
          matchesFilters(properties, meter),
      );
  if (candidates.length !== 1 || !candidates[0].local) return null;
  const [meter] = candidates;
  const valueKey = meter.value_key?.trim();
  const quantity = valueKey ? properties[valueKey] : (event.quantity ?? 1);
  if (typeof quantity !== "number" || !Number.isFinite(quantity)) return null;
  const unique = meter.unique_count_key
    ? properties[meter.unique_count_key]
    : null;
  return {
    meter,
    quantity,
    // Postgres reads a property as text, and an object as its JSON.
    unique:
      unique === undefined || unique === null
        ? ""
        : typeof unique === "object"
          ? JSON.stringify(unique)
          : String(unique),
  };
}

function matchesFilters(
  properties: Record<string, unknown>,
  meter: SyncMeter,
): boolean {
  return meter.filter_conditions.every(
    ({ property, operator: is, value: wanted }) => {
      if (!Object.prototype.hasOwnProperty.call(properties, property))
        return false;
      const value = properties[property];
      switch (is) {
        case "eq":
          return value === wanted;
        case "neq":
          return value !== wanted;
        case "gt":
          return typeof value === "number" && value > Number(wanted);
        case "gte":
          return typeof value === "number" && value >= Number(wanted);
        case "lt":
          return typeof value === "number" && value < Number(wanted);
        case "lte":
          return typeof value === "number" && value <= Number(wanted);
        case "in":
          return Array.isArray(wanted) && wanted.includes(String(value));
        case "not_in":
          return Array.isArray(wanted) && !wanted.includes(String(value));
        case "contains":
          return typeof value === "string" && value.includes(String(wanted));
        default:
          return false;
      }
    },
  );
}

function toBalance(
  meter: SyncMeter,
  total: Total,
  at: number,
): MeterBalance | null {
  if (total.status === "subscription_required") {
    throw new RevKeenError(
      "This customer has several subscriptions on this meter. Pass subscription_id.",
    );
  }
  if (total.status !== "ok") return null;
  const used = Number(total.total);
  return {
    meter_id: meter.meter_id,
    used,
    credited: total.included_quantity,
    balance: total.included_quantity - Number(total.included_used_quantity),
    period_start: total.period_start,
    period_end: total.period_end,
    as_of: iso(at),
    source: "api",
  };
}

function stateId(meterId: string, ref: MeteringCustomerRef): string {
  const customer = ref.customer_id
    ? `i:${ref.customer_id}`
    : `e:${ref.external_customer_id}`;
  return `${meterId}|${ref.subscription_id ?? ""}|${customer}`;
}

/** Benefits belong to the customer, so `subscription_id` makes no second copy. */
const benefitsId = (ref: MeteringCustomerRef) =>
  stateId(BENEFITS_ID, { ...ref, subscription_id: undefined });

function parseStateId(
  id: string,
): Omit<TotalsItem, "pending_keys" | "unique_values"> {
  const [, meter, subscription, kind, customer] =
    /^([^|]*)\|([^|]*)\|([ie]):([\s\S]*)$/.exec(id)!;
  return {
    meter_id: meter,
    ...(subscription ? { subscription_id: subscription } : {}),
    ...(kind === "i"
      ? { customer_id: customer }
      : { external_customer_id: customer }),
  };
}

const hasExpired = ({ expires_at }: SyncBenefit) =>
  expires_at !== null && Date.parse(expires_at) <= Date.now();

const holdId = (s: string, entry: string) =>
  Buffer.from(`${s}\n${entry}`).toString("base64url");

function parseHoldId(id: string): { s: string; entry: string } {
  const text = Buffer.from(String(id), "base64url").toString();
  const at = text.lastIndexOf("\n");
  if (at < 0) throw new RevKeenError("This is not the id of a reservation.");
  return { s: text.slice(0, at), entry: text.slice(at + 1) };
}

/** A Redis row is "<seq> <json>"; a memory row is only the JSON. */
const parseRow = (row: string) =>
  JSON.parse(row.slice(row.indexOf("{"))) as Queued;

/** Reads made within a few milliseconds of each other share one request. */
class Collector<Item, Result> {
  private waiting: Array<{
    item: Item;
    resolve: (result: Result) => void;
    reject: (error: unknown) => void;
  }> = [];

  constructor(
    /** Answers in the order of the items. */
    private readonly send: (items: Item[]) => Promise<Result[]>,
    private readonly weigh: (item: Item) => number = () => 0,
  ) {}

  fetch(item: Item): Promise<Result> {
    return new Promise((resolve, reject) => {
      this.waiting.push({ item, resolve, reject });
      if (this.waiting.length === 1)
        setTimeout(() => void this.sendWaiting(), COLLECT_READS_MS);
    });
  }

  private async sendWaiting(): Promise<void> {
    const batches: (typeof this.waiting)[] = [];
    let weight = Infinity;
    for (const entry of this.waiting.splice(0)) {
      const own = this.weigh(entry.item);
      if (
        weight + own > MAX_WEIGHT ||
        batches[batches.length - 1].length === MAX_ITEMS
      ) {
        batches.push([]);
        weight = 0;
      }
      batches[batches.length - 1].push(entry);
      weight += own;
    }
    await Promise.all(
      batches.map(async (batch) => {
        try {
          const results = await this.send(batch.map((entry) => entry.item));
          batch.forEach((entry, i) => entry.resolve(results[i]));
        } catch (error) {
          for (const entry of batch) entry.reject(error);
        }
      }),
    );
  }
}

// --- Queues -----------------------------------------------------------------

class MemoryQueue {
  private rows: string[] = [];
  private busy = false;

  push(entry: Queued): void {
    this.rows.push(JSON.stringify(entry));
  }

  async take(shard: number, _token: string): Promise<string[] | null> {
    if (shard !== 0) return [];
    if (this.busy) return null;
    const rows = this.rows.slice(0, SEND_BATCH);
    this.busy = rows.length > 0;
    return rows;
  }

  async settle(
    _shard: number,
    _token: string,
    taken: number,
    outcomes: Outcome[],
  ): Promise<boolean> {
    this.rows.splice(
      0,
      taken,
      ...outcomes
        .filter((outcome) => outcome.retry)
        .map((outcome) => outcome.row),
    );
    this.busy = false;
    return true;
  }

  async unlock(_shard: number, _token: string): Promise<void> {
    this.busy = false;
  }
}

class RedisQueue {
  constructor(private readonly redis: Scripts) {}

  async push(
    entry: Queued,
    part: Part | null,
    customer: string,
    hold: string,
  ): Promise<void> {
    const shard =
      createHash("sha1").update(customer).digest()[0] % scripts.SHARDS;
    await this.redis.run(
      "TRACK",
      String(shard),
      entry.e.idempotency_key,
      entry.s,
      part?.meter.aggregation ?? "",
      String(part?.quantity ?? 0),
      part?.unique ?? "",
      JSON.stringify(entry),
      hold,
    );
  }

  async take(shard: number, token: string): Promise<string[] | null> {
    const rows = await this.redis.run(
      "TAKE",
      String(shard),
      token,
      String(SEND_LOCK_MS),
      String(SEND_BATCH),
    );
    return rows === 0 ? null : (rows as string[]);
  }

  async settle(
    shard: number,
    token: string,
    taken: number,
    outcomes: Outcome[],
  ): Promise<boolean> {
    const again = outcomes
      .filter((outcome) => outcome.retry)
      .map((outcome) => outcome.row);
    const done = outcomes.flatMap(({ row, event, status, retry }) => {
      const { s } = parseRow(row);
      if (retry || !s) return [];
      const outcome =
        status === "ingested" || status === "duplicate" ? status : "refused";
      return [
        outcome,
        s,
        event.idempotency_key,
        row.slice(0, row.indexOf(" ")),
      ];
    });
    return (
      (await this.redis.run(
        "SETTLE",
        String(shard),
        token,
        String(taken),
        String(again.length),
        ...again,
        ...done,
      )) === 1
    );
  }

  async unlock(shard: number, token: string): Promise<void> {
    await this.redis.run("UNLOCK", String(shard), token);
  }
}

type ScriptName = Exclude<keyof typeof scripts, "SHARDS" | "HELD_FOR_MS">;

/** Runs a script by its hash, with a time limit: a client can wait for a lost connection for minutes. */
class Scripts {
  private readonly shas = new Map<ScriptName, string>();
  private downUntil = 0;

  constructor(
    private readonly redis: MeteringRedis,
    private readonly prefix: string,
  ) {}

  async run(name: ScriptName, ...args: string[]): Promise<unknown> {
    if (Date.now() < this.downUntil)
      throw new RedisUnavailable("Redis did not answer a moment ago.");
    let sha = this.shas.get(name);
    if (!sha) {
      sha = createHash("sha1").update(scripts[name]).digest("hex");
      this.shas.set(name, sha);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.redis
          .evalsha(sha, 0, this.prefix, ...args)
          .catch((error: Error) => {
            if (!String(error?.message).includes("NOSCRIPT")) throw error;
            return this.redis.eval(scripts[name], 0, this.prefix, ...args);
          }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`no answer in ${REDIS_TIMEOUT_MS} ms`)),
            REDIS_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      this.downUntil = Date.now() + REDIS_TIMEOUT_MS;
      throw new RedisUnavailable(`Redis: ${(error as Error).message}`, {
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
