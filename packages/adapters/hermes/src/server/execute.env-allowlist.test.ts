/**
 * Environment allowlist regression test for the hermes-local adapter.
 *
 * The adapter used to start every run with a full copy of the server's
 * process.env, so any secret the server held (status token, provider keys,
 * DB creds) was readable from inside the agent. These tests pin the fix:
 * server secrets stay out of the spawned env, while the vars a run needs
 * still come through.
 *
 * @see DUM-3763
 */

import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return {
    ...actual,
    runChildProcess: vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
    })),
  };
});

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(async () => ""),
  writeFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
  access: vi.fn(async () => undefined),
  readdir: vi.fn(async () => []),
  stat: vi.fn(async () => ({ isFile: () => true, isDirectory: () => false })),
}));

import { execute } from "./execute.js";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";

function makeCtx(configOverrides: Record<string, unknown> = {}) {
  return {
    ctx: {
      runId: "test-run-1",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Hermes",
        adapterType: "hermes_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command: "/usr/bin/hermes",
        timeoutSec: 60,
        graceSec: 5,
        ...configOverrides,
      },
      context: {
        taskId: "task-42",
        issueId: "issue-abc",
        wakeReason: "heartbeat",
        paperclipWake: null,
      },
      onLog: vi.fn(async () => undefined),
      onMeta: vi.fn(async () => undefined),
      onSpawn: vi.fn(async () => undefined),
    } satisfies Record<string, unknown>,
  };
}

// Helper to set process.env entries for a test and restore them after.
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function getSpawnedEnv(): Record<string, string> {
  const mocked = vi.mocked(serverUtils.runChildProcess);
  expect(mocked.mock.calls.length).toBeGreaterThan(0);
  const lastCall = mocked.mock.calls[mocked.mock.calls.length - 1];
  return (lastCall[3] as { env: Record<string, string> }).env;
}

async function runSpawn(configOverrides: Record<string, unknown> = {}): Promise<Record<string, string>> {
  const { ctx } = makeCtx(configOverrides);
  try {
    await execute(ctx as any);
  } catch {
    // execute may fail if hermes binary is missing — we only inspect opts.env.
  }
  return getSpawnedEnv();
}

describe("hermes-local adapter env allowlist", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("secrets are dropped", () => {
    it("does not forward PAPERCLIP_DEV_SERVER_STATUS_TOKEN", async () => {
      await withEnv({ PAPERCLIP_DEV_SERVER_STATUS_TOKEN: "fake-dev-token" }, async () => {
        const env = await runSpawn();
        expect(env.PAPERCLIP_DEV_SERVER_STATUS_TOKEN).toBeUndefined();
      });
    });

    it("does not forward *_SECRET variables", async () => {
      await withEnv({ APP_SECRET: "fake-app-secret" }, async () => {
        const env = await runSpawn();
        expect(env.APP_SECRET).toBeUndefined();
      });
    });

    it("does not forward *_KEY variables", async () => {
      await withEnv({ DATABASE_KEY: "fake-db-key" }, async () => {
        const env = await runSpawn();
        expect(env.DATABASE_KEY).toBeUndefined();
      });
    });

    it("does not forward any server-only var absent from the allowlist", async () => {
      await withEnv({ NOTION_TOKEN: "fake-notion" }, async () => {
        const env = await runSpawn();
        expect(env.NOTION_TOKEN).toBeUndefined();
      });
    });
  });

  describe("required vars are forwarded", () => {
    it("forwards PATH, HOME", async () => {
      await withEnv({ PATH: "/usr/bin:/bin", HOME: "/home/testagent" }, async () => {
        const env = await runSpawn();
        expect(env.PATH).toBe("/usr/bin:/bin");
        expect(env.HOME).toBe("/home/testagent");
      });
    });

    it("forwards PAPERCLIP_RUN_ID from the run context", async () => {
      const env = await runSpawn();
      expect(env.PAPERCLIP_RUN_ID).toBe("test-run-1");
    });

    it("forwards PAPERCLIP_API_URL from buildPaperclipEnv", async () => {
      const env = await runSpawn();
      expect(typeof env.PAPERCLIP_API_URL).toBe("string");
      expect(env.PAPERCLIP_API_URL.length).toBeGreaterThan(0);
    });

    it("forwards task/wake variables from the wake context", async () => {
      const env = await runSpawn();
      expect(env.PAPERCLIP_TASK_ID).toBe("task-42");
      expect(env.PAPERCLIP_WAKE_REASON).toBe("heartbeat");
    });

    it("config env still reaches the spawned env", async () => {
      const env = await runSpawn({ env: { HERMES_EXTRA_FLAG: "on" } });
      expect(env.HERMES_EXTRA_FLAG).toBe("on");
    });

    it("config env is not blocked by the allowlist", async () => {
      // A secret-style name in config.env is an operator's explicit choice
      // and must still be forwarded — the allowlist only gates inherited vars.
      const env = await runSpawn({ env: { APP_SECRET: "operator-set" } });
      expect(env.APP_SECRET).toBe("operator-set");
    });
  });
});
