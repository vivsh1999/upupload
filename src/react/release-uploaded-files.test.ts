import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Plugin } from "../plugin/plugin";
import { artifact, emptyResult } from "../core/result";
import { serializeForStorage } from "./persistence";
import {
  useFileUpload,
  type BatchCompleteStats,
  type BatchProgressStats,
  type UploadAdapter,
  type UseFileUploadOptions,
  type UseFileUploadResult,
} from "./index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A plugin that emits one small artifact per file, so the pipeline finishes fast.
const passthrough = new Plugin<Record<string, never>>({
  id: "passthrough",
  name: "Passthrough",
  options: {},
  supports: () => true,
  run: async (_input, _opts, classif) => ({
    ...emptyResult(),
    artifacts: [
      artifact("web", new Blob(["x"], { type: "image/jpeg" }), `${classif.stemName}.jpg`),
    ],
  }),
});

const FILE_BYTES = 1234;

function makeFile(name = "photo.jpg"): File {
  return new File([new Uint8Array(FILE_BYTES)], name, {
    type: "image/jpeg",
    lastModified: 1_700_000_000_000,
  });
}

let container: HTMLDivElement;
let root: Root;
let hook: UseFileUploadResult;

function renderHook(options: UseFileUploadOptions) {
  function Harness() {
    hook = useFileUpload(options);
    return null;
  }
  act(() => root.render(createElement(Harness)));
}

function addFile(file: File) {
  const input = hook.getFileInputProps();
  act(() => {
    input.onChange?.({ target: { files: [file], value: "" } } as never);
  });
}

beforeEach(() => {
  container = document.createElement("div");
  root = createRoot(container);
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:mock");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

async function runUpload(options: Omit<UseFileUploadOptions, "plugins">) {
  const progress: BatchProgressStats[] = [];
  const complete: BatchCompleteStats[] = [];
  renderHook({
    plugins: [passthrough],
    onBatchProgress: (s) => progress.push(s),
    onBatchComplete: (s) => complete.push(s),
    ...options,
  });
  const file = makeFile();
  addFile(file);
  await act(async () => {
    await hook.startUpload();
  });
  return { file, progress, complete };
}

describe("releaseUploadedFiles", () => {
  it("is off by default: a completed item keeps its original File", async () => {
    const { file, complete } = await runUpload({ uploadAdapter: async () => {} });
    const item = hook.queue[0]!;
    expect(item.status).toBe("complete");
    expect(item.file).toBe(file);
    expect(item.file!.size).toBe(FILE_BYTES);
    expect(item.size).toBe(FILE_BYTES);
    expect(complete.at(-1)!.totalBytes).toBe(FILE_BYTES);

    // The hook still holds the bytes, so a pipeline retry re-queues the item.
    act(() => hook.retry(item.id));
    expect(hook.queue[0]!.status).toBe("idle");
  });

  it("releases the bytes of a completed upload and keeps byte totals", async () => {
    const { file, progress, complete } = await runUpload({
      uploadAdapter: async () => {},
      releaseUploadedFiles: true,
    });
    const item = hook.queue[0]!;
    expect(item.status).toBe("complete");
    expect(item.needsReselect).toBe(false);
    expect(item.file).not.toBe(file);
    expect(item.file).toBeInstanceOf(File);
    expect(item.file!.size).toBe(0);
    expect(item.file!.name).toBe(file.name);
    expect(item.file!.type).toBe(file.type);
    expect(item.file!.lastModified).toBe(file.lastModified);
    expect(item.size).toBe(FILE_BYTES);

    expect(complete.at(-1)!.totalBytes).toBe(FILE_BYTES);
    expect(progress.at(-1)!.totalBytes).toBe(FILE_BYTES);

    // A second batch reports the released file's bytes as uploaded.
    progress.length = 0;
    addFile(makeFile("second.jpg"));
    await act(async () => {
      await hook.startUpload();
    });
    expect(progress[0]).toEqual({
      totalFiles: 2,
      succeeded: 1,
      failed: 0,
      totalBytes: 2 * FILE_BYTES,
      uploadedBytes: FILE_BYTES,
    });
    expect(complete.at(-1)!.totalBytes).toBe(2 * FILE_BYTES);
    expect(hook.queue.map((q) => q.file!.size)).toEqual([0, 0]);

    // The hook no longer holds the File: a pipeline retry has nothing to re-process.
    act(() => hook.retry(item.id));
    expect(hook.queue[0]!.status).toBe("complete");
  });

  it("matches the default option's byte stats exactly", async () => {
    const twoBatches = async (releaseUploadedFiles: boolean) => {
      const run = await runUpload({ uploadAdapter: async () => {}, releaseUploadedFiles });
      addFile(makeFile("second.jpg"));
      await act(async () => {
        await hook.startUpload();
      });
      return run;
    };
    const off = await twoBatches(false);
    act(() => root.unmount());
    root = createRoot(container);
    const on = await twoBatches(true);
    expect(on.progress).toEqual(off.progress);
    const { totalTimeMs: _a, ...offStats } = off.complete.at(-1)!;
    const { totalTimeMs: _b, ...onStats } = on.complete.at(-1)!;
    expect(onStats).toEqual(offStats);
  });

  it("releases the bytes when retryUpload completes", async () => {
    let fail = true;
    const adapter: UploadAdapter = async () => {
      if (fail) throw new Error("network down");
    };
    const { file, progress } = await runUpload({
      uploadAdapter: adapter,
      releaseUploadedFiles: true,
    });
    const failed = hook.queue[0]!;
    expect(failed.status).toBe("error");
    // A failed upload keeps its bytes so it can be retried.
    expect(failed.file).toBe(file);

    fail = false;
    await act(async () => {
      // `retryUpload` is typed `void` but returns its promise; await it so act() settles.
      await (hook.retryUpload(failed.id) as unknown as Promise<void>);
    });
    const item = hook.queue[0]!;
    expect(item.status).toBe("complete");
    expect(item.file!.size).toBe(0);
    expect(item.file!.name).toBe(file.name);
    expect(item.size).toBe(FILE_BYTES);
    expect(progress.at(-1)!.totalBytes).toBe(FILE_BYTES);

    act(() => hook.retry(item.id));
    expect(hook.queue[0]!.status).toBe("complete");
  });

  it("keeps the original File on retryUpload when the option is off", async () => {
    let fail = true;
    const { file } = await runUpload({
      uploadAdapter: async () => {
        if (fail) throw new Error("network down");
      },
    });
    fail = false;
    await act(async () => {
      await (hook.retryUpload(hook.queue[0]!.id) as unknown as Promise<void>);
    });
    expect(hook.queue[0]!.status).toBe("complete");
    expect(hook.queue[0]!.file).toBe(file);
  });

  it("records the real size in IndexedDB for a released item", async () => {
    await runUpload({ uploadAdapter: async () => {}, releaseUploadedFiles: true });
    const [stored] = serializeForStorage([hook.queue[0]!]);
    expect(stored!.fileSize).toBe(FILE_BYTES);
    expect(stored!.fileName).toBe("photo.jpg");
  });
});
