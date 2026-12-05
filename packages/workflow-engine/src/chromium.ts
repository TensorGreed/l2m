import fs from "node:fs";

/**
 * Where the Chromium that `pdf_output` (HTML mode) and `web_browse` launch would come from, or null when this server
 * has none: PDF_CHROMIUM_EXECUTABLE_PATH when it is set (the file must exist), otherwise the browser Playwright
 * installs with `playwright install chromium`. The official Docker image ships neither, so the template gallery can
 * say a Chromium template is not available here instead of letting a run fail.
 */
export async function findChromiumExecutable(
  env: Record<string, string | undefined> = process.env,
  loadPlaywright: () => Promise<{ chromium: { executablePath(): string } }> = () => import("playwright")
): Promise<string | null> {
  const configured = env.PDF_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (configured) return fs.existsSync(configured) ? configured : null;
  try {
    const bundled = (await loadPlaywright()).chromium.executablePath();
    return bundled && fs.existsSync(bundled) ? bundled : null;
  } catch {
    return null;
  }
}
