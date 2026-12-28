/**
 * BOFF-23754: check commands are split without a shell, and check output is
 * redacted and cut before it is stored in a proof pack.
 */
import { describe, expect, it } from "bun:test";
import {
  CommandLineError,
  parseCommandLine,
  redactOutput,
  secretEnvValues,
  stripAnsi,
  tailText,
} from "../../services/proof-text.js";

describe("parseCommandLine", () => {
  it("splits words and keeps quoted groups together", () => {
    expect(parseCommandLine("bun test")).toEqual(["bun", "test"]);
    expect(parseCommandLine('  bun   run "type check"  ')).toEqual([
      "bun",
      "run",
      "type check",
    ]);
    expect(parseCommandLine("echo 'a b' c\\ d")).toEqual([
      "echo",
      "a b",
      "c d",
    ]);
    expect(parseCommandLine('echo "say \\"hi\\"" x')).toEqual([
      "echo",
      'say "hi"',
      "x",
    ]);
    expect(parseCommandLine("echo ''")).toEqual(["echo", ""]);
  });

  it("keeps shell characters inside quotes as text", () => {
    expect(parseCommandLine("grep 'a|b' file")).toEqual([
      "grep",
      "a|b",
      "file",
    ]);
    expect(parseCommandLine('echo "x && y"')).toEqual(["echo", "x && y"]);
  });

  it("refuses shell operators with a next step", () => {
    for (const line of [
      "bun run build && bun test",
      "bun test | tee out",
      "a; b",
      "bun test > out.txt",
      "echo $(whoami)",
      'echo "$(whoami)"',
      "echo `whoami`",
    ]) {
      let caught: unknown;
      try {
        parseCommandLine(line);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CommandLineError);
      expect((caught as CommandLineError).message).toContain("without a shell");
      expect((caught as CommandLineError).nextStep.length).toBeGreaterThan(10);
    }
  });

  it("refuses empty, multi-line, unclosed and oversized commands", () => {
    expect(() => parseCommandLine("   ")).toThrow("empty");
    expect(() => parseCommandLine("a\nb")).toThrow("more than one line");
    expect(() => parseCommandLine("echo 'open")).toThrow("not closed");
    expect(() => parseCommandLine("x".repeat(2001))).toThrow("longer");
    expect(() =>
      parseCommandLine(Array.from({ length: 65 }, () => "a").join(" ")),
    ).toThrow("arguments");
  });
});

describe("redactOutput", () => {
  it("replaces known secret values, longest first", () => {
    const out = redactOutput("token=abcdefgh123 and abcdefgh", [
      "abcdefgh123",
      "abcdefgh",
    ]);
    expect(out).not.toContain("abcdefgh");
    expect(out).toContain("[redacted]");
  });

  it("replaces well-known token shapes", () => {
    // Built from parts so the repository's secret scanner does not read
    // these made-up samples as real credentials.
    const join = (...parts: string[]) => parts.join("");
    const samples = [
      join("AKIA", "ABCDEFGHIJKLMNOP"),
      join("ghp_", "abcdefghijklmnopqrstuvwxyz0123456789"),
      join("github_pat_", "11ABCDEFG0123456789_abcdefghijkl"),
      join("glpat-", "abcdefghij0123456789"),
      join("npm_", "abcdefghijklmnopqrstuvwxyz0123456789"),
      join("xoxb-", "1234567890-abcdefghij"),
      join("sk-ant-", "api03-abcdefghijklmnopqrstuv"),
      join("AIza", "SyA1234567890abcdefghijklmnopqrstuv"),
      join("sk_", "live_", "abcdefghijklmnop1234"),
      join(
        "eyJhbGciOiJIUzI1NiJ9",
        ".eyJzdWIiOiIxMjM0NTY3ODkwIn0",
        ".dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      ),
    ];
    for (const s of samples) {
      expect(redactOutput(`value: ${s} end`, [])).not.toContain(s);
    }
  });

  it("removes private key blocks", () => {
    const pem =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----";
    const out = redactOutput(`before\n${pem}\nafter`, []);
    expect(out).not.toContain("MIIEow");
    expect(out).toContain("before");
    expect(out).toContain("after");
  });

  it("hides URL passwords, auth headers and secret assignments", () => {
    const out = redactOutput(
      [
        "postgres://app:s3cretpass@db.internal:5432/app",
        "Authorization: Bearer abcdefghijklmnop.qrstu",
        "API_KEY=supersecretvalue",
        '"client_secret": "verysecretvalue"',
        "DB_PASSWORD: hunter2hunter2",
      ].join("\n"),
      [],
    );
    expect(out).not.toContain("s3cretpass");
    expect(out).not.toContain("abcdefghijklmnop.qrstu");
    expect(out).not.toContain("supersecretvalue");
    expect(out).not.toContain("verysecretvalue");
    expect(out).not.toContain("hunter2hunter2");
    // The names stay so the reader knows what was hidden.
    expect(out).toContain("API_KEY=[redacted]");
    expect(out).toContain('"client_secret": "[redacted]"');
    expect(out).toContain("postgres://[redacted]@db.internal");
  });

  it("leaves ordinary test output alone", () => {
    const text = "12 pass\n0 fail\nRan 12 tests across 3 files. [1.2s]";
    expect(redactOutput(text, [])).toBe(text);
  });
});

describe("secretEnvValues", () => {
  it("collects values of secret-looking names only", () => {
    const values = secretEnvValues({
      NPM_TOKEN: "npm-token-value-1",
      DATABASE_URL: "postgres://u:p@h/d",
      MY_API_KEY: "key-value-123",
      SHORT_TOKEN: "abc",
      PATH: "/usr/bin:/bin",
      HOME: "/home/user",
    });
    expect(values).toContain("npm-token-value-1");
    expect(values).toContain("postgres://u:p@h/d");
    expect(values).toContain("key-value-123");
    expect(values).not.toContain("abc");
    expect(values).not.toContain("/usr/bin:/bin");
  });
});

describe("stripAnsi and tailText", () => {
  it("removes colour codes", () => {
    const esc = String.fromCharCode(27);
    expect(stripAnsi(`${esc}[31mred${esc}[0m ok`)).toBe("red ok");
  });

  it("keeps short text whole", () => {
    expect(tailText("abc", 10)).toEqual({ text: "abc", truncated: false });
  });

  it("keeps the end of long text from a line start", () => {
    const text = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
    const tail = tailText(text, 100);
    expect(tail.truncated).toBe(true);
    expect(tail.text.endsWith("line 199")).toBe(true);
    expect(tail.text.startsWith("line ")).toBe(true);
    expect(Buffer.byteLength(tail.text)).toBeLessThanOrEqual(100);
  });

  it("never cuts a multi-byte character", () => {
    const tail = tailText("é".repeat(100), 51);
    expect(tail.text).toBe("é".repeat(25));
  });
});
