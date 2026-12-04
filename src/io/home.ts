// The user's home and the folders it holds that belong to no one program.
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** `~` and `~/x` become paths in the home directory; relative paths resolve against `base`. */
export function expandPath(path: string, base = process.cwd()): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(base, path);
}

/** The path with the home directory written as `~`, for messages. */
export function tildify(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(home + "/") || path.startsWith(home + "\\")
    ? `~${path.slice(home.length)}`
    : path;
}

/** An XDG base directory variable, or undefined when it is unset or relative, as the XDG spec says. */
export function xdgDir(name: "XDG_CONFIG_HOME" | "XDG_STATE_HOME"): string | undefined {
  const value = process.env[name];
  return value && isAbsolute(value) ? value : undefined;
}
