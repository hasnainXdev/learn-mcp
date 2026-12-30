/// <reference types="vite/client" />
import type { D1Migration } from "@cloudflare/vitest-plugin";

// Bindings that exist only in tests (see vitest.config.ts).
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      // "test" selects the deterministic test embedder (src/embeddings.ts).
      EMBEDDER: string;
      // Raises the write limit for most tests; the rate-limit tests remove it (src/state/user-object.ts).
      WRITE_LIMIT_PER_MINUTE?: string;
      // The same for the read limit of 120 a minute.
      READ_LIMIT_PER_MINUTE?: string;
    }
  }
}
