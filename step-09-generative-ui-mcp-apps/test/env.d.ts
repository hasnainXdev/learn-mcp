/// <reference types="vite/client" />
import type { D1Migration } from "@cloudflare/vitest-plugin";

// Bindings that exist only in tests (see vitest.config.ts).
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      // "test" selects the deterministic test embedder (src/embeddings.ts).
      EMBEDDER: string;
    }
  }
}
