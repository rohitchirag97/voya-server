import { expect, test } from "bun:test";
import { loopForever } from "../src/routes/posts";
// 1x1 GIF, 2-colour global table, no NETSCAPE block
const plain = Uint8Array.from(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
test("adds a loop-forever block after the colour table", () => {
  const out = loopForever(plain)!;
  expect(out.length).toBe(plain.length + 19);
  expect(Buffer.from(out.slice(22, 33)).toString()).toBe("NETSCAPE2.0");
  expect([...out.slice(33, 38)]).toEqual([3, 1, 0, 0, 0]);
  expect(loopForever(out)).toBeNull(); // already loops
});
test("sets an existing play-once count to forever", () => {
  const once = loopForever(plain)!; once[35] = 1;
  const out = loopForever(once)!;
  expect([out[35], out[36]]).toEqual([0, 0]);
  expect(out.length).toBe(once.length);
});
test("not a gif", () => expect(loopForever(new Uint8Array([1, 2, 3]))).toBeNull());
