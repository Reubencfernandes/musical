// Run with Node 24+: node --test scripts/waveform.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import {waveformEnvelope, waveformWindow, WAVE_WINDOW, livePeaks, liveSeconds, liveEnvelope, pushLive} from '../lib/studio/waveform.ts';
import {formatClock, parseClock, nearerEdge, snap} from '../lib/studio/model.ts';

function audio(channels, sampleRate = 256) {
  const data = channels.map(channel => Float32Array.from(channel));
  assert.ok(data.every(channel => channel.length === data[0].length));
  return {
    length: data[0].length,
    numberOfChannels: data.length,
    sampleRate,
    duration: data[0].length / sampleRate,
    getChannelData: index => data[index],
  };
}

function near(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) < 1e-6, `${message}: expected ${expected}, received ${actual}`);
}

test('opposite-phase stereo retains both peaks and its audible energy', () => {
  const buffer = audio([Array(1024).fill(.6), Array(1024).fill(-.6)]);
  const envelope = waveformEnvelope(buffer, 0, buffer.duration, 4);
  for (let column = 0; column < 4; column++) {
    near(envelope[column * 3], -.6, 'negative peak');
    near(envelope[column * 3 + 1], .6, 'positive peak');
    near(envelope[column * 3 + 2], .6, 'RMS must not cancel channels');
  }
});

test('single-sample transients survive a far zoomed-out view', () => {
  const samples = new Float32Array(96000);
  samples[113] = .9;
  samples[63999] = -.8;
  const buffer = audio([samples], 48000);
  const envelope = waveformEnvelope(buffer, 0, buffer.duration, 12);
  near(envelope[1], .9, 'short positive transient');
  near(envelope[7 * 3], -.8, 'short negative transient');
  near(envelope[2], .9 / Math.sqrt(8000), 'positive transient energy');
  near(envelope[7 * 3 + 2], .8 / Math.sqrt(8000), 'negative transient energy');
});

test('silence remains silent instead of acquiring decorative amplitude', () => {
  const buffer = audio([new Float32Array(2048), new Float32Array(2048)]);
  const envelope = waveformEnvelope(buffer, .25, 6, 73);
  assert.equal(envelope.length, 73 * 3);
  assert.ok(envelope.every(value => value === 0));
});

test('trimming a clip excludes transients on both sides of the selected source range', () => {
  const samples = new Float32Array(256);
  samples[20] = 1;
  samples[240] = -1;
  const buffer = audio([samples]);
  const envelope = waveformEnvelope(buffer, 64 / 256, 128 / 256, 8);
  assert.ok(envelope.every(value => value === 0), `cropped silence contained ${Array.from(envelope)}`);
});

test('the last rounded display column stops at the clip trim without shifting earlier columns', () => {
  const samples = new Float32Array(256);
  samples[113] = .5;
  samples[164] = .4;
  samples[165] = -1; // The first sample trimmed away from the clip.
  const buffer = audio([samples]);
  // A 101px clip on a 2.5px grid requests 41 columns spanning 102.5px.
  // The crop ends at source sample 165 even though the last grid cell extends past it.
  const untrimmed = waveformEnvelope(buffer, 64 / 256, 102.5 / 256, 41);
  const trimmed = waveformEnvelope(buffer, 64 / 256, 102.5 / 256, 41, 165 / 256);
  assert.deepEqual(trimmed.slice(0, -3), untrimmed.slice(0, -3), 'earlier columns must retain their source intervals');
  near(untrimmed.at(-3), -1, 'fixture must contain an out-of-clip transient');
  near(trimmed.at(-3), 0, 'trimmed transient is excluded');
  near(trimmed.at(-2), .4, 'last in-clip sample is preserved');
  near(trimmed.at(-1), .4, 'last column RMS measures only the retained source');
});

test('high zoom keeps adjacent samples in their own display columns', () => {
  const buffer = audio([[0, 1, 0, 0, -1, 0]], 6);
  const envelope = waveformEnvelope(buffer, 0, 1, 6);
  assert.deepEqual(Array.from(envelope), [
    0, 0, 0,
    0, 1, 1,
    0, 0, 0,
    0, 0, 0,
    -1, 0, 1,
    0, 0, 0,
  ]);
});

test('RMS measures each column and averages channel power before taking its square root', () => {
  const buffer = audio([
    [...Array(128).fill(.8), ...Array(128).fill(.2)],
    [...Array(128).fill(-.4), ...Array(128).fill(-.1)],
  ]);
  const envelope = waveformEnvelope(buffer, 0, 1, 2);
  near(envelope[0], -.4, 'first negative peak');
  near(envelope[1], .8, 'first positive peak');
  near(envelope[2], Math.sqrt((.8 ** 2 + .4 ** 2) / 2), 'first column RMS');
  near(envelope[3], -.1, 'second negative peak');
  near(envelope[4], .2, 'second positive peak');
  near(envelope[5], Math.sqrt((.2 ** 2 + .1 ** 2) / 2), 'second column RMS');
});

test('a partially filled final source block receives its actual sample weight', () => {
  const samples = new Float32Array(301);
  samples[300] = 1;
  const buffer = audio([samples]);
  const envelope = waveformEnvelope(buffer, 0, buffer.duration, 1);
  near(envelope[1], 1, 'final sample peak');
  near(envelope[2], 1 / Math.sqrt(301), 'final sample energy');
});

test('invalid sample values do not poison peaks or energy', () => {
  const buffer = audio([[NaN, Infinity, -Infinity, .5]]);
  const envelope = waveformEnvelope(buffer, 0, buffer.duration, 1);
  near(envelope[0], 0, 'minimum');
  near(envelope[1], .5, 'maximum');
  near(envelope[2], .25, 'RMS with invalid values treated as silence');
});

test('empty, invalid, and out-of-source display ranges do not produce audio', () => {
  const buffer = audio([Array(512).fill(.75)]);
  assert.equal(waveformEnvelope(buffer, 0, buffer.duration, 0).length, 0);
  assert.equal(waveformEnvelope(buffer, 0, buffer.duration, NaN).length, 0);
  for (const [offset, duration] of [[0, 0], [0, -1], [NaN, 1], [0, Infinity], [8, 1], [-8, 1]]) {
    assert.ok(waveformEnvelope(buffer, offset, duration, 10).every(value => value === 0));
  }
});

test('a day-long clip allocates only a bounded viewport window at every scroll position', () => {
  const left = 733;
  const width = 24 * 60 * 60 * 240;
  const viewWidth = 1173;
  for (const scrollLeft of [0, 1, 511, 512, 1023, 50000, width / 2, width - 512, width + left]) {
    // Arrangement batches scroll updates at this resolution; the extra overscan
    // must cover the actual viewport until the next update arrives.
    const viewLeft = Math.floor(scrollLeft / WAVE_WINDOW) * WAVE_WINDOW;
    const window = waveformWindow(left, width, viewLeft, viewWidth);
    assert.ok(window.start >= 0 && window.start <= width);
    assert.ok(window.width >= 0 && window.width <= viewWidth + WAVE_WINDOW * 3);
    assert.ok(window.start + window.width <= width);
    const visibleStart = Math.max(left, scrollLeft);
    const visibleEnd = Math.min(left + width, scrollLeft + viewWidth);
    if (visibleEnd > visibleStart) {
      assert.ok(left + window.start <= visibleStart, 'visible beginning must be drawn');
      assert.ok(left + window.start + window.width >= visibleEnd, 'visible end must be drawn');
    }
  }
});

test('clips outside the overscan region receive no waveform columns', () => {
  assert.equal(waveformWindow(100000, 5000, 0, 900).width, 0);
  assert.equal(waveformWindow(0, 5000, 100000, 900).width, 0);
});

// A take being recorded: peaks arrive a reading at a time and must add up to the finished picture.

function reading(live, samples, fresh = samples.length) {
  return pushLive(live, Float32Array.from(samples), fresh);
}

test('live peaks arriving in uneven readings match the same audio measured whole', () => {
  const samples = Float32Array.from({length: 4096}, (_, i) => Math.sin(i / 37) * (i % 1024) / 1024);
  const live = livePeaks(256);
  for (const [from, to] of [[0, 100], [100, 101], [101, 900], [900, 2048], [2048, 4096]]) reading(live, samples.subarray(from, to));
  assert.equal(live.count, 16);
  near(liveSeconds(live), 16, 'seconds taken in');
  const whole = waveformEnvelope(audio([samples]), 0, 16, 16);
  const seen = liveEnvelope(live, 0, 16, 16);
  for (let column = 0; column < 16; column++) {
    near(seen[column * 2], whole[column * 3], `minimum of column ${column}`);
    near(seen[column * 2 + 1], whole[column * 3 + 1], `maximum of column ${column}`);
  }
});

test('a reading only takes in its fresh samples, however much older audio the window still holds', () => {
  const live = livePeaks(256);
  const window = new Float32Array(1024).fill(.9); // Old audio: loud, and already counted.
  window.fill(.2, 768); // The newest 256 samples.
  near(reading(live, window, 256), .2, 'level of the fresh samples');
  assert.equal(live.count, 1);
  near(live.data[1], .2, 'old audio must not leak into the new column');
  near(reading(live, window, 0), 0, 'nothing new, nothing heard');
  assert.equal(live.count, 1);
});

test('a silent microphone draws flat and reads zero', () => {
  const live = livePeaks(48000);
  near(reading(live, new Float32Array(48000)), 0, 'level');
  near(liveSeconds(live), 1, 'a second of silence is still a second recorded');
  assert.ok(liveEnvelope(live, 0, 1, 200).every(value => value === 0));
});

test('audio missed between readings keeps its place and takes the level of what was heard', () => {
  const live = livePeaks(256);
  reading(live, Array(256).fill(.5));
  // 1024 samples arrived, but the window only held the last 256: three columns were never seen.
  reading(live, [...Array(128).fill(-.25), ...Array(128).fill(.4)], 1024);
  assert.equal(live.count, 5);
  near(liveSeconds(live), 5, 'missed audio still advances the clock');
  for (const column of [1, 2, 3]) {
    near(live.data[column * 2], -.25, `missed column ${column} minimum`);
    near(live.data[column * 2 + 1], .4, `missed column ${column} maximum`);
  }
  near(live.data[0], 0, 'earlier column is untouched');
  near(live.data[1], .5, 'earlier column is untouched');
});

test('live peaks keep growing past their first allocation and ignore invalid samples', () => {
  const live = livePeaks(256);
  const first = live.data.length;
  for (let i = 0; i < first; i++) reading(live, Array(256).fill(i % 2 ? .1 : -.1));
  assert.equal(live.count, first);
  assert.ok(live.data.length > first);
  near(live.data[(first - 1) * 2 + 1], .1, 'last column survives the regrowth');
  near(reading(live, [NaN, Infinity, -Infinity, .3]), .3, 'invalid samples count as silence');
});

test('the live picture maps time to columns like a clip, and stays flat past what has arrived', () => {
  const live = livePeaks(256);
  reading(live, [...Array(256).fill(.2), ...Array(256).fill(.8), ...Array(256).fill(.4)]);
  // Three seconds heard; a five second view at one column a second leaves the last two flat.
  assert.deepEqual(Array.from(liveEnvelope(live, 0, 5, 5), value => Math.round(value * 10) / 10), [0, .2, 0, .8, 0, .4, 0, 0, 0, 0]);
  // Zoomed out, a column takes the extrema of everything under it.
  near(liveEnvelope(live, 0, 3, 1)[1], .8, 'one column over the whole take');
  // Zoomed in past the peak resolution, neighbouring columns repeat the block they sit in.
  assert.deepEqual(Array.from(liveEnvelope(live, 1, 1, 4), value => Math.round(value * 10) / 10), [0, .8, 0, .8, 0, .8, 0, .8]);
  // A view that starts part-way in (the clip scrolled) reads from that time, not from the start.
  near(liveEnvelope(live, 2, 1, 1)[1], .4, 'offset view');
  assert.equal(liveEnvelope(live, 0, 0, 10).every(value => value === 0), true);
  assert.equal(liveEnvelope(live, 0, 1, NaN).length, 0);
});

// The selection's time fields: what is shown must read back as the same time, and nonsense must be refused.

test('selection times are shown as minutes, seconds and tenths', () => {
  assert.equal(formatClock(0), '0:00.0');
  assert.equal(formatClock(4.04), '0:04.0');
  assert.equal(formatClock(12.5), '0:12.5');
  assert.equal(formatClock(59.96), '1:00.0'); // Rounding carries into the minute instead of showing 0:60.0.
  assert.equal(formatClock(83.44), '1:23.4');
  assert.equal(formatClock(3725), '62:05.0');
  assert.equal(formatClock(-3), '0:00.0');
});

test('typed times are read in the forms people write them', () => {
  assert.equal(parseClock('1:23.4'), 83.4);
  assert.equal(parseClock('83.4'), 83.4);
  assert.equal(parseClock(' 0:05 '), 5);
  assert.equal(parseClock('12'), 12);
  assert.equal(parseClock('.5'), .5);
  assert.equal(parseClock('7.'), 7);
  assert.equal(parseClock('1:02,5'), 62.5); // A decimal comma.
  assert.equal(parseClock('1:02:03'), 3723);
  assert.equal(parseClock('90'), 90); // Bare seconds may run past a minute.
});

test('anything that is not a time is refused, so the field can put back what it showed', () => {
  for (const text of ['', ' ', 'abc', '1:', ':30', '1:75', '1:60', '1:2:3:4', '-5', '1:-5', '1.5:00', '1e3', '0x10', '1:30s', 'NaN', 'Infinity', '1 30']) {
    assert.equal(parseClock(text), null, `"${text}" should not be read as a time`);
  }
});

test('every time the fields can show reads back to within a twentieth of a second', () => {
  for (const seconds of [0, .04, .05, 9.99, 59.94, 59.95, 60, 61.25, 599.9, 3599.96]) {
    const back = parseClock(formatClock(seconds));
    assert.ok(back !== null && Math.abs(back - seconds) <= .05 + 1e-9, `${seconds} came back as ${back}`);
  }
});

test('Shift+click moves the nearer edge of the selection', () => {
  const range = {start: 10, end: 20, tracks: ['a']};
  assert.equal(nearerEdge(range, 2), 'start');
  assert.equal(nearerEdge(range, 12), 'start');
  assert.equal(nearerEdge(range, 18), 'end');
  assert.equal(nearerEdge(range, 40), 'end');
  assert.equal(nearerEdge(range, 15), 'start'); // Dead centre goes to the start, consistently.
});

test('a dropped clip or a selection edge snaps to the grid in force, or not at all with snapping off', () => {
  near(snap(12.3, 120, 1), 12.5, 'beats at 120 bpm are half a second');
  near(snap(12.3, 120, 0.25), 12, 'bars at 120 bpm are two seconds');
  near(snap(12.3, 120, 4), 12.25, 'sixteenths');
  near(snap(12.3, 120, 0), 12.3, 'snapping off');
  near(snap(-.2, 120, 1), 0, 'never before the start');
});
