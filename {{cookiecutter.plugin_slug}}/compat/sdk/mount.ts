// Type conformance with the platform's TypeScript SDK (see authorization.ts). tests/compat.sh copies
// web/src/context.ts next to this file as mount-context.ts. A provider has no frontend and no such check.
// The mount contract names browser types (HTMLElement); the backend's own build has no DOM library.
/// <reference lib="dom" />
/// <reference lib="dom.asynciterable" />
import type { MountContext as PlatformMountContext } from "@fuzzypeanut/sdk";
import type { MountContext } from "./mount-context";

// The Shell mounts the module with the platform's MountContext; the module reads it through its mirror.
export const mounted = (context: PlatformMountContext): MountContext => context;
