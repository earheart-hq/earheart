// How main/ runs the OS's own tools (main/util/system-tools.js, #427 L4/N2/N3):
// by absolute path, and with a PowerShell script that reaches the parser
// exactly as written. What PowerShell 5.1 does with it is checked on Windows
// by hand; this pins the argv.

const { test } = require("node:test");
const assert = require("node:assert");
const { OSASCRIPT, powershellPath, powershellArgs, encodePowerShell } = require("../main/util/system-tools");
const { decodeArgs } = require("./helpers/powershell");

test("osascript and PowerShell are run by absolute path", () => {
  assert.strictEqual(OSASCRIPT, "/usr/bin/osascript");
  assert.strictEqual(
    powershellPath({ SystemRoot: "D:\\WINNT" }),
    "D:\\WINNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
  );
  assert.strictEqual(
    powershellPath({ windir: "C:\\Windows" }),
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
  );
  // A scrubbed environment still gets the system copy, never a PATH lookup.
  assert.strictEqual(powershellPath({}), "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
});

test("a multi-line or quoted script is sent as -EncodedCommand and decodes back exactly", () => {
  const script = `
Add-Type -Namespace E -Name K -MemberDefinition '[DllImport("user32.dll")] public static extern short GetAsyncKeyState(int k);'
"$($h.ToInt64())|$p|ünïcödé ✓"
`;
  const args = powershellArgs(script);
  assert.deepStrictEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.strictEqual(args.length, 4);
  assert.match(args[3], /^[A-Za-z0-9+/]+=*$/, "plain base64: nothing for argv quoting to touch");
  assert.strictEqual(decodeArgs(args)[3], script);
  // PowerShell's own definition: base64 of the UTF-16LE bytes.
  assert.strictEqual(encodePowerShell("dir"), "ZABpAHIA");

  assert.strictEqual(powershellArgs('Write-Output "x"')[2], "-EncodedCommand", "a double quote alone is enough");
  assert.strictEqual(powershellArgs("a\r\nb")[2], "-EncodedCommand");
});

test("a plain one-liner keeps -Command, and nothing asks for an execution policy", () => {
  const line = "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^v')";
  assert.deepStrictEqual(powershellArgs(line), ["-NoProfile", "-NonInteractive", "-Command", line]);
  assert.ok(!powershellArgs("x\ny").includes("-ExecutionPolicy"));
  assert.ok(!powershellArgs(line).includes("-ExecutionPolicy"));
});
