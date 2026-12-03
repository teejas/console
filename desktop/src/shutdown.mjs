// One bounded shutdown, even when menu Quit and Cmd+Q arrive together.
export function createShutdown({ disconnect, timeoutMs = 25000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let pending;
  return () => {
    if (pending) return pending;
    pending = (async () => {
      let timer;
      try {
        return await Promise.race([
          Promise.resolve().then(disconnect).then(confirmed => confirmed === true, () => false),
          new Promise(resolve => { timer = setTimer(() => resolve(false), timeoutMs); }),
        ]);
      } finally { clearTimer(timer); }
    })();
    return pending;
  };
}
