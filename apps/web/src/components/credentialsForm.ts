export type CredentialsFormFields = {
  currentPassword: string;
  newUsername: string;
  newPassword: string;
  confirmNewPassword: string;
};

export function validateCredentialsForm(
  fields: CredentialsFormFields,
  currentUsername: string,
): string | null {
  if (!fields.currentPassword) {
    return "Current password is required.";
  }

  const nextUsername = fields.newUsername.trim();
  const usernameChanging = nextUsername !== "" && nextUsername !== currentUsername;
  const passwordChanging = fields.newPassword !== "";

  if (!usernameChanging && !passwordChanging) {
    return "Enter a new username and/or new password.";
  }

  if (passwordChanging) {
    if (fields.newPassword !== fields.confirmNewPassword) {
      return "New passwords do not match.";
    }
    if (fields.newPassword.length < 8) {
      return "New password must be at least 8 characters.";
    }
    if (fields.newPassword.length > 128) {
      return "New password must be at most 128 characters.";
    }
  }

  return null;
}

export function buildCredentialsRequestBody(fields: CredentialsFormFields, currentUsername: string) {
  const body: {
    currentPassword: string;
    newUsername?: string;
    newPassword?: string;
  } = { currentPassword: fields.currentPassword };

  const nextUsername = fields.newUsername.trim();
  if (nextUsername !== "" && nextUsername !== currentUsername) {
    body.newUsername = nextUsername;
  }
  if (fields.newPassword !== "") {
    body.newPassword = fields.newPassword;
  }
  return body;
}