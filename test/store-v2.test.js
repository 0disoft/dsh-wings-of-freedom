import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import {
  STORE_V2_SCHEMA,
  STORE_V2_VERSION,
  transactStore,
  withStoreRead,
  storeCurrentDir,
  storeManifestPath,
  storeGenerationDir,
  readStoreManifest,
  readStoreFile,
  listStoreFiles,
  listStoreGenerations,
  verifyStore,
  ensureStore,
  beginGeneration,
  migrateStoreV2,
  createStoreV2,
  storeLockPath,
  refreshStoreManifestConfig,
} from "../lib/store-v2.js";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeFile(root, rel, data) {
  const file = path.join(root, ...rel.split("/"));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data, "utf8");
  return file;
}

async function listDirNames(dir) {
  try { return (await fs.readdir(dir)).sort(); } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

test("empty store initializes generation 0 and verifies", async (t) => {
  const root = await tmp("wings-store-empty-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const manifest = await ensureStore(root);
  assert.equal(manifest.schema, STORE_V2_SCHEMA);
  assert.equal(manifest.schemaVersion, STORE_V2_VERSION);
  assert.equal(manifest.generation, 0);
  assert.equal(manifest.parentGeneration, null);
  assert.equal(manifest.reason, "init");
  assert.deepEqual(manifest.entries, {});
  assert.deepEqual(manifest.config, { revision: null, sha256: null });
  assert.equal(manifest.history.length, 1);
  assert.equal(manifest.history[0].generationId, manifest.generationId);
  assert.equal(manifest.history[0].reason, "init");

  const current = storeCurrentDir(root);
  assert.equal(await fs.readlink(current), path.join("generations", manifest.generationId));
  assert.deepEqual(await listStoreFiles(root), []);
  assert.deepEqual(await listStoreGenerations(root), manifest.history);

  const verification = await verifyStore(root);
  assert.equal(verification.ok, true, verification.problems.join("; "));
  assert.equal(verification.generation, 0);
  assert.equal(verification.generationId, manifest.generationId);
  assert.equal(verification.entries, 0);
  assert.deepEqual(verification.problems, []);
  assert.deepEqual(await readStoreManifest(root), manifest);
});

test("transactStore commit records entries, hashes, bytes, config revision, parent and history", async (t) => {
  const root = await tmp("wings-store-commit-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const initial = await ensureStore(root);
  const configText = `{"revision":42,"model":"x"}`;
  const promptText = "# prompt";
  const runText = `{"goal":"a"}`;
  const returned = await transactStore(root, async (base, tx) => {
    await fs.writeFile(path.join(base, "wings.config.json"), configText, "utf8");
    await fs.mkdir(path.join(base, "prompts"), { recursive: true });
    await fs.writeFile(path.join(base, "prompts", "system.md"), promptText, "utf8");
    await fs.writeFile(path.join(base, "session.key"), "secret-key", "utf8");
    await tx.put("runs/r1/best.json", runText);
    return "ok";
  }, { reason: "test-commit" });
  assert.equal(returned, "ok");

  const manifest = await readStoreManifest(root);
  assert.equal(manifest.generation, initial.generation + 1);
  assert.equal(manifest.parentGeneration, initial.generationId);
  assert.equal(manifest.reason, "test-commit");
  assert.equal(manifest.history.length, initial.history.length + 1);
  assert.deepEqual(manifest.history[0], initial.history[0]);
  const last = manifest.history.at(-1);
  assert.equal(last.generation, manifest.generation);
  assert.equal(last.generationId, manifest.generationId);
  assert.equal(last.parentGeneration, initial.generationId);
  assert.equal(last.reason, "test-commit");
  assert.equal(last.entries, 4);

  const expected = {
    "wings.config.json": Buffer.from(configText),
    "prompts/system.md": Buffer.from(promptText),
    "session.key": Buffer.from("secret-key"),
    "runs/r1/best.json": Buffer.from(runText),
  };
  assert.deepEqual(Object.keys(manifest.entries).sort(), Object.keys(expected).sort());
  for (const [key, data] of Object.entries(expected)) {
    assert.equal(manifest.entries[key].bytes, data.length);
    assert.equal(manifest.entries[key].sha256, sha256(data));
  }
  assert.equal(manifest.config.revision, 42);
  assert.equal(manifest.config.sha256, sha256(Buffer.from(configText)));

  assert.equal(await fs.readFile(path.join(root, "wings.config.json"), "utf8"), configText);
  assert.equal(await fs.readFile(path.join(root, "prompts", "system.md"), "utf8"), promptText);
  assert.equal(await fs.readFile(path.join(root, "session.key"), "utf8"), "secret-key");
  assert.equal(existsSync(path.join(root, "runs")), false);
  assert.equal(await fs.readlink(storeCurrentDir(root)), path.join("generations", manifest.generationId));

  assert.equal(await readStoreFile(root, "runs/r1/best.json", { encoding: "utf8" }), runText);
  assert.deepEqual((await listStoreFiles(root)).sort(), Object.keys(expected).sort());
  assert.deepEqual(await listStoreFiles(root, "runs"), ["runs/r1/best.json"]);
  assert.equal((await verifyStore(root)).ok, true);
  assert.deepEqual(await listStoreGenerations(root), manifest.history);
});

test("transaction rolls back when the callback throws", async (t) => {
  const root = await tmp("wings-store-rollback-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await transactStore(root, async (base, tx) => {
    await tx.put("runs/base.txt", "base");
  });
  const before = await readStoreManifest(root);
  const generationsBefore = await listDirNames(path.join(root, "store", "v2", "generations"));
  await assert.rejects(() => transactStore(root, async (base, tx) => {
    await tx.put("runs/base.txt", "changed");
    await tx.put("runs/new.txt", "new");
    await fs.writeFile(path.join(base, "wings.config.json"), `{"revision":9}`, "utf8");
    throw new Error("boom");
  }), /boom/);
  const after = await readStoreManifest(root);
  assert.equal(after.generation, before.generation);
  assert.equal(after.generationId, before.generationId);
  assert.deepEqual(after.entries, before.entries);
  assert.equal(await readStoreFile(root, "runs/base.txt", { encoding: "utf8" }), "base");
  await assert.rejects(() => readStoreFile(root, "runs/new.txt"), { code: "ENOENT" });
  assert.deepEqual(await listDirNames(path.join(root, "store", "v2", "generations")), generationsBefore);
  assert.equal(existsSync(path.join(root, "wings.config.json")), false);
  assert.equal((await verifyStore(root)).ok, true);
});

test("transaction abort rolls back without auto-commit", async (t) => {
  const root = await tmp("wings-store-abort-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await transactStore(root, async (base, tx) => {
    await tx.put("runs/base.txt", "base");
  });
  const before = await readStoreManifest(root);
  const generationsBefore = await listDirNames(path.join(root, "store", "v2", "generations"));

  const value = await transactStore(root, async (base, tx) => {
    await tx.put("runs/aborted.txt", "nope");
    await tx.abort();
    return "aborted";
  });
  assert.equal(value, "aborted");
  assert.equal((await readStoreManifest(root)).generationId, before.generationId);
  await assert.rejects(() => readStoreFile(root, "runs/aborted.txt"), { code: "ENOENT" });
  assert.deepEqual(await listDirNames(path.join(root, "store", "v2", "generations")), generationsBefore);
  assert.equal((await verifyStore(root)).ok, true);

  await assert.rejects(() => transactStore(root, async (base, tx) => {
    await tx.put("runs/aborted2.txt", "nope");
    await tx.abort();
    throw new Error("after abort");
  }), /after abort/);
  const after = await readStoreManifest(root);
  assert.equal(after.generationId, before.generationId);
  assert.equal(after.history.length, before.history.length);
  await assert.rejects(() => readStoreFile(root, "runs/aborted2.txt"), { code: "ENOENT" });
  assert.deepEqual(await listDirNames(path.join(root, "store", "v2", "generations")), generationsBefore);
  assert.equal(await readStoreFile(root, "runs/base.txt", { encoding: "utf8" }), "base");
  assert.equal((await verifyStore(root)).ok, true);
});

test("concurrent transactions serialize and preserve the parent chain", async (t) => {
  const root = await tmp("wings-store-concurrent-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const initial = await ensureStore(root);
  const total = 6;
  await Promise.all(Array.from({ length: total }, (_, index) => transactStore(root, async (base, tx) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    let count = 0;
    try {
      count = Number(await tx.read("counts/counter.txt", { encoding: "utf8" }));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await tx.put("counts/counter.txt", String(count + 1));
    await tx.put(`runs/concurrent-${index}.txt`, `worker-${index}`);
  }, { reason: "concurrent" })));

  const manifest = await readStoreManifest(root);
  assert.equal(await readStoreFile(root, "counts/counter.txt", { encoding: "utf8" }), String(total));
  assert.equal(manifest.generation, initial.generation + total);
  assert.equal(manifest.history.length, initial.history.length + total);
  for (let i = 1; i < manifest.history.length; i += 1) {
    assert.equal(manifest.history[i].parentGeneration, manifest.history[i - 1].generationId);
  }
  assert.deepEqual(
    (await listStoreFiles(root, "runs")).sort(),
    Array.from({ length: total }, (_, index) => `runs/concurrent-${index}.txt`).sort(),
  );
  assert.equal((await verifyStore(root)).ok, true);
});

test("withStoreRead reads current generation and reuses active transactions", async (t) => {
  const root = await tmp("wings-store-read-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await transactStore(root, async (base, tx) => {
    await tx.put("runs/a.txt", "a");
  });
  const result = await withStoreRead(root, async (base, meta) => {
    assert.equal(base, storeCurrentDir(root));
    assert.equal(meta.manifest.generation, 1);
    assert.equal(await fs.readFile(path.join(base, "runs", "a.txt"), "utf8"), "a");
    return "read";
  });
  assert.equal(result, "read");

  const nestedBases = [];
  let outerBase = null;
  await transactStore(root, async (base, tx) => {
    outerBase = base;
    await tx.put("runs/b.txt", "b");
    const readInside = await withStoreRead(root, async (inner) => {
      nestedBases.push(inner);
      return fs.readFile(path.join(inner, "runs", "b.txt"), "utf8");
    });
    assert.equal(readInside, "b");
    nestedBases.push(await withStoreRead(base, async (inner) => inner));
    nestedBases.push(await transactStore(root, async (nested, nestedTx) => {
      await nestedTx.put("runs/c.txt", "c");
      return nested;
    }));
    nestedBases.push(await transactStore(base, async (nested) => {
      await fs.writeFile(path.join(nested, "runs", "d.txt"), "d", "utf8");
      return nested;
    }));
  });
  assert.equal(nestedBases.length, 4);
  assert.ok(nestedBases.every((entry) => entry === outerBase));
  assert.deepEqual((await listStoreFiles(root, "runs")).sort(), ["runs/a.txt", "runs/b.txt", "runs/c.txt", "runs/d.txt"]);
  assert.equal(await readStoreFile(root, "runs/c.txt", { encoding: "utf8" }), "c");
  assert.equal(await readStoreFile(root, "runs/d.txt", { encoding: "utf8" }), "d");
  const manifest = await readStoreManifest(root);
  assert.equal(manifest.generation, 2);
});

test("deferred store calls started in a completed transaction do not reuse its staging", async (t) => {
  const root = await tmp("wings-store-deferred-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let runLater = null;
  await transactStore(root, async (base, tx) => {
    await tx.put("runs/a.txt", "a");
    runLater = () => transactStore(root, async (inner, innerTx) => {
      await innerTx.put("runs/b.txt", "b");
      return inner;
    });
  });
  const innerDir = await runLater();
  const manifest = await readStoreManifest(root);
  assert.equal(manifest.generation, 2);
  assert.notEqual(innerDir, storeGenerationDir(root, manifest.parentGeneration));
  assert.equal(await readStoreFile(root, "runs/a.txt", { encoding: "utf8" }), "a");
  assert.equal(await readStoreFile(root, "runs/b.txt", { encoding: "utf8" }), "b");
  assert.equal((await verifyStore(root)).ok, true);
});

test("store keys support read, put, remove and list and reject traversal", async (t) => {
  const root = await tmp("wings-store-keys-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await ensureStore(root);
  await transactStore(root, async (base, tx) => {
    await tx.put("runs/a.txt", "alpha");
    await tx.put("runs/sub/b.txt", Buffer.from("beta"));
    await tx.put("profiles/p.json", `{"id":"p"}`);
    assert.equal(await tx.read("runs/a.txt", { encoding: "utf8" }), "alpha");
    assert.equal((await tx.read("runs/sub/b.txt")).toString("utf8"), "beta");
    assert.deepEqual((await tx.list()).sort(), ["profiles/p.json", "runs/a.txt", "runs/sub/b.txt"]);
    assert.deepEqual((await tx.list("runs")).sort(), ["runs/a.txt", "runs/sub/b.txt"]);
    assert.deepEqual(await tx.list("runs/sub"), ["runs/sub/b.txt"]);
    assert.deepEqual(await tx.list("runs/"), ["runs/a.txt", "runs/sub/b.txt"]);
    assert.deepEqual(await tx.list("profiles/p.json"), ["profiles/p.json"]);
    await tx.remove("runs/a.txt");
    assert.deepEqual(await tx.list("runs"), ["runs/sub/b.txt"]);
    assert.deepEqual(await tx.list("runs/"), ["runs/sub/b.txt"]);
    await assert.rejects(() => tx.read("../escape"), /store key is invalid/);
    await assert.rejects(() => tx.put("../escape", "x"), /store key is invalid/);
    await assert.rejects(() => tx.put("/abs", "x"), /store key is invalid/);
    await assert.rejects(() => tx.put("..\\escape", "x"), /store key is invalid/);
    await assert.rejects(() => tx.put("a/../b", "x"), /store key is invalid/);
    await assert.rejects(() => tx.put("", "x"), /store key is invalid/);
    await assert.rejects(() => tx.list(".."), /store key is invalid/);
  });
  assert.equal(await readStoreFile(root, "runs/sub/b.txt", { encoding: "utf8" }), "beta");
  await assert.rejects(() => readStoreFile(root, "../escape"), /store key is invalid/);
  await assert.rejects(() => listStoreFiles(root, "../"), /store key is invalid/);
  assert.deepEqual(await listStoreFiles(root, "runs"), ["runs/sub/b.txt"]);
  assert.deepEqual(await listStoreFiles(root, "runs/"), ["runs/sub/b.txt"]);
  assert.equal(existsSync(path.join(root, "escape")), false);

  const store = createStoreV2(root);
  await store.remove("runs/sub/b.txt");
  await assert.rejects(() => readStoreFile(root, "runs/sub/b.txt"), { code: "ENOENT" });
  await store.write("runs/w.txt", "w");
  assert.equal(await store.read("runs/w.txt", { encoding: "utf8" }), "w");
  assert.ok((await store.list("runs")).includes("runs/w.txt"));
  assert.equal((await store.verify()).ok, true);
});

test("snapshot copies the current generation and supports destDir", async (t) => {
  const root = await tmp("wings-store-snapshot-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await ensureStore(root);
  await transactStore(root, async (base, tx) => {
    await fs.writeFile(path.join(base, "wings.config.json"), `{"revision":1}`, "utf8");
    await fs.mkdir(path.join(base, "prompts"), { recursive: true });
    await fs.writeFile(path.join(base, "prompts", "p.md"), "prompt", "utf8");
    await tx.put("runs/r1/best.json", "run");
  });
  const store = createStoreV2(root);
  const destParent = await tmp("wings-store-snapshot-dest-");
  t.after(() => fs.rm(destParent, { recursive: true, force: true }));
  const destDir = path.join(destParent, "snapshot");

  const snap = await store.snapshot({ destDir });
  const manifest = await readStoreManifest(root);
  assert.equal(snap.generationId, manifest.generationId);
  assert.equal(snap.directory, destDir);
  assert.equal(snap.rootDir, destDir);
  assert.equal(snap.manifest.generationId, manifest.generationId);
  assert.equal(existsSync(path.join(destDir, "store")), false);
  assert.equal(await fs.readFile(path.join(destDir, "runs", "r1", "best.json"), "utf8"), "run");
  assert.equal(await fs.readFile(path.join(destDir, "prompts", "p.md"), "utf8"), "prompt");
  assert.equal(await fs.readFile(path.join(destDir, "wings.config.json"), "utf8"), `{"revision":1}`);

  const plain = await store.snapshot();
  assert.equal(plain.directory, storeCurrentDir(root));
  assert.equal(plain.generationId, manifest.generationId);

  let staged;
  await transactStore(root, async (base, tx) => {
    await tx.put("runs/r2/best.json", "staged");
    staged = await store.snapshot({ destDir });
    assert.equal(staged.generationId, tx.generationId);
  });
  assert.equal(await fs.readFile(path.join(destDir, "runs", "r2", "best.json"), "utf8"), "staged");
  assert.equal((await store.snapshot({ destDir })).generationId, (await readStoreManifest(root)).generationId);
});

test("verifyStore detects tampered files, extra files and manifest/current mismatch", async (t) => {
  const root = await tmp("wings-store-verify-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const first = await ensureStore(root);
  await transactStore(root, async (base, tx) => {
    await fs.writeFile(path.join(base, "wings.config.json"), `{"revision":1}`, "utf8");
    await tx.put("runs/r1/best.json", "run-a");
  });
  const committed = await readStoreManifest(root);
  assert.equal((await verifyStore(root)).ok, true);
  const genDir = storeGenerationDir(root, committed.generationId);
  const file = path.join(genDir, "runs", "r1", "best.json");

  await fs.writeFile(file, "run-b", "utf8");
  let result = await verifyStore(root);
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((problem) => problem.includes("runs/r1/best.json") && problem.includes("sha256 mismatch")));
  await fs.writeFile(file, "run-a", "utf8");
  assert.equal((await verifyStore(root)).ok, true);

  await fs.writeFile(path.join(genDir, "runs", "extra.txt"), "x", "utf8");
  result = await verifyStore(root);
  assert.equal(result.ok, false);
  assert.ok(result.problems.includes("runs/extra.txt: missing from manifest"));
  await fs.rm(path.join(genDir, "runs", "extra.txt"));
  assert.equal((await verifyStore(root)).ok, true);

  const current = storeCurrentDir(root);
  await fs.rm(current, { force: true });
  await fs.symlink(path.join("generations", first.generationId), current, "dir");
  result = await verifyStore(root);
  assert.equal(result.ok, false);
  assert.ok(result.problems.includes("current pointer does not match manifest generation"));
  await fs.rm(current, { force: true });
  result = await verifyStore(root);
  assert.equal(result.ok, false);
  assert.ok(result.problems.includes("current pointer is missing"));
  await fs.symlink(path.join("generations", committed.generationId), current, "dir");
  assert.equal((await verifyStore(root)).ok, true);

  const missingRoot = await tmp("wings-store-nomanifest-");
  t.after(() => fs.rm(missingRoot, { recursive: true, force: true }));
  result = await verifyStore(missingRoot);
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, ["store v2 manifest is missing"]);
});

test("beginGeneration commits or aborts and releases the store lock", async (t) => {
  const root = await tmp("wings-store-begin-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const base = await ensureStore(root);
  const tx = await beginGeneration(root, { reason: "manual" });
  assert.equal(tx.parentGeneration, base.generationId);
  assert.equal(tx.generation, base.generation + 1);
  await tx.put("runs/manual/a.txt", "manual");
  const next = await tx.commit();
  assert.equal(next.reason, "manual");
  assert.equal(next.parentGeneration, base.generationId);
  assert.equal(next.generation, base.generation + 1);
  assert.equal(await tx.commit(), null);
  assert.equal(await readStoreFile(root, "runs/manual/a.txt", { encoding: "utf8" }), "manual");
  await transactStore(root, async (dir, follow) => {
    await follow.put("runs/followup.txt", "ok");
  });
  assert.equal(await readStoreFile(root, "runs/followup.txt", { encoding: "utf8" }), "ok");

  const beforeAbort = await readStoreManifest(root);
  const aborted = await beginGeneration(root);
  await aborted.put("runs/aborted.txt", "no");
  const abortedDir = storeGenerationDir(root, aborted.generationId);
  assert.equal(existsSync(abortedDir), true);
  await aborted.abort();
  assert.equal(existsSync(abortedDir), false);
  assert.equal(await aborted.commit(), null);
  assert.equal((await readStoreManifest(root)).generationId, beforeAbort.generationId);
  await transactStore(root, async (dir, after) => {
    await after.put("runs/after-abort.txt", "ok");
  });
  assert.equal(await readStoreFile(root, "runs/after-abort.txt", { encoding: "utf8" }), "ok");
  assert.equal((await verifyStore(root)).ok, true);
});

test("root config, prompt and lock files are overlaid and mirrored while legacy root domain files are ignored", async (t) => {
  const root = await tmp("wings-store-root-overlay-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeFile(root, "wings.config.json", `{"revision":1}`);
  await writeFile(root, "prompts/a.md", "old prompt");
  await writeFile(root, "session.key", "old-key");
  await writeFile(root, "runs/legacy/best.json", "legacy-run");
  await writeFile(root, "live-requests.jsonl", "legacy-audit");
  await writeFile(root, "live-requests.jsonl.1", "legacy-audit-rotated");

  const initial = await ensureStore(root);
  assert.deepEqual(Object.keys(initial.entries).sort(), ["prompts/a.md", "session.key", "wings.config.json"]);
  assert.deepEqual((await listStoreFiles(root)).sort(), ["prompts/a.md", "session.key", "wings.config.json"]);
  await assert.rejects(() => readStoreFile(root, "runs/legacy/best.json"), { code: "ENOENT" });
  assert.equal(initial.config.revision, 1);

  await transactStore(root, async (base, tx) => {
    await fs.writeFile(path.join(base, "wings.config.json"), `{"revision":2}`, "utf8");
    await fs.writeFile(path.join(base, "prompts", "a.md"), "new prompt", "utf8");
    await fs.mkdir(path.join(base, "prompts", "nested"), { recursive: true });
    await fs.writeFile(path.join(base, "prompts", "nested", "b.md"), "b", "utf8");
    await fs.writeFile(path.join(base, "session.key"), "new-key", "utf8");
    await tx.put("runs/r1/best.json", "fresh-run");
  });
  let manifest = await readStoreManifest(root);
  assert.equal(manifest.config.revision, 2);
  assert.equal(await fs.readFile(path.join(root, "wings.config.json"), "utf8"), `{"revision":2}`);
  assert.equal(await fs.readFile(path.join(root, "prompts", "a.md"), "utf8"), "new prompt");
  assert.equal(await fs.readFile(path.join(root, "prompts", "nested", "b.md"), "utf8"), "b");
  assert.equal(await fs.readFile(path.join(root, "session.key"), "utf8"), "new-key");
  assert.equal(await fs.readFile(path.join(root, "runs", "legacy", "best.json"), "utf8"), "legacy-run");
  assert.equal(await fs.readFile(path.join(root, "live-requests.jsonl"), "utf8"), "legacy-audit");
  assert.equal(await fs.readFile(path.join(root, "live-requests.jsonl.1"), "utf8"), "legacy-audit-rotated");
  assert.equal((await listStoreFiles(root, "runs")).includes("runs/legacy/best.json"), false);
  assert.equal((await listStoreFiles(root, "audit")).length, 0);

  await transactStore(root, async (base) => {
    await fs.rm(path.join(base, "prompts", "nested"), { recursive: true, force: true });
    await fs.rm(path.join(base, "session.key"), { force: true });
    await fs.writeFile(path.join(base, "wings.config.json"), `{"revision":3}`, "utf8");
  });
  manifest = await readStoreManifest(root);
  assert.equal(existsSync(path.join(root, "prompts", "nested")), false);
  assert.equal(existsSync(path.join(root, "session.key")), false);
  assert.equal(await fs.readFile(path.join(root, "prompts", "a.md"), "utf8"), "new prompt");
  assert.equal(manifest.config.revision, 3);
  assert.equal(await fs.readFile(path.join(root, "wings.config.json"), "utf8"), `{"revision":3}`);

  await transactStore(root, async (base) => {
    await fs.writeFile(path.join(root, "external.txt"), "external", "utf8");
    await fs.writeFile(path.join(base, "wings.config.json"), `{"revision":4}`, "utf8");
  });
  assert.equal(await fs.readFile(path.join(root, "external.txt"), "utf8"), "external");
  assert.equal(await fs.readFile(path.join(root, "wings.config.json"), "utf8"), `{"revision":4}`);
  assert.equal((await verifyStore(root)).ok, true);
});

test("config writes outside the transaction survive an unchanged-config commit", async (t) => {
  const root = await tmp("wings-store-config-race-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeFile(root, "wings.config.json", `{"revision":1}`);
  await ensureStore(root);
  await transactStore(root, async (base, tx) => {
    await fs.writeFile(path.join(root, "wings.config.json"), `{"revision":2}`, "utf8");
    assert.equal(refreshStoreManifestConfig(root), true);
    await tx.put("runs/race.txt", "ok");
  });
  assert.equal(await fs.readFile(path.join(root, "wings.config.json"), "utf8"), `{"revision":2}`);
  assert.equal(await readStoreFile(root, "wings.config.json", { encoding: "utf8" }), `{"revision":2}`);
  assert.equal((await readStoreManifest(root)).config.revision, 2);

  await transactStore(root, async (base, tx) => {
    await fs.writeFile(path.join(root, "wings.config.json"), `{"revision":3}`, "utf8");
    assert.equal(refreshStoreManifestConfig(root), true);
    await fs.writeFile(path.join(base, "wings.config.json"), `{"revision":4}`, "utf8");
    await tx.put("runs/both.txt", "ok");
  });
  assert.equal(await fs.readFile(path.join(root, "wings.config.json"), "utf8"), `{"revision":4}`);
  assert.equal((await readStoreManifest(root)).config.revision, 4);
  assert.equal((await verifyStore(root)).ok, true);
});

test("file timestamps survive subsequent transactions", async (t) => {
  const root = await tmp("wings-store-mtime-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeFile(root, "wings.config.json", `{"revision":1}`);
  await ensureStore(root);
  await transactStore(root, async (base, tx) => {
    await tx.put("runs/r1/best.json", "stable");
  });
  const fixed = new Date("2020-01-02T03:04:05.000Z");
  await fs.utimes(path.join(storeCurrentDir(root), "runs", "r1", "best.json"), fixed, fixed);
  await fs.utimes(path.join(root, "wings.config.json"), fixed, fixed);
  await transactStore(root, async (base, tx) => {
    await tx.put("runs/r2/other.json", "new");
  });
  const runStat = await fs.stat(path.join(storeCurrentDir(root), "runs", "r1", "best.json"));
  const rootConfigStat = await fs.stat(path.join(root, "wings.config.json"));
  const storeConfigStat = await fs.stat(path.join(storeCurrentDir(root), "wings.config.json"));
  assert.ok(Math.abs(runStat.mtimeMs - fixed.getTime()) < 2000, `run mtime drifted: ${runStat.mtimeMs}`);
  assert.ok(Math.abs(rootConfigStat.mtimeMs - fixed.getTime()) < 2000, `root config mtime drifted: ${rootConfigStat.mtimeMs}`);
  assert.ok(Math.abs(storeConfigStat.mtimeMs - fixed.getTime()) < 2000, `store config mtime drifted: ${storeConfigStat.mtimeMs}`);
  assert.equal(await readStoreFile(root, "runs/r1/best.json", { encoding: "utf8" }), "stable");
});

test("migrateStoreV2 dry-run, import, legacy root preservation and idempotency", async (t) => {
  const root = await tmp("wings-store-migrate-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeFile(root, "wings.config.json", `{"revision":3}`);
  await writeFile(root, "prompts/p.md", "prompt");
  await writeFile(root, "runs/r1/best.json", "run");
  await writeFile(root, "profiles/p1.json", `{"id":"p1"}`);
  await writeFile(root, "jobs/j1/job.json", `{"id":"j1"}`);
  await writeFile(root, "extensions/ext1/install.json", `{"id":"ext1"}`);
  await writeFile(root, "packs/pk1/pack.json", `{"id":"pk1"}`);
  await writeFile(root, "live-requests.jsonl", `{"event":"live"}`);
  await writeFile(root, "live-requests.jsonl.1", `{"event":"live-old"}`);
  await writeFile(root, "gate-audit.jsonl", `{"event":"gate"}`);
  await writeFile(root, "scopes/alpha/live-requests.jsonl", `{"event":"scoped"}`);
  await writeFile(root, "runs-index.json", `{"version":1}`);

  const dry = await migrateStoreV2({ root, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.already, false);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.generation, null);
  assert.equal(dry.generationId, null);
  assert.equal(dry.entries, null);
  assert.deepEqual(dry.counts, { runs: 1, profiles: 1, jobs: 1, extensions: 1, packs: 1, audit: 3 });
  assert.equal(existsSync(storeManifestPath(root)), false);
  assert.equal(existsSync(path.join(root, "runs", "r1", "best.json")), true);

  const migrated = await migrateStoreV2({ root });
  assert.equal(migrated.ok, true, migrated.problems.join("; "));
  assert.equal(migrated.already, false);
  assert.equal(migrated.dryRun, false);
  assert.equal(migrated.generation, 1);
  assert.equal(migrated.counts.runs, 1);
  const manifest = await readStoreManifest(root);
  assert.equal(manifest.schema, STORE_V2_SCHEMA);
  assert.equal(manifest.generation, 1);
  assert.equal(manifest.parentGeneration, null);
  assert.equal(manifest.reason, "migrate-v2");
  assert.equal(manifest.config.revision, 3);
  assert.equal(manifest.config.sha256, sha256(Buffer.from(`{"revision":3}`)));
  assert.equal(manifest.history.length, 1);
  assert.equal(manifest.history[0].reason, "migrate-v2");

  const keys = Object.keys(manifest.entries).sort();
  for (const key of [
    "wings.config.json",
    "prompts/p.md",
    "runs/r1/best.json",
    "profiles/p1.json",
    "jobs/j1/job.json",
    "extensions/ext1/install.json",
    "packs/pk1/pack.json",
    "runs-index.json",
    "audit/live-requests.jsonl",
    "audit/live-requests.jsonl.1",
    "audit/gate-audit.jsonl",
    "audit/scopes/alpha/live-requests.jsonl",
  ]) {
    assert.ok(keys.includes(key), `missing entry ${key}`);
  }
  for (const key of ["live-requests.jsonl", "gate-audit.jsonl", "scopes", "store"]) {
    assert.equal(keys.includes(key), false);
  }
  assert.equal(await readStoreFile(root, "audit/live-requests.jsonl", { encoding: "utf8" }), `{"event":"live"}`);
  assert.equal(await readStoreFile(root, "audit/live-requests.jsonl.1", { encoding: "utf8" }), `{"event":"live-old"}`);
  assert.equal(await readStoreFile(root, "audit/scopes/alpha/live-requests.jsonl", { encoding: "utf8" }), `{"event":"scoped"}`);
  assert.equal(await fs.readFile(path.join(root, "runs", "r1", "best.json"), "utf8"), "run");
  assert.equal(await fs.readFile(path.join(root, "live-requests.jsonl"), "utf8"), `{"event":"live"}`);
  assert.equal(await fs.readFile(path.join(root, "wings.config.json"), "utf8"), `{"revision":3}`);
  assert.equal((await verifyStore(root)).ok, true);

  await fs.writeFile(path.join(root, "live-requests.jsonl"), "root-mutated", "utf8");
  await transactStore(root, async (base, tx) => {
    await tx.put("runs/r1/extra.txt", "extra");
  });
  assert.equal(await readStoreFile(root, "audit/live-requests.jsonl", { encoding: "utf8" }), `{"event":"live"}`);
  assert.equal(await fs.readFile(path.join(root, "live-requests.jsonl"), "utf8"), "root-mutated");

  const beforeSecond = await readStoreManifest(root);
  const second = await migrateStoreV2({ root });
  assert.equal(second.ok, true, second.problems.join("; "));
  assert.equal(second.already, true);
  assert.equal(second.dryRun, false);
  assert.equal(second.generation, beforeSecond.generation);
  assert.equal(second.generationId, beforeSecond.generationId);
  assert.deepEqual(second.problems, []);
  const afterSecond = await readStoreManifest(root);
  assert.deepEqual(afterSecond, beforeSecond);
  const third = await migrateStoreV2({ root, dryRun: true });
  assert.equal(third.ok, true);
  assert.equal(third.already, true);
  assert.equal(third.dryRun, true);
  assert.equal(third.generationId, beforeSecond.generationId);
});

test("live store lock owner is not stolen after the stale interval", async (t) => {
  const root = await tmp("wings-store-live-lock-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await ensureStore(root);
  const lock = storeLockPath(root);
  await fs.writeFile(lock, JSON.stringify({ pid: process.pid, token: "held-by-live-owner", at: new Date().toISOString() }), "utf8");
  const old = new Date(Date.now() - 10 * 60 * 1000);
  await fs.utimes(lock, old, old);
  const pending = transactStore(root, async (base, tx) => {
    await tx.put("runs/waiting.txt", "ok");
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const held = JSON.parse(await fs.readFile(lock, "utf8"));
  assert.equal(held.token, "held-by-live-owner");
  await fs.rm(lock, { force: true });
  await pending;
  assert.equal(existsSync(lock), false);
  assert.equal(await readStoreFile(root, "runs/waiting.txt", { encoding: "utf8" }), "ok");
  assert.equal((await verifyStore(root)).ok, true);
});

test("stale incomplete store lock is recovered and releases cleanly", async (t) => {
  const root = await tmp("wings-store-lock-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await ensureStore(root);
  const lock = storeLockPath(root);
  await fs.writeFile(lock, "", "utf8");
  const past = new Date(Date.now() - 5000);
  await fs.utimes(lock, past, past);
  await transactStore(root, async (base, tx) => {
    await tx.put("runs/recovered.txt", "ok");
  });
  assert.equal(existsSync(lock), false);
  assert.equal(await readStoreFile(root, "runs/recovered.txt", { encoding: "utf8" }), "ok");
  assert.equal((await verifyStore(root)).ok, true);
});
