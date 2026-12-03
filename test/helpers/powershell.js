// For tool fakes: argv with any -EncodedCommand script decoded back to text,
// so a fake can match on what PowerShell will actually run.
function decodeArgs(args) {
  return args.map((arg, i) =>
    args[i - 1] === "-EncodedCommand" ? Buffer.from(arg, "base64").toString("utf16le") : arg
  );
}

// The tool's name without its directory: "/usr/bin/osascript" → "osascript",
// "C:\\Windows\\...\\powershell.exe" → "powershell.exe".
const toolName = (cmd) => String(cmd).split(/[\\/]/).pop();

module.exports = { decodeArgs, toolName };
