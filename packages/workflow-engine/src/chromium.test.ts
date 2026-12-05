import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findChromiumExecutable } from "./chromium";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chromium-find-"));
const present = path.join(dir, "chrome");
fs.writeFileSync(present, "");
const missing = path.join(dir, "no-such-chrome");

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const playwrightAt = (file: string) => async () => ({ chromium: { executablePath: () => file } });

describe("findChromiumExecutable", () => {
  it("uses PDF_CHROMIUM_EXECUTABLE_PATH when it names a file that exists", async () => {
    expect(await findChromiumExecutable({ PDF_CHROMIUM_EXECUTABLE_PATH: present }, playwrightAt(missing))).toBe(present);
  });

  it("finds none when PDF_CHROMIUM_EXECUTABLE_PATH names a missing file, even with Playwright's browser installed", async () => {
    expect(await findChromiumExecutable({ PDF_CHROMIUM_EXECUTABLE_PATH: missing }, playwrightAt(present))).toBeNull();
  });

  it("falls back to Playwright's installed browser when the variable is unset", async () => {
    expect(await findChromiumExecutable({}, playwrightAt(present))).toBe(present);
    expect(await findChromiumExecutable({ PDF_CHROMIUM_EXECUTABLE_PATH: "  " }, playwrightAt(missing))).toBeNull();
  });

  it("finds none when Playwright cannot be loaded", async () => {
    expect(
      await findChromiumExecutable({}, async () => {
        throw new Error("Cannot find module 'playwright'");
      })
    ).toBeNull();
  });
});
