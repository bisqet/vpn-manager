import { describe, expect, test } from "bun:test";
import { requestPathToRelative, stripMountedWebBasePath } from "./staticPath";

describe("stripMountedWebBasePath", () => {
  test("leaves path unchanged when slug is empty", () => {
    expect(stripMountedWebBasePath("/assets/app.js", "")).toBe("/assets/app.js");
  });

  test("strips secret prefix from full mount paths", () => {
    expect(stripMountedWebBasePath("/secret1234567890/assets/app.js", "secret1234567890")).toBe(
      "/assets/app.js",
    );
    expect(stripMountedWebBasePath("/secret1234567890/vpns", "secret1234567890")).toBe("/vpns");
    expect(stripMountedWebBasePath("/secret1234567890/", "secret1234567890")).toBe("/");
    expect(stripMountedWebBasePath("/secret1234567890", "secret1234567890")).toBe("/");
  });
});

describe("requestPathToRelative", () => {
  test("maps SPA routes to index.html path segments", () => {
    expect(requestPathToRelative("/")).toBe("index.html");
    expect(requestPathToRelative("/vpns")).toBe("vpns");
  });
});