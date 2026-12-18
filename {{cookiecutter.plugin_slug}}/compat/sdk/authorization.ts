// Type conformance with the platform's TypeScript SDK. tests/compat.sh copies this file into a scratch copy
// of backend/src and type-checks it there against @fuzzypeanut/sdk built at the platform commit under test.
// It never ships.
import type { AuthorizationCheck as PlatformCheck } from "@fuzzypeanut/sdk/authorization";
import type { AuthorizationCheck } from "./auth";

// The check request this plugin sends is exactly the platform's, in both directions.
export const sent = (check: AuthorizationCheck): PlatformCheck => check;
export const accepted = (check: PlatformCheck): AuthorizationCheck => check;
