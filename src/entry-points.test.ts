// REV-21714. An error thrown by one entry point must be an instance of the class another entry point exports, or a
// customer's `instanceof` check fails. Builds the package as published, because the sources always share one copy.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CHECK = `
  const thrownBy = async (run) => { try { await run(); } catch (error) { return error; } };
  const client = new sdk.RevKeen({ apiKey: "rk_live_x", environment: "production" });
  const customer = metering.createMetering(client).customer({ external_customer_id: "u" });
  const usage = await thrownBy(() => customer.track({ name: "x", quantity: Number.NaN }));
  const webhook = await thrownBy(() => webhooks.constructEvent("{}", "bad", "whsec_x"));
  console.log(JSON.stringify({
    usage: usage instanceof sdk.RevKeenError,
    webhook: webhook instanceof sdk.WebhookSignatureVerificationError,
    auth: auth.OAuthTokenManager === sdk.OAuthTokenManager,
  }));
  process.exit(0);
`;
const ENTRIES = {
  sdk: "index",
  metering: "metering",
  webhooks: "webhooks",
  auth: "auth",
};

describe("the built entry points share their classes", () => {
  let outDir: string;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), "revkeen-sdk-"));
    await build({ outDir, dts: false, silent: true });
  }, 60_000);
  afterAll(() => rmSync(outDir, { recursive: true, force: true }));

  const run = (
    inputType: string,
    load: (file: string) => string,
    extension: string,
  ) => {
    const loads = Object.entries(ENTRIES).map(
      ([name, entry]) =>
        `const ${name} = ${load(join(outDir, entry + extension))};`,
    );
    return JSON.parse(
      execFileSync(
        process.execPath,
        [
          `--input-type=${inputType}`,
          "-e",
          `${loads.join("\n")}\n(async () => {${CHECK}})();`,
        ],
        { encoding: "utf8" },
      ),
    );
  };

  it.each([
    [
      "require",
      "commonjs",
      (file: string) => `require(${JSON.stringify(file)})`,
      ".js",
    ],
    [
      "import",
      "module",
      (file: string) =>
        `await import(${JSON.stringify(pathToFileURL(file).href)})`,
      ".mjs",
    ],
  ])("with %s", (_style, inputType, load, extension) => {
    expect(run(inputType, load, extension)).toEqual({
      usage: true,
      webhook: true,
      auth: true,
    });
  });
});
