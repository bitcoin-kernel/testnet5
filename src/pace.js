// How long blocks take, from the headers we have, for whoever waits for one. Their times are set by miners and can be
// a few minutes off, also in the future.
const LATELY = 24; // blocks to average over: enough to even out luck, and still "lately" when the difficulty changes

// -> { ago, every, slow }: minutes since the last block; minutes a block took on average lately, or null when there are too
// few; and whether this one takes much longer than that, which happens about once in 50 blocks by luck alone
export function pace(headers, now = Date.now() / 1000) {
  const last = headers.at(-1), first = headers.at(-1 - LATELY);
  const ago = Math.max(0, (now - last.time) / 60), every = first ? Math.max(0, (last.time - first.time) / 60 / LATELY) : null;
  return { ago, every, slow: every !== null && ago > Math.max(30, every * 4) };
}

export function duration(minutes) {
  const m = Math.round(minutes), h = Math.floor(m / 60);
  return m < 1 ? 'less than a minute' : m < 60 ? `${m} minute${m === 1 ? '' : 's'}` : m < 2880 ? `${h} h${m % 60 ? ` ${m % 60} min` : ''}` : `${Math.round(m / 1440)} days`;
}

// In words. behind: there are newer blocks than these; unsure: we can't tell whether there are
export function paceText({ ago, every, slow }, { behind = false, unsure = false } = {}) {
  if (behind) return 'Newer blocks are on their way here.';
  const last = `${unsure ? 'Last block seen here' : 'Last block'}: ${duration(ago)} ago.`, usual = every === null ? '' : ` Lately one comes every ${duration(Math.max(1, every))} on average.`;
  return last + usual + (slow && !unsure ? ' This one takes long; that happens. A payment that waits can still be mined.' : '');
}
