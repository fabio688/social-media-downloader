// What kind of device this is, for the few things that must work differently on a phone.

/** Phones and tablets: far less memory per page than a computer (an iPhone page is killed at 2 GB). */
export function isMobileDevice(nav = navigator) {
  if (/Android|iPhone|iPad|iPod/i.test(nav.userAgent)) return true;
  // iPadOS presents itself as a Mac, but no Mac has a touch screen.
  return /Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1;
}

/**
 * Keeps the screen on while `task` runs: a phone that locks itself stops the page. The task
 * starts at once, without waiting for the lock: iOS only lets sound start inside the user's tap.
 */
export async function withScreenOn(task, nav = navigator) {
  // Refused (low battery) or missing (older browser): the task runs anyway.
  const request = Promise.resolve(nav.wakeLock?.request('screen')).catch(() => null);
  try {
    return await task();
  } finally {
    request.then((lock) => lock?.release()).catch(() => undefined);
  }
}
