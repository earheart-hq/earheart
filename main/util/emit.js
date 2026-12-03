// Tell every listener, each in its own try/catch (audit M7). One subscriber
// that throws must not silence the ones after it, nor break whatever is
// notifying them (a state transition, a settings save, a worker's exit): the
// failure is logged and the fan-out carries on. Iterates a copy, so a listener
// that unsubscribes itself (or another) mid-fan-out skips nobody.

/**
 * @param {Iterable<(...args: any[]) => void>} listeners
 * @param {any[]} args
 * @param {{ warn: (...args: any[]) => void }} logger
 * @param {string} label  names the fan-out in the log ("state", "settings change", …)
 */
function emit(listeners, args, logger, label) {
  for (const fn of [...listeners]) {
    try {
      fn(...args);
    } catch (err) {
      logger.warn(`${label} listener failed:`, err);
    }
  }
}

module.exports = { emit };
