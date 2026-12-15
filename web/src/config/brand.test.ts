import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { brand } from "./brand.js";

test("the version shown in the workbench matches package.json", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
  assert.equal(brand.version, manifest.version);
});
