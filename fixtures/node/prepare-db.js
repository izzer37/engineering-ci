
const assert = require("node:assert/strict");
const { Client } = require("pg");

assert.equal(process.env.EXAMPLE_APP_ORIGIN, "https://example.test");

async function prepare() {
  const client = new Client({ connectionString: process.env.DATABASE_ADMIN_URL });
  await client.connect();
  await client.query("CREATE TABLE integration_fixture (value integer NOT NULL)");
  await client.query("INSERT INTO integration_fixture VALUES (42)");
  await client.end();
}

prepare().catch(() => {
  console.error("Fixture migration failed");
  process.exitCode = 1;
});
