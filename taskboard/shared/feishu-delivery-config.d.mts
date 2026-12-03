export interface DeliveryConfigIssue {
  code: string;
  path: string;
  section: "delivery";
  message: string;
}

export interface DeliveryValidationOptions {
  mode?: "draft" | "activation";
  fields?: unknown[];
  stages?: unknown;
  uploadEnabled?: boolean;
  namingField?: unknown;
}

export const DELIVERY_STAGE_IDS: readonly ["initial", "first_review", "final_review"];

export function normalizeDeliveryConfig(value: unknown): unknown;

export function validateDeliveryConfig(
  value: unknown,
  options?: DeliveryValidationOptions,
): { value: unknown; issues: DeliveryConfigIssue[] };
