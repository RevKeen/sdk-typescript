/**
 * Local metering without Redis: what is sent, and what happens when it fails.
 * Balances, Redis and the real API: apps/engine-api, sdk-metering-journey-db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RevKeenClient } from "./client.js";
import { createMetering, type MeteringOptions } from "./metering.js";

type Sent = { events: Array<Record<string, unknown>> };

function setup(
  answer: (body: Sent, call: number) => Response | Error,
  options: MeteringOptions = {},
) {
  const sent: Sent[] = [];
  const client = RevKeenClient.forCustomBaseUrl(
    "https://api.test.revkeen.dev/v2",
    {
      secretKey: "rk_sandbox_test_123",
      fetch: (async (request: Request) => {
        const body = (await request.json()) as Sent;
        sent.push(body);
        const response = answer(body, sent.length);
        if (response instanceof Error) throw response;
        return response;
      }) as typeof fetch,
    },
  );
  const metering = createMetering(client, options);
  return {
    metering,
    customer: metering.customer({ external_customer_id: " user_1 " }),
    sent,
  };
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const all = (body: Sent, result: Record<string, unknown>) =>
  json(207, { data: body.events.map((_, index) => ({ index, ...result })) });
const event = (idempotency_key: string) => ({
  name: "ai_usage",
  quantity: 2,
  idempotency_key,
});

describe("metering without Redis", () => {
  beforeEach(() =>
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }),
  );
  afterEach(() => vi.useRealTimers());

  it("sends one batch about a second after the first event, for the right customer", async () => {
    const { customer, sent } = setup((body) =>
      all(body, { status: "ingested" }),
    );
    await customer.track(event(" a "));
    await customer.track(event("b"));
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toEqual([
      {
        events: [
          {
            name: "ai_usage",
            quantity: 2,
            idempotency_key: "a",
            external_customer_id: "user_1",
          },
          {
            name: "ai_usage",
            quantity: 2,
            idempotency_key: "b",
            external_customer_id: "user_1",
          },
        ],
      },
    ]);
  });

  it("tries again with the same keys, first after two seconds", async () => {
    const onError = vi.fn();
    const { customer, sent } = setup(
      (body, call) =>
        call === 1 ? new Error("offline") : all(body, { status: "ingested" }),
      { onError },
    );
    await customer.track(event("a"));
    await vi.advanceTimersByTimeAsync(2900);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent.map((body) => body.events[0].idempotency_key)).toEqual([
      "a",
      "a",
    ]);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("sends only the events that can still succeed again, and reports the refused one", async () => {
    const [onAccepted, onRejected] = [vi.fn(), vi.fn()];
    const { metering, customer, sent } = setup(
      (body, call) =>
        call === 1
          ? json(503, {
              data: [
                {
                  index: 0,
                  status: "failed",
                  retryable: true,
                  reason: "temporary",
                },
                {
                  index: 1,
                  status: "failed",
                  retryable: false,
                  reason: "Customer not found",
                },
              ],
            })
          : all(body, { status: "ingested" }),
      { onAccepted, onRejected },
    );
    await customer.track(event("a"));
    await customer.track(event("b"));
    await expect(metering.flush()).rejects.toThrow("temporary");
    await metering.flush();
    expect(
      sent.map((body) =>
        body.events.map((sentEvent) => sentEvent.idempotency_key),
      ),
    ).toEqual([["a", "b"], ["a"]]);
    expect(onRejected).toHaveBeenCalledExactlyOnceWith([
      {
        event: expect.objectContaining({ idempotency_key: "b" }),
        status: "failed",
        reason: "Customer not found",
      },
    ]);
    expect(onAccepted.mock.calls[0][0][0].event.idempotency_key).toBe("a");
  });

  it("keeps usage when the key is refused, and finds the one event a request is refused for", async () => {
    const onRejected = vi.fn();
    const { metering, customer } = setup(
      (body, call) => {
        if (call === 1)
          return json(401, { error: { message: "Invalid API key" } });
        if (
          body.events.some((sentEvent) => sentEvent.idempotency_key === "bad")
        )
          return json(413, { error: { message: "Too large" } });
        return all(body, { status: "ingested" });
      },
      { onRejected },
    );
    for (const name of ["a", "b", "bad", "c"])
      await customer.track(event(name));
    await expect(metering.flush()).rejects.toThrow("Invalid API key");
    await metering.flush();
    expect(
      onRejected.mock.calls
        .flatMap(([events]) => events)
        .map((entry) => entry.event.idempotency_key),
    ).toEqual(["bad"]);
  });

  it("refuses what would fail later, or fail for other customers", async () => {
    const { metering, customer } = setup((body) =>
      all(body, { status: "ingested" }),
    );
    await expect(customer.track({ ...event(""), quantity: 1 })).rejects.toThrow(
      /idempotency_key/,
    );
    await expect(
      customer.track({ ...event("a"), quantity: NaN }),
    ).rejects.toThrow(/quantity/);
    expect(() => metering.customer({ customer_id: "cus_1" })).toThrow(/UUID/);
    expect(() => metering.customer({ external_customer_id: " " })).toThrow(
      /external_customer_id/,
    );
    await metering.close();
    await expect(customer.track(event("b"))).rejects.toThrow(/closed/);
  });
});
