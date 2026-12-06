/**
 * Serialize work per computer. An aborted read is skipped before dispatch.
 * Once dispatched, keep its queue slot until the transport actually finishes:
 * aborting browser fetch cannot cancel an OpenCode request on the computer.
 */
export class DeviceRequestQueue {
  constructor() { this.tails = new Map(); }

  enqueue(deviceID, execute, signal = null) {
    const previous = this.tails.get(deviceID) || Promise.resolve();
    const result = previous.then(async () => {
      if (signal?.aborted) throw new DOMException("The selected workspace changed.", "AbortError");
      const value = await execute();
      if (signal?.aborted) throw new DOMException("The selected workspace changed.", "AbortError");
      return value;
    });
    const settled = result.then(() => undefined, () => undefined);
    this.tails.set(deviceID, settled);
    settled.then(() => {
      if (this.tails.get(deviceID) === settled) this.tails.delete(deviceID);
    });
    return result;
  }
}
