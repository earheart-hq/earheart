// One queue for every settings commit a window asks for over IPC (a Settings
// save, the wizard's finish or skip, the prompt offer, a correction's
// dictionary entry, a custom model added or removed). A commit can wait on
// the OS keyring to encrypt a typed API key before it writes; without the
// queue a later request with nothing to encrypt would commit first and the
// earlier one would then write its older form over it. Commits run one at a
// time in the order they arrived, and one that fails doesn't hold up the
// next.
//
// Enqueue from the handler itself, synchronously on arrival: awaiting
// anything first would let a later request take the earlier one's place.
// Never enqueue from inside a queued task: it would wait on itself.

let tail = Promise.resolve();

/**
 * Run `task` once every commit enqueued before it has settled.
 * @template T
 * @param {() => T | Promise<T>} task
 * @returns {Promise<T>}
 */
function enqueueCommit(task) {
  const run = tail.then(() => task());
  tail = run.then(
    () => {},
    () => {}
  );
  return run;
}

module.exports = { enqueueCommit };
