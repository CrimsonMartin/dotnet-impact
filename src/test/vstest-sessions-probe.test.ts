import * as assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { vstestSupportsSessions } from "../core/vstestSession";

// vstest 18.10 dropped StartTestSession (the .NET 11 SDK ships 18.12): the request is
// logged as an invalid message and never answered, which used to hang the
// session helper. The probe reads the message-type table next to
// vstest.console.dll so start() can pick a vstest that still has the API.

function fakeVstest(dir: string, messageTypes: string[]): string {
  fs.mkdirSync(dir, { recursive: true });
  // .NET stores string literals as UTF-16 in the #US heap.
  fs.writeFileSync(
    path.join(dir, "Microsoft.TestPlatform.CommunicationUtilities.dll"),
    Buffer.concat([Buffer.from("MZ\0\0"), Buffer.from(messageTypes.join("\0"), "utf16le")])
  );
  const dll = path.join(dir, "vstest.console.dll");
  fs.writeFileSync(dll, "");
  return dll;
}

test("vstestSupportsSessions: reads the message-type table beside vstest.console.dll", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "impact-vstest-probe-"));
  try {
    const v17 = fakeVstest(path.join(tmp, "17"), [
      "TestSession.Terminate",
      "TestSession.StartTestSession",
      "TestSession.StartTestSessionCallback",
    ]);
    const v18 = fakeVstest(path.join(tmp, "18"), ["TestSession.Terminate", "TestSession.Start", "TestSession.Message"]);
    assert.equal(vstestSupportsSessions(v17), true);
    assert.equal(vstestSupportsSessions(v18), false);
    // Unknown layout: do not rule sessions out; the helper bounds the start itself.
    assert.equal(vstestSupportsSessions(path.join(tmp, "missing", "vstest.console.dll")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
