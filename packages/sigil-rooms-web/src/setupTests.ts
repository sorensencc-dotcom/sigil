import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  cleanup();
  // Specs that opt into `@vitest-environment node` (for example api/client.boards.spec.ts) have no
  // DOM storage, so only clear it where the environment provides it.
  if (typeof sessionStorage !== 'undefined') sessionStorage.clear();
});
