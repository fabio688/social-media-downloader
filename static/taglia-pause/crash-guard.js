// A phone that runs out of memory reloads the page without any error to catch. A note left in
// sessionStorage while the heavy work runs is the only trace: if it is still there when the page
// loads, the last attempt ended that way.

const KEY = 'taglia-pause:listening';

function storage() {
  try {
    return window.sessionStorage;
  } catch {
    return null; // Storage blocked by the browser settings: the tool works without the guard.
  }
}

/** Runs `task` with the note in place. Leaving the page on purpose does not count as a crash. */
export async function guardAgainstCrash(task) {
  const clear = () => storage()?.removeItem(KEY);
  storage()?.setItem(KEY, '1');
  window.addEventListener('pagehide', clear);
  try {
    return await task();
  } finally {
    window.removeEventListener('pagehide', clear);
    clear();
  }
}

/** True once after a crash; asking clears the note. */
export function crashedLastTime() {
  const crashed = storage()?.getItem(KEY) === '1';
  storage()?.removeItem(KEY);
  return crashed;
}
