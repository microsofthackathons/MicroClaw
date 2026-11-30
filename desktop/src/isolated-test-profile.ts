import * as fs from "node:fs";
import * as path from "node:path";

interface ProfileApp {
  setPath(name: "home" | "appData" | "userData" | "sessionData" | "temp", value: string): void;
}

/** Set native Electron paths before stores, runtime preparation or the instance lock.
 * Environment variables alone do not redirect Electron's Windows home directory.
 * This changes storage locations only; it does not bypass product behavior or policy.
 */
export function configureIsolatedTestProfile(
  app: ProfileApp,
  environment: NodeJS.ProcessEnv,
): boolean {
  const marker = environment.MICROCLAW_TEST_PROFILE;
  const token = environment.MICROCLAW_TEST_PROFILE_TOKEN;
  if (!marker && !token) return false;
  if (!marker || !token || !path.isAbsolute(marker) || environment.MICROCLAW_PERF_FIXTURE) {
    throw new Error("An isolated test profile requires its own absolute marker and token");
  }
  if (fs.lstatSync(marker).isSymbolicLink()) throw new Error("Redirected test profile marker");
  const root = fs.realpathSync(path.dirname(marker));
  const manifest = JSON.parse(fs.readFileSync(marker, "utf8"));
  if (
    manifest.kind !== "microclaw.test-profile.v1" ||
    manifest.disposable !== true ||
    manifest.token !== token
  ) {
    throw new Error("Invalid isolated test profile identity");
  }
  const directories = Object.fromEntries(
    ["home", "appData", "userData", "sessionData", "temp", "localAppData", "state"].map((name) => {
      const directory = fs.realpathSync(path.join(root, name));
      const relative = path.relative(root, directory);
      if (
        !relative ||
        relative.startsWith("..") ||
        path.isAbsolute(relative) ||
        !fs.statSync(directory).isDirectory()
      ) {
        throw new Error("Test profile directories must remain inside the profile");
      }
      return [name, directory];
    }),
  );
  for (const name of ["home", "appData", "userData", "sessionData", "temp"] as const) {
    app.setPath(name, directories[name]);
  }
  Object.assign(environment, {
    HOME: directories.home,
    USERPROFILE: directories.home,
    APPDATA: directories.appData,
    LOCALAPPDATA: directories.localAppData,
    TEMP: directories.temp,
    TMP: directories.temp,
    TMPDIR: directories.temp,
    OPENCLAW_STATE_DIR: directories.state,
    OPENCLAW_CONFIG_PATH: path.join(directories.state, "openclaw.json"),
  });
  return true;
}
