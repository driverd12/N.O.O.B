import json
import shutil
import subprocess
import unittest
from pathlib import Path


APP_JS = Path(__file__).resolve().parents[1] / "gateway" / "noob_gateway" / "static" / "app.js"


@unittest.skipUnless(shutil.which("node"), "Node.js is required for browser helper tests")
class GatewayStaticTests(unittest.TestCase):
    def test_operator_script_is_valid_javascript(self):
        result = subprocess.run(
            [shutil.which("node"), "--check", str(APP_JS)],
            check=False,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_input_queue_preserves_order_and_stops_after_failure(self):
        script = r"""
const assert = require("node:assert/strict");
const {createSerializedInputQueue, leaseRenewInterval} = require(process.argv[1]);

(async () => {
  let active = true;
  let unblockDown;
  const downGate = new Promise((resolve) => { unblockDown = resolve; });
  const sent = [];
  const failures = [];
  const queue = createSerializedInputQueue(
    async (command) => {
      sent.push(command.id);
      if (command.id === "down") await downGate;
      if (command.id === "up") throw new Error("rate_limited");
    },
    async (error) => {
      failures.push(error.message);
      active = false;
    },
    () => active,
    8,
  );

  const down = queue.enqueue({id: "down"});
  const up = queue.enqueue({id: "up"});
  const later = queue.enqueue({id: "later"});
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, ["down"]);
  unblockDown();
  assert.deepEqual(await Promise.all([down, up, later]), [true, false, false]);
  assert.deepEqual(sent, ["down", "up"]);
  assert.deepEqual(failures, ["rate_limited"]);
  assert.equal(queue.depth(), 0);
  assert.equal(leaseRenewInterval(5000), 2500);
  assert.equal(leaseRenewInterval(undefined), 2000);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
"""
        result = subprocess.run(
            [shutil.which("node"), "-e", script, str(APP_JS)],
            check=False,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(
            result.returncode,
            0,
            json.dumps({"stdout": result.stdout, "stderr": result.stderr}),
        )

    def test_frame_poller_is_non_overlapping_sequence_aware_and_dynamic(self):
        script = r"""
const assert = require("node:assert/strict");
const {
  boundedHeaderInteger,
  controlClaimBodyFromCatalog,
  controlClaimConfirmed,
  createLatestFramePoller,
  framePollDelay,
  prepareTrustedControlGesture,
} = require(process.argv[1]);

function deferred() {
  let resolve;
  const promise = new Promise((accept) => { resolve = accept; });
  return {promise, resolve};
}

function response(id, sequence, generation = 4) {
  const values = new Map();
  if (sequence !== undefined) values.set("X-NOOB-Frame-Sequence", String(sequence));
  if (generation !== undefined) values.set("X-NOOB-Video-Generation", String(generation));
  return {
    id,
    ok: true,
    headers: {get: (name) => values.has(name) ? values.get(name) : null},
  };
}

(async () => {
  let nextTimer = 1;
  let active = true;
  let fetchCalls = 0;
  const jobs = [];
  const queuedResponses = [];
  const firstResponse = deferred();
  const published = [];
  const read = [];
  const schedule = (callback, delay) => {
    const job = {id: nextTimer++, callback, delay, cancelled: false};
    jobs.push(job);
    return job;
  };
  const cancel = (job) => { job.cancelled = true; };
  const runNext = async () => {
    const job = jobs.shift();
    assert.ok(job, "expected a scheduled frame poll");
    if (!job.cancelled) await job.callback();
    return job;
  };
  const poller = createLatestFramePoller({
    fetchFrame: () => {
      fetchCalls += 1;
      if (fetchCalls === 1) return firstResponse.promise;
      return Promise.resolve(queuedResponses.shift());
    },
    readFrame: async (item) => { read.push(item.id); return item.id; },
    publishFrame: (frame) => published.push(frame),
    isControlActive: () => active,
    schedule,
    cancel,
  });

  assert.equal(framePollDelay(true), 18);
  assert.equal(framePollDelay(false), 200);
  assert.deepEqual(
    boundedHeaderInteger({get: () => "12"}, "X-NOOB-Frame-Sequence"),
    {present: true, value: 12},
  );
  assert.deepEqual(
    boundedHeaderInteger({get: () => "01"}, "X-NOOB-Frame-Sequence"),
    {present: true, value: null},
  );
  assert.deepEqual(
    controlClaimBodyFromCatalog({
      ok: true,
      generation: 7,
      modes: [
        {id: "720p20", validated: true, control_mode: false},
        {id: "720p60-control", validated: true, control_mode: true},
      ],
    }),
    {control_mode_id: "720p60-control", expected_video_generation: 7},
  );
  assert.deepEqual(
    controlClaimBodyFromCatalog({
      ok: true,
      generation: 7,
      modes: [{id: "720p20", validated: true}],
    }),
    {},
    "a catalog with no explicit Control Mode retains the legacy claim",
  );
  assert.throws(
    () => controlClaimBodyFromCatalog({
      ok: true,
      generation: 7,
      modes: [
        {id: "one", validated: true, control_mode: true},
        {id: "two", validated: true, control_mode: true},
      ],
    }),
    /ambiguous/,
  );
  const explicitClaim = {
    control_mode_id: "720p60-control",
    expected_video_generation: 7,
  };
  assert.equal(
    controlClaimConfirmed(explicitClaim, {
      control_mode: {active: true},
      video: {active_mode_id: "720p60-control"},
    }),
    true,
  );
  assert.equal(
    controlClaimConfirmed(explicitClaim, {
      control_mode: {active: false},
      video: {active_mode_id: "720p60-control"},
    }),
    false,
    "a contradictory explicit claim must fail closed",
  );
  assert.equal(controlClaimConfirmed({}, {}), true, "legacy claim stays compatible");

  let lockRequests = 0;
  const captureControl = {checked: false};
  prepareTrustedControlGesture(
    {requestPointerLock: () => { lockRequests += 1; }},
    captureControl,
  );
  assert.equal(captureControl.checked, true);
  assert.equal(lockRequests, 1, "the trusted Connect click requests pointer lock once");

  poller.start();
  poller.start();
  assert.equal(jobs.length, 1, "start is idempotent");
  assert.equal(jobs[0].delay, 0);
  const firstJob = jobs.shift();
  const inFlight = firstJob.callback();
  await Promise.resolve();
  assert.equal(fetchCalls, 1);
  assert.equal(jobs.length, 0, "an in-flight request never overlaps another poll");
  firstResponse.resolve(response("seq-10", 10));
  await inFlight;
  assert.deepEqual(published, ["seq-10"]);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].delay, 18, "active control polls at display cadence");

  active = false;
  queuedResponses.push(response("duplicate", 10));
  await runNext();
  assert.deepEqual(published, ["seq-10"]);
  assert.deepEqual(read, ["seq-10"], "duplicates are discarded before body decoding");
  assert.equal(jobs[0].delay, 200, "idle observation returns to economical cadence");

  queuedResponses.push(response("out-of-order", 9));
  await runNext();
  assert.deepEqual(
    published,
    ["seq-10", "out-of-order"],
    "sequential polling treats a lower counter as a restarted gateway epoch",
  );

  queuedResponses.push(response("new-epoch-1", 1));
  await runNext();
  queuedResponses.push(response("new-epoch-2", 2));
  await runNext();
  assert.deepEqual(
    published,
    ["seq-10", "out-of-order", "new-epoch-1", "new-epoch-2"],
  );

  queuedResponses.push(response("new-generation", 1, 5));
  await runNext();
  assert.deepEqual(
    published,
    ["seq-10", "out-of-order", "new-epoch-1", "new-epoch-2", "new-generation"],
  );

  queuedResponses.push(response("no-sequence", undefined, undefined));
  await runNext();
  assert.deepEqual(
    published,
    ["seq-10", "out-of-order", "new-epoch-1", "new-epoch-2", "new-generation", "no-sequence"],
    "legacy frame responses without sequence headers remain compatible",
  );
  poller.stop();
  assert.equal(poller.running(), false);
  assert.ok(jobs.every((job) => job.cancelled), "stop cancels the scheduled successor");

  const late = deferred();
  const lateJobs = [];
  const latePublished = [];
  const latePoller = createLatestFramePoller({
    fetchFrame: () => late.promise,
    readFrame: async (item) => item.id,
    publishFrame: (frame) => latePublished.push(frame),
    isControlActive: () => true,
    schedule: (callback, delay) => {
      const job = {callback, delay, cancelled: false};
      lateJobs.push(job);
      return job;
    },
    cancel: (job) => { job.cancelled = true; },
  });
  latePoller.start();
  const lateTick = lateJobs.shift().callback();
  await Promise.resolve();
  latePoller.stop();
  late.resolve(response("late", 1));
  await lateTick;
  assert.deepEqual(latePublished, [], "a stopped lifecycle cannot publish a late response");
  assert.equal(lateJobs.length, 0, "a stopped lifecycle cannot reschedule itself");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
"""
        result = subprocess.run(
            [shutil.which("node"), "-e", script, str(APP_JS)],
            check=False,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(
            result.returncode,
            0,
            json.dumps({"stdout": result.stdout, "stderr": result.stderr}),
        )


if __name__ == "__main__":
    unittest.main()
