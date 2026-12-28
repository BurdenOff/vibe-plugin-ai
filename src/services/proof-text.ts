/**
 * Text helpers for proof packs (BOFF-23754): split a check's command line
 * into arguments without a shell, and redact secrets from check output.
 */

// ── Command lines ─────────────────────────────────────────────────────

export const PROOF_MAX_COMMAND_LENGTH = 2000;
export const PROOF_MAX_ARGS = 64;

export class CommandLineError extends Error {
  constructor(
    message: string,
    readonly nextStep: string,
  ) {
    super(message);
    this.name = "CommandLineError";
  }
}

/** Characters a shell would treat as operators when they stand unquoted. */
const SHELL_OPERATORS = new Set(["|", "&", ";", "<", ">", "`"]);

/**
 * Split a command line into arguments the way a POSIX shell splits words,
 * but without running a shell: single and double quotes group words and a
 * backslash escapes the next character outside single quotes. Operators
 * such as `&&`, `|`, `;`, `>` and `$(...)` are refused, because they would
 * only work in a shell; the message says how to write the check instead.
 */
export function parseCommandLine(input: string): string[] {
  const line = input.trim();
  if (!line) {
    throw new CommandLineError(
      "The command is empty.",
      "Type the command the agent should run, for example `bun test`.",
    );
  }
  if (line.length > PROOF_MAX_COMMAND_LENGTH) {
    throw new CommandLineError(
      `The command is longer than ${PROOF_MAX_COMMAND_LENGTH} characters.`,
      "Move it into a script in the repository and run that script.",
    );
  }
  if (/[\r\n]/.test(line)) {
    throw new CommandLineError(
      "The command has more than one line.",
      "Add one check per command.",
    );
  }

  const args: string[] = [];
  let current = "";
  let inWord = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < line.length) {
        const next = line.charAt(i + 1);
        if (next === '"' || next === "\\") {
          current += next;
          i++;
        } else {
          current += ch;
        }
      } else if (ch === "$" && line.charAt(i + 1) === "(") {
        throw shellOnly("$(...)");
      } else if (ch === "`") {
        throw shellOnly("`...`");
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      current += line.charAt(i + 1);
      inWord = true;
      i++;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (inWord) {
        args.push(current);
        current = "";
        inWord = false;
      }
      continue;
    }
    if (SHELL_OPERATORS.has(ch)) {
      const op = ch === "&" && line.charAt(i + 1) === "&" ? "&&" : ch;
      throw shellOnly(op);
    }
    if (ch === "$" && line.charAt(i + 1) === "(") throw shellOnly("$(...)");
    current += ch;
    inWord = true;
  }
  if (quote) {
    throw new CommandLineError(
      "A quote in the command is not closed.",
      `Close the ${quote === '"' ? "double" : "single"} quote, or remove it.`,
    );
  }
  if (inWord) args.push(current);
  if (args.length === 0) {
    throw new CommandLineError(
      "The command is empty.",
      "Type the command the agent should run, for example `bun test`.",
    );
  }
  if (args.length > PROOF_MAX_ARGS) {
    throw new CommandLineError(
      `The command has more than ${PROOF_MAX_ARGS} arguments.`,
      "Move it into a script in the repository and run that script.",
    );
  }
  return args;
}

function shellOnly(op: string): CommandLineError {
  return new CommandLineError(
    `Checks run without a shell, so \`${op}\` does not work here.`,
    op === "&&" || op === ";"
      ? "Add each command as its own check, or put them in a package script and run that."
      : "Put the command in a script in the repository (for example a package.json script) and run that script.",
  );
}

// ── Redaction ─────────────────────────────────────────────────────────

export const REDACTED = "[redacted]";

/** Environment variable names whose values are treated as secrets. */
const SECRET_ENV_NAME =
  /(SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH|SESSION|COOKIE|DSN|DATABASE_URL|CONNECTION_STRING)/i;

const MIN_SECRET_VALUE_LENGTH = 8;

/**
 * The values of environment variables whose names look secret (for example
 * `NPM_TOKEN` or `DATABASE_URL`). A check inherits the agent's environment,
 * so a command that prints its environment would otherwise show them.
 */
export function secretEnvValues(
  env: Record<string, string | undefined>,
): string[] {
  const out = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (
      typeof value === "string" &&
      value.length >= MIN_SECRET_VALUE_LENGTH &&
      SECRET_ENV_NAME.test(name)
    ) {
      out.add(value);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Well-known token shapes, replaced wherever they appear. */
const TOKEN_PATTERNS: readonly RegExp[] = [
  // PEM private keys, whole block.
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  // AWS access key ids.
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA)[0-9A-Z]{16}\b/g,
  // GitHub tokens.
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  // GitLab personal access tokens.
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  // npm tokens.
  /\bnpm_[A-Za-z0-9]{30,}\b/g,
  // Slack tokens.
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  // OpenAI, Anthropic and similar "sk-" keys.
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
  // Google API keys.
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  // Stripe keys.
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  // JSON Web Tokens.
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

/** `Bearer <token>` and `Basic <token>` in headers and logs. */
const AUTH_SCHEME = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{12,}/gi;

/** Passwords inside URLs: `scheme://user:password@host`. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;

/**
 * `NAME=value`, `NAME: value` and `"name": "value"` where the name looks
 * secret. The name is kept so the reader can see which value was hidden.
 */
const SECRET_ASSIGNMENT =
  /(["']?)([A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|passphrase|api[_-]?key|access[_-]?key|private[_-]?key|credential|client[_-]?secret)[A-Za-z0-9_.-]*)\1(\s*[:=]\s*)(["']?)([^\s"',;]{4,})\4/gi;

/**
 * Remove secrets from check output: the given known values first (longest
 * first, so a value that contains another is replaced whole), then token
 * shapes, credentials in URLs, authorisation headers and secret-looking
 * assignments.
 */
export function redactOutput(text: string, knownSecrets: string[]): string {
  if (!text) return text;
  let out = text;
  for (const value of knownSecrets) {
    if (value && out.includes(value)) out = out.split(value).join(REDACTED);
  }
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  out = out.replace(URL_CREDENTIALS, `$1${REDACTED}@`);
  out = out.replace(AUTH_SCHEME, `$1 ${REDACTED}`);
  out = out.replace(
    SECRET_ASSIGNMENT,
    (_m, q: string, name: string, sep: string, vq: string) =>
      `${q}${name}${q}${sep}${vq}${REDACTED}${vq}`,
  );
  return out;
}

/**
 * ANSI colour and cursor sequences, which make no sense on a web page. The
 * escape character is added by its code so the pattern has no control
 * character in it.
 */
const ESC = String.fromCharCode(27);
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/**
 * Keep the last `maxBytes` of `text` (UTF-8), starting at a line break when
 * one is near, so the pack shows the end of the output where errors and
 * summaries usually are.
 */
export function tailText(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) return { text, truncated: false };
  const buf = Buffer.from(text, "utf8");
  let start = buf.length - maxBytes;
  // Do not start in the middle of a multi-byte character.
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
  let tail = buf.subarray(start).toString("utf8");
  const nl = tail.indexOf("\n");
  if (nl >= 0 && nl < 400) tail = tail.slice(nl + 1);
  return { text: tail, truncated: true };
}
