import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { collectSshExecStreamOutput, type ExecStreamLike } from "./sshExecStream";

function mockExecStream(): ExecStreamLike {
  const stream = new EventEmitter() as EventEmitter & ExecStreamLike;
  const stderr = new EventEmitter();
  stream.stderr = stderr;
  stream.write = () => {};
  stream.end = () => {};
  return stream;
}

describe("collectSshExecStreamOutput", () => {
  test("includes stdout that arrives after exit before close", async () => {
    const stream = mockExecStream();
    const resultP = collectSshExecStreamOutput(stream, { stdoutLimit: 0 });
    stream.emit("data", "early-");
    stream.emit("exit", 0);
    stream.emit("data", "late-data");
    stream.emit("end");
    stream.stderr.emit("end");
    stream.emit("close");
    const result = await resultP;
    expect(result.stdout).toBe("early-late-data");
    expect(result.code).toBe(0);
  });

  test("does not resolve on close before stdout end when more data follows exit", async () => {
    const stream = mockExecStream();
    const resultP = collectSshExecStreamOutput(stream, { stdoutLimit: 0 });
    stream.emit("data", "head");
    stream.emit("exit", 0);
    stream.emit("close");
    stream.emit("data", "-tail");
    stream.emit("end");
    stream.stderr.emit("end");
    const result = await resultP;
    expect(result.stdout).toBe("head-tail");
  });

  test("rejects when stdout exceeds capture limit", async () => {
    const stream = mockExecStream();
    const resultP = collectSshExecStreamOutput(stream, { stdoutLimit: 8 });
    stream.emit("data", "0123456789");
    stream.emit("exit", 0);
    stream.emit("end");
    stream.stderr.emit("end");
    stream.emit("close");
    await expect(resultP).rejects.toThrow(/stdout exceeded capture limit/);
  });
});