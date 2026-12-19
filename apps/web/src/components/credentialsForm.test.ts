import { describe, expect, test } from "bun:test";
import { buildCredentialsRequestBody, validateCredentialsForm } from "./credentialsForm";

describe("credentials form", () => {
  const base = {
    currentPassword: "old-secret",
    newUsername: "admin",
    newPassword: "",
    confirmNewPassword: "",
  };

  test("requires current password", () => {
    expect(validateCredentialsForm({ ...base, currentPassword: "" }, "admin")).toBe(
      "Current password is required.",
    );
  });

  test("requires at least one change", () => {
    expect(validateCredentialsForm(base, "admin")).toBe(
      "Enter a new username and/or new password.",
    );
  });

  test("validates matching new passwords", () => {
    const err = validateCredentialsForm(
      {
        ...base,
        newPassword: "new-secret-1",
        confirmNewPassword: "different",
      },
      "admin",
    );
    expect(err).toBe("New passwords do not match.");
  });

  test("buildCredentialsRequestBody omits unchanged username", () => {
    const body = buildCredentialsRequestBody(
      {
        currentPassword: "old-secret",
        newUsername: "admin",
        newPassword: "new-secret-1",
        confirmNewPassword: "new-secret-1",
      },
      "admin",
    );
    expect(body).toEqual({
      currentPassword: "old-secret",
      newPassword: "new-secret-1",
    });
  });

  test("buildCredentialsRequestBody sends username change", () => {
    const body = buildCredentialsRequestBody(
      {
        currentPassword: "old-secret",
        newUsername: "operator",
        newPassword: "",
        confirmNewPassword: "",
      },
      "admin",
    );
    expect(body).toEqual({
      currentPassword: "old-secret",
      newUsername: "operator",
    });
  });
});