import { z } from "zod/v4";

// These IDs are hashes in a GUID-shaped representation, without UUID variant bits.
export const deviceIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
