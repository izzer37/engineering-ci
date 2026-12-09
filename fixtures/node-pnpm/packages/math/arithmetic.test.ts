import { test } from "node:test";
import assert from "node:assert/strict";
const add = (left: number, right: number): number => left + right;
test("runs TypeScript in a locked pnpm workspace", () => assert.equal(add(2, 3), 5));
