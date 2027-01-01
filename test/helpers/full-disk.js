const fs = require("node:fs");
const { Writable } = require("node:stream");

// Fail writes to partial downloads, leaving other streams untouched.
function simulateFullDisk(t) {
  const { createWriteStream } = fs;
  fs.createWriteStream = (file, ...rest) =>
    String(file).endsWith(".part")
      ? new Writable({
          write(_chunk, _enc, cb) {
            cb(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }));
          },
        })
      : createWriteStream(file, ...rest);
  t.after(() => {
    fs.createWriteStream = createWriteStream;
  });
}

module.exports = { simulateFullDisk };
