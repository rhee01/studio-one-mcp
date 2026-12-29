// Time edits across the whole song (so-qh6.10): delete time or insert silence
// between two positions on every track, with markers and arranger sections, and
// ripple edit mode.
//
// Seen on Studio One 5.5.2 (so-qh6.1):
//  - Edit/Delete Time in Loop and Edit/Insert Silence in Loop act on the loop
//    range and open no dialog; the bridge's timeEdit sets the loop locators for
//    the command and puts them back. One undo step.
//  - Ripple is Edit/Toggle Ripple Edit. Its state cannot be read (the command has
//    no state member, the editor no ripple parameter). A toggle command given
//    ["State", 0|1] sets that state (as the record modes are set), so ripple is
//    set, never read back. Studio One has no shuffle mode in 5.5.

import { manyToSeconds } from './time.js';

export async function setRipple(call, on) {
  const r = await call('command', { category: 'Edit', name: 'Toggle Ripple Edit', args: ['State', on ? 1 : 0] });
  if (!r.executed) throw new Error('Edit/Toggle Ripple Edit did not run');
}

// Studio One 6 executes the command against the previously committed locators
// if they are changed and restored inside a single device callback.
async function withLoop(call, args) {
  const song = await call('song');
  if (song.transport.playing) throw new Error('stop playback first');
  const old = song.transport.loopRange;
  if (![old?.start?.seconds, old?.end?.seconds].every(Number.isFinite))
    throw new Error('Cannot read the original loop range');
  const [start, end] = await manyToSeconds(call, [args.start, args.end]);
  if (!(start >= 0 && end > start)) throw new Error('end must be after start');
  const current = async () => {
    const s = await call('song');
    if (s.fileUrl !== song.fileUrl || s.title !== song.title) throw new Error('active Song changed during time edit');
    return s.transport;
  };
  const set = async (a, b) => {
    await call('setLoop', { start: a, end: b });
    await call('setLoop', { start: a });
    const t = await current();
    if (!(Math.abs(t.loopRange.start.seconds - a) <= 0.002 && Math.abs(t.loopRange.end.seconds - b) <= 0.002))
      throw new Error('Studio One did not confirm the requested loop range');
    return t;
  };
  await current();
  try {
    if ((await set(start, end)).playing) throw new Error('stop playback first');
    return await call('timeEdit', { ...args, start, end });
  } finally {
    await current();
    await set(old.start.seconds, old.end.seconds);
  }
}

export async function timeEdit(call, a) {
  const { action } = a;
  if (action === 'ripple') {
    if (typeof a.on !== 'boolean') throw new Error('ripple needs on: true or false');
    await setRipple(call, a.on);
    return { ripple: a.on, note: 'Studio One does not let scripts read the ripple state: this set it. Ripple stays on for edits made by hand too, until turned off.' };
  }
  const names = { deleteTime: 'deleteTime', insertSilence: 'insertSilence' };
  if (!names[action]) throw new Error('action must be deleteTime, insertSilence or ripple');
  if (a.start === undefined || a.end === undefined) throw new Error(`${action} needs start and end (seconds or bars like "9.1.1.0")`);
  let r;
  try {
    r = await withLoop(call, { action, start: a.start, end: a.end });
  } catch (e) {
    if (/unknown op: timeEdit/.test(String(e.message))) throw new Error('the installed bridge predates time edits: run npm run install-device and restart Studio One');
    throw e;
  }
  const what = action === 'deleteTime' ? `removed ${r.length} s and pulled everything after it back` : `inserted ${r.length} s of silence and pushed everything after it later`;
  return { ...r, note: `On every track, with markers and arranger sections: ${what}. One live_undo reverts it.` };
}
