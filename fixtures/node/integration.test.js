
const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");

test("uses the disposable migrated database", async () => {
  assert.ok(process.env.TEST_DATABASE_URL);
  const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await client.connect();
  try {
    assert.equal((await client.query("SELECT value FROM integration_fixture")).rows[0].value, 42);
  } finally {
    await client.end();
  }
});

test("uses a disposable HTTP service without reaching a deployment", async () => {
  const url = new URL("/missing", process.env.TEST_APP_BASE_URL);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal((await fetch(url)).status, 404);
});
