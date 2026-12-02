# Running inspections on a server

`inspect` bounds its own work (see the limits in the [README](../README.md#limits)), but it runs on the thread
that calls it. Between its steps it gives the event loop a turn, and with the default limits no single step takes
long (the longest measured is about 120 ms, see [SECURITY.md](../SECURITY.md#measured-worst-cases)); while a step
runs, nothing else on that thread does. A crafted file can also make an inspection use a few hundred megabytes before
a limit stops it.

On a server that inspects uploads, run `inspect` in a worker thread with `resourceLimits`. A file that costs too much
memory then ends that worker, not the process, and the main thread stays free while the worker parses.

`inspect-worker.mjs`:

```js
import { parentPort, workerData } from 'node:worker_threads';
import { inspect, PdfToolsError } from '@inkvero/pdf-tools';

try {
  const report = await inspect(workerData.bytes, workerData.options);
  parentPort.postMessage({ ok: true, report });
} catch (error) {
  parentPort.postMessage({ ok: false, code: error instanceof PdfToolsError ? error.code : 'INTERNAL' });
}
```

The caller:

```js
import { Worker } from 'node:worker_threads';

/** Inspects `bytes` in a worker; resolves to the report, or rejects with a code. */
export function inspectInWorker(bytes, options = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./inspect-worker.mjs', import.meta.url), {
      workerData: { bytes, options },
      resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
    });
    // A last guard in case the worker never answers; inspect has its own time limit (limits.timeoutMs).
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error('TIMEOUT'));
    }, 30_000);
    worker.once('message', (m) => {
      clearTimeout(timer);
      void worker.terminate();
      if (m.ok) resolve(m.report);
      else reject(new Error(m.code));
    });
    worker.once('error', (error) => {
      // ERR_WORKER_OUT_OF_MEMORY when the file needed more than the worker may use: refuse the file.
      clearTimeout(timer);
      reject(error);
    });
  });
}
```

`workerData` copies the bytes into the worker. The `signal` option cannot be passed to a worker; to stop an
inspection there, terminate the worker.

Refuse the upload on any rejection, and on any active-content count you do not accept. The test
`test/worker.test.ts` runs this setup, including a file that runs a worker out of memory.
