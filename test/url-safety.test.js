// The Settings note for a service address that sends the API key, audio and
// transcripts over plain http:// to another machine (renderer/url-safety.js).

const { test } = require("node:test");
const assert = require("node:assert");
const { plainHttpToRemote } = require("../renderer/url-safety");

test("plain http to this computer is not flagged", () => {
  for (const url of [
    "http://127.0.0.1:8484/v1",
    "http://127.10.0.3/v1",
    "http://localhost:11434/v1",
    "http://LOCALHOST/v1",
    "http://api.localhost/v1",
    "http://[::1]:8080/v1",
  ]) {
    assert.strictEqual(plainHttpToRemote(url), false, url);
  }
});

test("plain http to another machine is flagged, judged by the parsed host", () => {
  for (const url of [
    "http://192.168.1.20:8484/v1",
    "http://10.0.0.5/v1",
    "http://api.example.com/v1",
    "http://127.0.0.1@other.example/v1",
    "http://localhost.other.example/v1",
    "http://127.0.0.1.other.example/v1",
    " http://server.lan/v1 ",
    "HTTP://server.lan/v1",
  ]) {
    assert.strictEqual(plainHttpToRemote(url), true, url);
  }
});

test("https, an empty field and unparseable input are not flagged", () => {
  for (const url of ["https://api.example.com/v1", "", "   ", "not a url", "ftp://server/v1", undefined, null]) {
    assert.strictEqual(plainHttpToRemote(url), false, String(url));
  }
});
