import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { Archive, songInstruments } from '../src/instruments.js';
import { pitchNameEdit, readPitchNames, resolvePitch } from '../src/pitchnames.js';
import { pluginStateEdit, readPluginState } from '../src/pluginstate.js';
import { parseXml } from '../src/xml.js';
import { readKeySignatures } from '../src/chords.js';
import { samePath } from '../src/songfiles.js';
import { setChannel } from '../src/channelsettings.js';
import { timeEdit } from '../src/timeedit.js';
import { addTrack } from '../src/tracks.js';
import { liveEvents } from '../src/events.js';
import { timeSignature } from '../src/signatures.js';

const archive = files => zipSync(Object.fromEntries(Object.entries(files).map(([path, text]) => [path, strToU8(text)])));
const synthPath = 'Devices/audiosynthfolder.xml';
function song(setup = '') {
  const tracks = ['One', 'Two', 'Three', 'Unconnected'];
  return archive({
    'metainfo.xml': '<MetaInformation><Attribute id="Document:Generator" value="Studio One/6.6.4.102451"/></MetaInformation>',
    'Song/song.xml': '<Song>' + tracks.map(name => `<MediaTrack mediaType="Music" name="${name}"><UID x:id="channelID" uid="{${name}}"/></MediaTrack>`).join('') + '</Song>',
    'Devices/musictrackdevice.xml': '<MusicTrackDevice>' + tracks.slice(0, 3).map((name, i) =>
      `<MusicTrackChannel label="${name}"><UID x:id="uniqueID" uid="{${name}}"/><Connection x:id="destination" objectID="{S}/MusicInput0${i === 2 ? 1 : 0}" friendlyName="Test"/></MusicTrackChannel>`).join('') + '</MusicTrackDevice>',
    [synthPath]: `<AudioSynthFolder>
	<Attributes name="Inst01" speakerFormat="Stereo">
		<Attributes x:id="deviceData" name="Test"><UID x:id="uniqueID" uid="{S}"/></Attributes>
		${setup}
	</Attributes>
</AudioSynthFolder>`,
  });
}

test('S1 6 resolves speakerFormat slots, guards shared maps and isolates port 1', () => {
  const initial = song();
  assert.equal(songInstruments(initial)[0].instrument, 'Test');
  const edit = { track: 'One', names: [{ pitch: 60, name: '킥' }, { pitch: 61, name: '리드' }] };
  assert.throws(() => pitchNameEdit(initial, edit), /One, Two/);
  assert.throws(() => pitchNameEdit(initial, { ...edit, track: 'Unconnected' }), /Connect/);
  const first = pitchNameEdit(initial, { ...edit, allow_shared: true, drum_mode: true });
  assert.deepEqual(first.affectedTracks, ['One', 'Two']);
  const second = pitchNameEdit(first.buffer, { track: 'Three', names: [{ pitch: 60, name: 'A & B' }] });
  const [one, two, three] = readPitchNames(second.buffer);
  assert.equal(resolvePitch('킥', two.names), 60);
  assert.equal(resolvePitch('리드', two.names), 61);
  assert.equal(one.drumMode, true);
  assert.equal(two.drumMode, false);
  assert.equal(three.names[0].name, 'A & B');
  assert.deepEqual(one.names, two.names);
});

test('S1 6 retains notation and unrelated metadata on rename and clear', () => {
  const buf = song('<Attributes x:id="InstrumentSetup"><List x:id="pitchInfo"><Attributes portIndex="0"><Music.PitchName pitch="60" name="Hit" scorePitch="83"/></Attributes></List><List x:id="Keep"/></Attributes>');
  const edit = { track: 'One', allow_shared: true };
  const next = pitchNameEdit(buf, { ...edit, names: [{ pitch: 60, name: '$& Bell' }] });
  assert.equal(next.names[0].name, '$& Bell');
  const cleared = pitchNameEdit(next.buffer, { ...edit, clear: true });
  assert.deepEqual(cleared.names, []);
  const xml = new Archive(cleared.buffer).text(synthPath);
  assert.match(xml, /scorePitch="83"/);
  assert.match(xml, /x:id="Keep"/);
});

test('S1 6 Attributes store the tonic while older segments store the signature', () => {
  const map = parseXml('<KeySignatureMap><Attributes root="2" scale="minor"/><Attributes root="3" scale="minor" start="4"/><Attributes root="2" scale="major" start="8"/></KeySignatureMap>');
  assert.deepEqual(readKeySignatures(map, 'Studio One/6.6.4').map(k => k.key), ['D minor', 'A minor', 'D major']);
  assert.equal(readKeySignatures(map, 'Studio One/5.5.2')[0].key, 'B minor');
});

test('Mixtool validates gain, booleans and class, keeping speaker state unchanged', () => {
  const id = '{E4D7D911-0608-4B46-ABA3-2E345399A5AC}';
  const buf = archive({
    'Devices/audiomixer.xml': `<ChannelGroup><AudioTrackChannel label="A"><Attributes x:id="Inserts"><Attributes name="FX01"><UID x:id="deviceClassID" uid="${id}"/><String x:id="presetPath" text="A.fxpreset"/></Attributes></Attributes></AudioTrackChannel></ChannelGroup>`,
    'A.fxpreset': `<AudioEffectPreset cid="${id}"><Attributes x:id="ParameterData" gain="1" dcblock="0" channelmute1="1"/></AudioEffectPreset>`,
  });
  const p = { channel: 'A', slot: 0 };
  const { buffer } = pluginStateEdit(buf, { ...p, set: [{ key: 'gain', value: '0.5' }, { key: 'dcblock', value: '1' }] });
  assert.deepEqual(readPluginState(buffer, p).params.map(q => q.value), ['0.5', '1']);
  assert.match(new Archive(buffer).text('A.fxpreset'), /channelmute1="1"/);
  for (const [key, value] of [['gain', '0'], ['dcblock', '2'], ['channelmute1', '0'], ['gain', '1" extra="1']])
    assert.throws(() => pluginStateEdit(buf, { ...p, set: [{ key, value }] }), /Mixtool|expects/);
});

test('time edit aborts before editing when Studio One ignores the range', async () => {
  const loopRange = { start: { seconds: 0 }, end: { seconds: 9 } };
  let edited = false;
  const call = async op => {
    if (op === 'song') return { transport: { loopRange } };
    if (op === 'timeEdit') edited = true;
  };
  await assert.rejects(timeEdit(call, { action: 'deleteTime', start: 2, end: 3 }), /confirm/);
  assert.equal(edited, false);
});

test('ignored mute write falls back once and skips delayed or ambiguous toggles', async () => {
  let mute = 0, toggles = 0, tracks = [{ name: 'A', channel: 'C' }];
  const call = async op => {
    if (op === 'setChannel') return { before: 0, after: 0 };
    if (op === 'channels') return [{ label: 'C', mute }];
    if (op === 'tracks') return tracks;
    if (op === 'trackState') { mute = 1 - mute; toggles++; }
  };
  const set = () => setChannel(call, { channel: 'C', field: 'mute', value: 1 });
  assert.equal((await set()).after, 1);
  assert.equal((await set()).after, 1);
  mute = 0;
  tracks.push({ name: 'B', channel: 'C' });
  await assert.rejects(set(), /unique track/);
  assert.equal(toggles, 1);
});

test('addTrack detects a delayed insertion without issuing the command twice', async () => {
  const tracks = [{ name: 'A' }];
  const result = await addTrack(async op => {
    if (op === 'tracks') return tracks;
    tracks.push({ name: 'B' });
    return { added: [], trackCount: 1 };
  }, {});
  assert.deepEqual(result, { added: ['B'], trackCount: 2 });
});

test('copy retries a refused Copy once, never Paste, and rejects a missing event', async () => {
  let copies = 0, pastes = 0;
  const call = async (op, a) => {
    if (op === 'song') return { selectedTracks: ['A'], transport: { position: { seconds: 0 } } };
    if (op === 'trackTask') return { results: [{ events: [{ start: 0 }] }] };
    if (op === 'editorCommand' && a.name === 'Copy') return { executed: ++copies > 1 };
    if (op === 'editorCommand' && a.name === 'Paste') { pastes++; return { executed: true }; }
  };
  await assert.rejects(liveEvents(call, { action: 'copy', track: 'A', event: 1, to: 5 }), /could not be verified/);
  assert.deepEqual([copies, pastes], [2, 1]);
});

test('time signature at bar uses bar positions and restores the playhead', async () => {
  const positions = [];
  await timeSignature(async (op, a) => {
    if (op === 'song') return { transport: { position: { seconds: 1 } } };
    if (op === 'setTransport') { positions.push(a); return { position: { seconds: 16 } }; }
    return { results: [{ signatures: [] }] };
  }, { action: 'at', bar: 9 });
  assert.deepEqual(positions, [{ positionBars: '9.1.1.0' }, { positionSeconds: 1 }]);
});

test('macOS temporary folder aliases resolve to the same Song', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 's1-alias-'));
  try {
    const file = join(root, 'test.song'), alias = join(root, 'alias.song');
    writeFileSync(file, '');
    symlinkSync(file, alias);
    assert.equal(samePath(file, alias), true);
    assert.equal(samePath(file, join(root, 'other.song')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the first saved global lyric ID does not create phantom track edits', async () => {
  const { diffSongs } = await import('../src/diff.js');
  const snapshot = trackId => ({
    tempo: [], timeSignatures: [], markers: [], sections: [], mixer: [],
    tracks: [{ type: 'LyricsTrack', name: '', events: [], trackId }],
  });
  assert.deepEqual(diffSongs(snapshot(null), snapshot('{L}')), []);
});

test('Song Setup prefers saved playback duration when the root still has an older length', async () => {
  const { readSongSetup } = await import('../src/songsetup.js');
  const buf = archive({
    'metainfo.xml': '<MetaInformation><Attribute id="Media:Length" value="285.714"/></MetaInformation>',
    'Song/song.xml': '<Song><Attributes x:id="Root" length="300"/></Song>',
  });
  assert.equal(readSongSetup(buf).lengthSeconds, 285.714);
});
