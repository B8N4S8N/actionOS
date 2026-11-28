import { z } from "zod";
import { CORE_WORKSPACE_MODULE_KEYS } from "../db/sqlite.js";

const nonEmptyTrimmedString = (min = 1, max = 255) =>
  z.string().trim().min(min).max(max);

const optionalNullableString = (max = 500) =>
  z.string().trim().max(max).optional().nullable();

export const INVITABLE_ROLE_IDS = [
  "org_admin",
  "admin",
  "director",
  "case_manager",
  "facilities",
  "hr",
  "outreach",
  "resident",
] as const;

export type InvitableRoleId = (typeof INVITABLE_ROLE_IDS)[number];

export const roleIdSchema = z.enum(INVITABLE_ROLE_IDS);
export const workspaceModuleKeySchema = z.enum(CORE_WORKSPACE_MODULE_KEYS);

export const onboardingInviteItemSchema = z.object({
  email: z.string().trim().email("Please enter a valid teammate email address.").max(320),
  role: roleIdSchema.default("case_manager"),
});

export const onboardingOrganizationSchema = z.object({
  organizationName: nonEmptyTrimmedString(2, 120),
  organizationType: optionalNullableString(100),
  mission: optionalNullableString(500),
  timezone: z.string().trim().min(2).max(64).optional().default("America/Los_Angeles"),
  facility: z.object({
    name: nonEmptyTrimmedString(2, 120),
    address: optionalNullableString(500),
    type: optionalNullableString(100),
  }),
  selectedModules: z.array(workspaceModuleKeySchema).max(20).optional(),
  initialInvites: z.array(onboardingInviteItemSchema).max(20).optional().default([]),
});

export const createInvitationSchema = z.object({
  email: z.string().trim().email("Please provide a valid email address.").max(320),
  role: roleIdSchema,
  facility_ids: z.array(nonEmptyTrimmedString(1, 128)).max(50).optional().default([]),
});

export const inviteTokenParamSchema = z.object({
  token: z.string().trim().min(16, "Invalid invitation token.").max(256),
});

export const acceptInvitationBodySchema = z.object({
  token: z.string().trim().min(16, "Invalid invitation token.").max(256),
});

export const invitationIdParamSchema = z.object({
  id: nonEmptyTrimmedString(1, 128),
});

export type OnboardingOrganizationInput = z.infer<typeof onboardingOrganizationSchema>;
export type CreateInvitationInput = z.infer<typeof createInvitationSchema>;
