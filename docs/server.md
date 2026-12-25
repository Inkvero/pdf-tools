# Running inspections on a server

`inspect` bounds its own work (see the limits in the [README](../README.md#limits)), but it runs on the thread
that calls it. Between its steps it gives the event loop a turn; with the default limits no single step took longer
than about 130 ms on the hostile test files (see [SECURITY.md](../SECURITY.md#measured-worst-cases)). A crafted file
can still make an inspection use a few hundred megabytes before a limit stops it.

On a server that inspects uploads, run `inspect` outside the main thread. Which way depends on what must be
contained.

## A child process: hard isolation

A child process has its own heap, and the operating system ends it, not the server, when it runs out. This is the
setup to use when an upload must never be able to take the server down.

`inspect-child.mjs`:

```js
import { inspect, PdfToolsError } from '@inkvero/pdf-tools';

process.once('message', async ({ bytes, options }) => {
  try {
    const report = await inspect(bytes, options);
    process.send({ ok: true, report });
  } catch (error) {
    process.send({ ok: false, code: error instanceof PdfToolsError ? error.code : 'INTERNAL' });
  }
  process.disconnect();
});
```

The caller:

```js
import { fork } from 'node:child_process';

/** Inspects `bytes` in a child process; resolves to the report, or rejects with a code. */
export function inspectInChild(bytes, options = {}) {
  return new Promise((resolve, reject) => {
    const child = fork(new URL('./inspect-child.mjs', import.meta.url), [], {
      execArgv: ['--max-old-space-size=512'],
      serialization: 'advanced', // sends the Uint8Array as it is
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let answered = false;
    // A last guard; inspect has its own time limit (limits.timeoutMs).
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.once('message', (m) => {
      answered = true;
      clearTimeout(timer);
      if (m.ok) resolve(m.report);
      else reject(new Error(m.code));
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      // Out of memory, killed, or crashed: refuse the file.
      if (!answered) reject(new Error(`CRASHED ${signal ?? code}`));
    });
    child.send({ bytes, options });
  });
}
```

`--max-old-space-size` bounds the JavaScript heap. Decompressed stream data and the input itself live in
`ArrayBuffer` memory outside that heap; the library's own limits bound it (`maxBytes`, `maxStreamBytes`,
`maxInflateBytes`), and on Linux a cgroup or `prlimit --as` on the child bounds it absolutely. A file full of `obj`
keywords, which could take far more memory than its size while under every other limit, is refused under
`maxObjects`: at the default limits such a file usually peaks at [MEASURE rss, was 130 to 170 MB] of resident memory
in a fresh process ([MEASURE rss, was 183 MB] at most seen), and a file with just under 250 000 of them at [MEASURE rss,
was 140 to 205 MB]. A file full of `xref`, `trailer`, `startxref` or `endstream` keywords is refused the same way,
under `maxSections` or `maxObjects`, at [MEASURE rss, was 118 to 128 MB]. The most a file within the limits costs is
then a file of real objects and their values, and its memory follows `maxObjects` and `maxValues`: about [MEASURE rss,
was 365 MB] for the headers of 250 000 objects alone, about [MEASURE rss, was 270 MB] at 100 000 (each copy of an
object-stream member filed under another number counts as one of these objects). Values add by kind: over an
integer, about [MEASURE rss, was 50] bytes for each name or empty array, about [MEASURE rss, was 90] for each empty
dictionary and about [MEASURE rss, was 410] for each one-byte string, so that at the default limits 250 000 objects of
seven one-byte strings each take about [MEASURE rss, was 1 250 MB], and at `maxObjects` 100 000 with `maxValues`
1 000 000 a file takes up to about [MEASURE rss, was 630 MB]. (Resident memory, measured in a fresh Node [MEASURE Node
version] process on an Apple-silicon laptop; most runs within [MEASURE, was 20 MB] of each other, a rare run up to
[MEASURE, was 90 MB] higher.)

A server may set `maxObjects` lower than the default; files with fewer objects read exactly as before, and the memory
the worst file can take falls with the setting. At `maxObjects` 100 000, for example, a page tree of 200 000 nodes is
refused before any object is parsed, in about [MEASURE, s] and [MEASURE rss, MB] of resident memory. The worst file
within each setting, a page tree of one node per object just under it, read by `inspect()` at the other default
limits (heap: the highest `heapUsed` sampled every millisecond; resident: the highest resident memory sampled the same
way; both above the process before the call, the median of 5 runs in a fresh Node [MEASURE Node version] process on an
Apple-silicon laptop):

| `maxObjects` | Heap at the peak | Resident memory at the peak |
| --- | --- | --- |
| 250 000 (the default) | [MEASURE heap, MB] | [MEASURE rss, MB] |
| 150 000 | [MEASURE heap, MB] | [MEASURE rss, MB] |
| 100 000 | [MEASURE heap, MB] | [MEASURE rss, MB] |
| 50 000 | [MEASURE heap, MB] | [MEASURE rss, MB] |

Size the memory limit of the child from these figures (see [Measured worst cases](../SECURITY.md#measured-worst-cases)), and from your own value
of `maxObjects` if you change it. A file within the limits can still cost the whole time limit: many streams whose `/N`
and `/First` refer to objects with many definitions end with `TIMEOUT` at `timeoutMs`, giving the event loop its turns
until then. Starting a process costs some tens of milliseconds; a pool of children that each handle one file at a
time avoids that cost.

`test/isolation.test.ts` runs this setup, including a file that runs a child out of memory while the parent goes on.

## A worker thread: the main thread stays free

A worker thread with `resourceLimits` keeps the main thread responsive while a file is parsed, and starts faster
than a process. It does **not** reliably contain memory exhaustion. On Node 26 we measured, with
`maxOldGenerationSizeMb: 64`:

- an array of objects or long strings growing without end: the worker ends with `ERR_WORKER_OUT_OF_MEMORY`, and the
  process goes on;
- a `Map` or a long array of numbers growing without end: V8 reports "JavaScript heap out of memory" and **the whole
  process aborts** (exit code 134);
- `ArrayBuffer` memory: not limited by `resourceLimits` at all (2 GB allocated in a 64 MB worker).

So a worker is fine where the library's limits are trusted to bound the work, and the point is only to keep the
main thread free:

```js
import { Worker } from 'node:worker_threads';

const worker = new Worker(new URL('./inspect-worker.mjs', import.meta.url), {
  workerData: { bytes, options },
  resourceLimits: { maxOldGenerationSizeMb: 512 },
});
```

with `inspect-worker.mjs` doing what the child above does, through `parentPort.postMessage`. Use the child process
where an upload must never be able to end the server.

Refuse the upload on any rejection, and on any active-content count you do not accept.
