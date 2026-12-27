import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One opt-in switch, `PI_CURSOR_PROVIDER_DEBUG`, governs every debug producer. */
export function isDebugLoggingEnabled(): boolean {
  const raw = process.env.PI_CURSOR_PROVIDER_DEBUG?.trim().toLowerCase();
  return !!raw && raw !== "0" && raw !== "false" && raw !== "off";
}

export interface DebugLoggerOptions {
  /** Environment variable that overrides the destination; read on every write. */
  fileEnv: string;
  /** Default file name prefix in `os.tmpdir()`; the timeline viewer matches it. */
  filePrefix: string;
  /** Optional `scope` field written after `pid`. */
  scope?: string;
  /** Fixed stderr message on failure; never includes paths or content. */
  failureMessage: string;
}

export interface DebugLogger {
  enabled(): boolean;
  path(): string;
  /** Fields are built lazily, only when enabled, and build errors are contained. */
  write(event: string, fields?: () => Record<string, unknown> | undefined): void;
}

export function createDebugLogger(options: DebugLoggerOptions): DebugLogger {
  let defaultPath: string | undefined;
  const path = () => {
    const configured = process.env[options.fileEnv]?.trim();
    if (configured) return configured;
    defaultPath ??= join(
      tmpdir(),
      `${options.filePrefix}-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}.log`,
    );
    return defaultPath;
  };
  return {
    enabled: isDebugLoggingEnabled,
    path,
    write(event, fields) {
      if (!isDebugLoggingEnabled()) return;
      try {
        const line = JSON.stringify({
          ts: new Date().toISOString(),
          pid: process.pid,
          ...(options.scope ? { scope: options.scope } : {}),
          event,
          ...fields?.(),
        });
        appendPrivateLog(path(), `${line}\n`);
      } catch {
        // Debug output may include prompts and tool results. Never fall back to stderr.
        console.error(options.failureMessage);
      }
    },
  };
}

/** Append only to an owned, private regular file. Never follow a final symlink. */
export function appendPrivateLog(path: string, content: string): void {
  let fd: number | undefined;
  try {
    if (!Number.isInteger(constants.O_NOFOLLOW) || constants.O_NOFOLLOW === 0) {
      throw new Error("Safe debug logging is unsupported on this platform");
    }
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT |
        constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
      throw new Error("Unsafe debug log destination");
    }
    // Existing files must be private before any sensitive content is appended.
    fchmodSync(fd, 0o600);
    writeFileSync(fd, content, "utf8");
  } catch {
    // Do not expose paths, file content, or filesystem exception details.
    throw new Error("Cannot safely append debug log");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
