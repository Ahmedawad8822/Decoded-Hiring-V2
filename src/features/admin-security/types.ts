import { z } from "zod";

// Disabling Studio two-factor needs the password AND a current code: either
// the 6-digit authenticator code or one of the single-use backup codes.
export const disableTwoFactorSchema = z.object({
  password: z.string().min(1, "Enter your password."),
  code: z
    .string()
    .trim()
    .min(4, "Enter the code from your authenticator app or a backup code.")
    .max(32, "That code is too long."),
});

export type DisableTwoFactorInput = z.input<typeof disableTwoFactorSchema>;
export type DisableTwoFactor = z.output<typeof disableTwoFactorSchema>;
